import { expect } from 'chai'
import {
  CodecRegistry,
  FlatLocalCircularBufferWriter,
  LocalCircularBuffer,
  LocalSocket,
  ModuleCircularBuffer,
  SocketRpcClient,
  SocketRpcServer,
  TypeDescription,
  TypeKind,
  TypeRegistry,
  loadLeU32,
  type SocketMessageChannelSocket,
} from '../src/index.js'
import type { CircularBuffer } from '../src/CircularBuffer.js'

const HEADER_SIZE = 12

function forceReadNearEnd(cb: CircularBuffer, pad: number): void {
  if (pad <= 0) return
  const junk = new Uint8Array(pad)
  junk.fill(0xCD)
  let written = 0
  while (written < pad) {
    const n = cb.write(junk.subarray(written), pad - written)
    if (n === 0) break
    written += n
  }
  cb.skipRead(written)
}

function tailBeforeWrap(cb: CircularBuffer): number {
  const dataSize = cb.getSize() - HEADER_SIZE
  return dataSize - cb.getWriteOffset()
}

function makeModuleBuffer(initialSize: number): ModuleCircularBuffer {
  const totalSize = initialSize + HEADER_SIZE + 1
  const memory = new WebAssembly.Memory({ initial: 1 })
  const struct = 4
  const view = new DataView(memory.buffer)
  view.setUint32(0, struct, true)
  view.setUint32(struct, totalSize, true)
  view.setUint32(struct + 4, 0, true)
  view.setUint32(struct + 8, 0, true)
  return new ModuleCircularBuffer(memory, 0)
}

function pokeAcrossWrap(cb: CircularBuffer, before: number, blob: Uint8Array): void {
  const usable = cb.writableBytes() + 1
  forceReadNearEnd(cb, usable - before)
  if (cb.writableBytes() < blob.length + 4) return
  const written = cb.poke(4, blob, blob.length)
  expect(written, `before=${before}`).to.equal(blob.length)
  cb.commitWrite(blob.length + 4)
  const out = new Uint8Array(blob.length)
  const peeked = cb.peek(4, out, blob.length)
  expect(peeked, `before=${before}`).to.equal(blob.length)
  expect([...out], `before=${before}`).to.deep.equal([...blob])
}

describe('poke across the ring seam', () => {
  const blob = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])

  it('poke across wrap positions', () => {
    for (let before = 0; before < blob.length + 4; before++) {
      const need = blob.length + 64
      pokeAcrossWrap(new LocalCircularBuffer(need), before, blob)
      pokeAcrossWrap(makeModuleBuffer(need), before, blob)
    }
  })

  it('pokeU32 back-patch across wrap', () => {
    const value = 0xA1B2C3D4
    const codecs = new CodecRegistry()
    for (let before = 0; before < 20; before++) {
      const cb = new LocalCircularBuffer(256)
      const usable = cb.writableBytes() + 1
      forceReadNearEnd(cb, usable - before)
      if (cb.writableBytes() < 16) continue
      const w = new FlatLocalCircularBufferWriter(cb, codecs)
      w.writeU32(0)
      w.writeU32(1)
      const sizeAt = w.getOffset()
      expect(sizeAt, `before=${before}`).to.equal(8)
      w.writeU32(0)
      w.pokeU32(sizeAt, value)
      cb.commitWrite(w.offset)
      const out = new Uint8Array(4)
      const peeked = cb.peek(sizeAt, out, 4)
      expect(peeked, `before=${before}`).to.equal(4)
      expect(loadLeU32(out, 0), `before=${before}`).to.equal(value)
    }
  })

  it('flat rpc_response roundtrip across wrap', async () => {
    const registry = new TypeRegistry()
    const sint32 = registry.getTypeByName('sint32')
    if (!sint32) throw new Error('missing sint32')
    const addFn = TypeDescription.create({
      name: 'add_fn',
      kind: TypeKind.Function,
      members: [
        { name: 'a', type: sint32, annotations: [] },
        { name: 'b', type: sint32, annotations: [] },
      ],
      item: sint32,
    })
    addFn.implementation = (a: number, b: number) => a + b
    registry.registerType(TypeDescription.create({
      name: 'test_service',
      kind: TypeKind.Object,
      members: [{ name: 'add', type: addFn, annotations: [] }],
    }))
    registry.assignMethodIds()
    const addId = registry.getMethods()[0]?.methodId
    if (addId === undefined) throw new Error('missing add method')

    const bufSize = 1024
    const opts = {
      inputBufferSize: bufSize,
      outputBufferSize: bufSize,
      flushThreshold: bufSize,
      dataEventThreshold: 0,
      drainEventThreshold: bufSize,
      flags: 0,
    }

    for (let before = 1; before <= 16; before++) {
      const codecs = new CodecRegistry()
      const s0 = new LocalSocket(0, opts) as SocketMessageChannelSocket
      const s1 = new LocalSocket(1, opts) as SocketMessageChannelSocket
      const server = new SocketRpcServer(s1, registry, codecs, { format: 'flat' })
      const client = new SocketRpcClient(s0, registry, codecs, { format: 'flat' })
      forceReadNearEnd(s0.outputBuffer, s0.outputBuffer.writableBytes() + 1 - before)
      forceReadNearEnd(s1.outputBuffer, s1.outputBuffer.writableBytes() + 1 - before)
      expect(tailBeforeWrap(s0.outputBuffer), `client tail before=${before}`).to.equal(before)
      expect(tailBeforeWrap(s1.outputBuffer), `server tail before=${before}`).to.equal(before)

      const promise = client.call(addId, 3, 5)
      const tmp = new Uint8Array(bufSize)
      const transfer = (from: SocketMessageChannelSocket, to: SocketMessageChannelSocket) => {
        const out = from.outputBuffer
        const inp = to.inputBuffer
        while (out.readableBytes() > 0) {
          const n = out.read(tmp, Math.min(tmp.length, out.readableBytes()))
          if (n === 0) break
          inp.write(tmp.subarray(0, n), n)
        }
      }
      transfer(s0, s1)
      await server.channel().handleData()
      transfer(s1, s0)
      await client.channel().handleData()
      expect(await promise, `before=${before}`).to.equal(8)
    }
  })
})
