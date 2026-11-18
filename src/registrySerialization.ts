import { CodecRegistry } from './codec.js'
import { Reader } from './reader.js'
import { Writer } from './writer.js'
import { TypeRegistry, TypeDescription, TypeKind, TypeDescriptionParameters } from './typeDescription.js'
import type { TypedValue } from './codec.js'
import {
  registerDynamicCodecs, serializeValueByType, deserializeValueByType, JsonValue,
  deserializeTypedJson, serializeTypedJson
} from './valueSerialization.js'
import {
  SerializationFormat,
  packSerializationFormatEnvelope,
  tryUnpackSerializationFormatEnvelope,
} from './serializationFormat.js'

/**
 * Deserialize a type_registry blob: optional v1 envelope u8 + compressed body.
 * Legacy blobs (no bit7) → dataFormat = Compressed.
 */
export function deserializeTypeRegistry(serialized: Uint8Array): TypeRegistry {
  let offset = 0
  let dataFormat = SerializationFormat.Compressed
  if (serialized.length > 0) {
    const unpacked = tryUnpackSerializationFormatEnvelope(serialized[0])
    if (unpacked !== null) {
      dataFormat = unpacked
      offset = 1
    }
  }
  const body = offset === 0 ? serialized : serialized.subarray(offset)
  const typeRegistrySerializationRegistry = createTypeRegistrySerializationRegistry()
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, typeRegistrySerializationRegistry)
  const reader = new Reader(body, codecs)
  const rawTypeRegistry = deserializeTypedJson(reader, typeRegistrySerializationRegistry, 'type_registry')
  const typeRegistry = new TypeRegistry(rawTypeRegistry._types as TypeDescription[])
  typeRegistry.dataFormat = dataFormat
  return typeRegistry
}

/**
 * Serialize a TypeRegistry to the same binary format as WASM rpc_description /
 * deserializeTypeRegistry input: [envelope u8][compressed body].
 * Builds TypedValue wrappers so pointer identity across shared TypeDescription
 * references is preserved.
 */
export function serializeTypeRegistry(registry: TypeRegistry): Uint8Array {
  const types = registry.getTypes()
  const wrappers = new Map<TypeDescription, TypedValue>()
  for (const type of types) {
    wrappers.set(type, { _type: 'type_description' } as TypedValue)
  }
  for (const type of types) {
    const wrapped = wrappers.get(type) as TypedValue & Record<string, unknown>
    wrapped.name = type.name
    wrapped.kind = type.kind
    wrapped.members = (type.members ?? []).map((member) => ({
      name: member.name,
      type: member.type ? wrappers.get(member.type) ?? null : null,
      annotations: member.annotations ?? [],
    }))
    wrapped.item = type.item ? wrappers.get(type.item) ?? null : null
    wrapped.key = type.key ? wrappers.get(type.key) ?? null : null
    wrapped.enumMembers = type.enumMembers ?? []
    wrapped.bases = (type.bases ?? []).map((base) => wrappers.get(base) ?? null)
    wrapped.annotations = type.annotations ?? []
  }

  const typeRegistrySerializationRegistry = createTypeRegistrySerializationRegistry()
  const codecs = new CodecRegistry()
  registerDynamicCodecs(codecs, typeRegistrySerializationRegistry)
  const writer = new Writer(codecs)
  writer.writeU8(packSerializationFormatEnvelope(registry.dataFormat))
  serializeTypedJson(writer, typeRegistrySerializationRegistry, {
    _type: 'type_registry',
    _types: types.map((type) => wrappers.get(type)!),
  })
  writer.writeRest()
  return new Uint8Array(writer.toArrayBuffer())
}

