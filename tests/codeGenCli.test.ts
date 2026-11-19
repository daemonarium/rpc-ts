import { expect } from 'chai'
import { existsSync } from 'fs'
import { spawnSync } from 'child_process'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const rpcTs = join(here, '..')
const cli = join(rpcTs, 'src/codeGenCli.ts')
const wasm = join(rpcTs, '../rpc-cpp/build-web/examples/modules/dbg_calc.wasm')
const tsx = [
  join(rpcTs, 'node_modules/.bin/tsx'),
  join(rpcTs, '../../../node_modules/.bin/tsx'),
].find((path) => existsSync(path)) ?? ''

function run(args: string[]) {
  return spawnSync(tsx, [cli, ...args], {
    encoding: 'utf8',
    cwd: rpcTs,
  })
}

describe('rpc-codegen CLI', function () {
  this.timeout(30000)

  before(function () {
    if (!existsSync(wasm) || !tsx) {
      this.skip()
    }
  })

  it('fails without --start when the module registers in start()', function () {
    const result = run([wasm, '-l', 'C++ Client', '-s', '0'])
    expect(result.status).to.not.equal(0)
    expect(result.stderr).to.match(/No object types with methods found|Failed to get rpc description/i)
  })

  it('emits DbgCalc enter and minus with --start', function () {
    const result = run([wasm, '-l', 'C++ Client', '-s', '0', '--start'])
    expect(result.status, result.stderr).to.equal(0)
    expect(result.stdout).to.include('enter')
    expect(result.stdout).to.include('call<void>(2')
  })
})
