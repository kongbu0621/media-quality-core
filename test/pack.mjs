import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'quality-consumer-'))
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } })
try {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const [pack] = JSON.parse(execFileSync('npm', [
    'pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', dir
  ], { encoding: 'utf8' }))
  assert.deepEqual(pack.files.map((f) => f.path).sort(), [...pkg.files, 'package.json', 'README.md'].sort())
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run('npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + pack.filename)
  assert.equal(lstatSync(join(dir, 'node_modules', pkg.name)).isSymbolicLink(), false)

  run('ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x48', '-frames:v', '1', '-threads', '1', 'image.png')
  const report = JSON.parse(run(process.execPath, 'node_modules/' + pkg.name + '/dist/cli.js', 'image.png', 'FULL'))
  const request = { role: 'COVER', primary: 0, expected: { sha256: report.inputSha256, byteLength: report.byteLength } }
  const source = `
    import { registerHooks } from 'node:module'
    registerHooks({resolve(id, context, next) {
      if (/^(node:)?(fs|child_process)(\\/|$)/.test(id)) throw Error('unexpected dependency ' + id)
      return next(id, context)
    }})
    const { imagePixelAspect, isEvidenceEnvelope, validateEvidence } = await import('${pkg.name}/evidence')
    const report = ${JSON.stringify(report)}
    if (imagePixelAspect('72:36') !== '2:1') throw Error('aspect')
    if (!isEvidenceEnvelope(report) || validateEvidence(report, ${JSON.stringify(request)}).state !== 'ALLOW') throw Error('invalid evidence')
  `
  run(process.execPath, '--input-type=module', '-e', source)

  writeFileSync(join(dir, 'usage.ts'), `
    import type { Inspection } from '${pkg.name}'
    import { imagePixelAspect, evidenceContract, validateEvidence, type EvidenceRequest, type EvidenceResult } from '${pkg.name}/evidence'
    const aspect: string | null = imagePixelAspect('4:2')
    const v: 'MediaEvidence/v1' = evidenceContract
    const r: Inspection = ${JSON.stringify(report)}
    const req: EvidenceRequest = ${JSON.stringify(request)}
    const result: EvidenceResult = validateEvidence(r, req)
    const issueState: 'BLOCK' | 'UNRESOLVED' | undefined = result.issues[0]?.state
    // @ts-expect-error file identity is required
    validateEvidence(r, { role: 'COVER', primary: 0 })
  `)
  run(process.execPath, resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--exactOptionalPropertyTypes',
    '--target', 'ES2024', '--module', 'NodeNext', 'usage.ts')
  console.log(pack.filename, pack.integrity, 'CLI, isolated evidence validation and consumer types OK')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