let typeRegistryCodecs: CodecRegistry | undefined = undefined
export function createTypeRegistryCodecs(): CodecRegistry {
  if (typeRegistryCodecs) {
    return typeRegistryCodecs
  }
  const typeRegistrySerializationRegistry = createTypeRegistrySerializationRegistry()
  const codecs = new CodecRegistry()  
  registerDynamicCodecs(codecs, typeRegistrySerializationRegistry)
  typeRegistryCodecs = codecs

  codecs.typed.replace({
    name: 'type_description',
    serialize: (writer, value) => serializeValueByType(
      writer, typeRegistrySerializationRegistry, typeRegistrySerializationRegistry.getTypeByName('type_registry'), 
      value as JsonValue
    ),
    deserialize: (reader, output) => {
      let rawTypeDescription
      deserializeValueByType(reader, typeRegistrySerializationRegistry,
          typeRegistrySerializationRegistry.getTypeByName('type_description'), 
          (value) => rawTypeDescription = value as unknown as TypeDescriptionParameters
        )
      output(TypeDescription.create({
        name: rawTypeDescription.name,
        kind: TypeKind.Object,
        members: rawTypeDescription.members,
        annotations: rawTypeDescription.annotations,
        enumMembers: rawTypeDescription.enumMembers,
        bases: rawTypeDescription.bases,
        item: rawTypeDescription.item,
        key: rawTypeDescription.key
      }))
      return
    }
  })
  return codecs
}
let typeRegistrySerializationRegistry: TypeRegistry | undefined = undefined
export function createTypeRegistrySerializationRegistry(): TypeRegistry {
  if (typeRegistrySerializationRegistry) {
    return typeRegistrySerializationRegistry
  }
  const registry = new TypeRegistry()
  typeRegistrySerializationRegistry = registry
  
  const memberAnnotationsListType = TypeDescription.create({ 
    name: 'vector<shared_ptr<member_annotation>, allocator<shared_ptr<member_annotation>>>', 
    kind: TypeKind.Array, item: registry.getTypeByName('pointer')
  })
  const memberEntryType = TypeDescription.create({ 
    name: 'member', kind: TypeKind.Object, members: [
      { name: 'name', type: registry.getTypeByName('string'), annotations: [] },
      { name: 'type', type: registry.getTypeByName('pointer'), annotations: [] },
      { name: 'annotations', type: memberAnnotationsListType, annotations: [] }
    ] 
  })
  const membersType = TypeDescription.create({ 
    name: 'vector<member, allocator<member>>',
    kind: TypeKind.Array, item: memberEntryType
  })

  const enumMemberEntryType = TypeDescription.create({ 
    name: 'enum_member', kind: TypeKind.Object, members: [
      { name: 'name', type: registry.getTypeByName('string'), annotations: [] },
      { name: 'value', type: registry.getTypeByName('uint32'), annotations: [] }
    ] 
  })
  const enumMembersType = TypeDescription.create({ 
    name: 'vector<enum_member>',
    kind: TypeKind.Array, item: enumMemberEntryType 
  })
  const typeDescriptionListType = TypeDescription.create({ 
    name: 'vector<shared_ptr<type_description>, allocator<shared_ptr<type_description>>>', 
    kind: TypeKind.Array, item: registry.getTypeByName('pointer')
  })
  const typeAnnotationsListType = TypeDescription.create({ 
    name: 'vector<shared_ptr<type_annotation>, allocator<shared_ptr<type_annotation>>>', 
    kind: TypeKind.Array, item: registry.getTypeByName('pointer')
  })
  const typeDescriptionType = TypeDescription.create({ 
    name: 'type_description', kind: TypeKind.DynamicObject, members: [
      { name: 'name', type: registry.getTypeByName('string'), annotations: [] },
      { name: 'kind', type: registry.getTypeByName('uint8'), annotations: [] },
      { name: 'members', type: membersType, annotations: [] },
      { name: 'item', type: registry.getTypeByName('pointer'), annotations: [] },
      { name: 'key', type: registry.getTypeByName('pointer'), annotations: [] },
      { name: 'enumMembers', type: enumMembersType, annotations: [] },
      { name: 'bases', type: typeDescriptionListType, annotations: [] },
      { name: 'annotations', type: typeAnnotationsListType, annotations: [] }
    ] 
  })  
  const typeRegistryType = TypeDescription.create({ 
    name: 'type_registry', kind: TypeKind.Object, members: [
      { name: '_types', type: typeDescriptionListType, annotations: [] }
    ]
  })
  registry.registerType(typeRegistryType)
  registry.registerType(typeDescriptionListType)
  registry.registerType(typeDescriptionType)
  registry.registerType(membersType)
  registry.registerType(memberEntryType)  
  registry.registerType(memberAnnotationsListType)
  registry.registerType(enumMembersType)
  registry.registerType(enumMemberEntryType)
  registry.registerType(typeAnnotationsListType)

  const memberAnnotationType = TypeDescription.create({ 
    name: 'member_annotation', kind: TypeKind.DynamicObject, members: [] 
  })
  const readAnnotationType = TypeDescription.create({ 
    name: 'read_annotation', kind: TypeKind.DynamicObject, members: [],
    bases: [memberAnnotationType]
  })
  const observableAnnotationType = TypeDescription.create({
    name: 'observable_annotation', kind: TypeKind.DynamicObject, members: [],
    bases: [memberAnnotationType]
  })
  const streamableAnnotationType = TypeDescription.create({
    name: 'streamable_annotation', kind: TypeKind.DynamicObject, members: [],
    bases: [memberAnnotationType]
  })
  const stringType = registry.getTypeByName('string')
  const tableAnnotationType = TypeDescription.create({
    name: 'table_annotation', kind: TypeKind.DynamicObject, members: [
      { name: 'name', type: stringType, annotations: [] },
    ]
  })
    const indexAnnotationType = TypeDescription.create({
      name: 'index_annotation', kind: TypeKind.DynamicObject, members: [
        { name: 'name', type: stringType, annotations: [] },
      ]
    })
  const mvAnnotationType = TypeDescription.create({
    name: 'mv_annotation', kind: TypeKind.DynamicObject, members: [
      { name: 'name', type: stringType, annotations: [] },
    ]
  })
  const indexFnAnnotationType = TypeDescription.create({
    name: 'index_fn_annotation', kind: TypeKind.DynamicObject, members: [],
    bases: [memberAnnotationType]
  })
  // Typed-codec order must match C++ type_registry_blob plus the
  // example-schema serialize hook:
  // type_description, read_annotation, observable_annotation,
  // streamable_annotation, table_annotation, index_annotation,
  // mv_annotation, index_fn_annotation.
  // index_annotation members must match odb::index_annotation (name only).
  // member_annotation stays last and is not emitted by C++.
  registry.registerType(readAnnotationType)
  registry.registerType(observableAnnotationType)
  registry.registerType(streamableAnnotationType)
  registry.registerType(tableAnnotationType)
  registry.registerType(indexAnnotationType)
  registry.registerType(mvAnnotationType)
  registry.registerType(indexFnAnnotationType)
  registry.registerType(memberAnnotationType)
  return registry

}