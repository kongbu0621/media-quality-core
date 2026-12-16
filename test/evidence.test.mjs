import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { check, inspect, validateEvidence as rootValidate } from '@kongbu0621/media-quality-core'
import { evidenceContract, isEvidenceEnvelope, validateEvidence } from '@kongbu0621/media-quality-core/evidence'

const dir = mkdtempSync(join(tmpdir(), 'quality-contract-'))
after(() => rmSync(dir, { recursive: true, force: true }))

async function fixture(name, ...output) {
  const file = join(dir, name)
  execFileSync('ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:d=0.2:r=10', ...output, file
  ])
  const bytes = readFileSync(file)
  const expected = { sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length }
  const report = await inspect(file)
  const opts = { role: name.endsWith('mp4') ? 'VIDEO' : 'COVER', primary: 0, expected }
  return { report, opts }
}

const png = await fixture('one.png', '-frames:v', '1', '-threads', '1')
const jpeg = await fixture('two.jpg', '-frames:v', '1')
const webp = await fixture('three.webp', '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '1')
const mp4 = await fixture('tracks.mp4', '-map', '0:v', '-map', '0:v', '-c:v', 'mpeg4')

function fails({ report, opts }, mutate, code) {
  const input = structuredClone(report)
  mutate(input)
  const result = validateEvidence(input, opts)
  assert.equal(result.state, 'UNRESOLVED', String(mutate))
  if (code) assert.ok(result.issues.some((i) => i.code === code), JSON.stringify(result))
}

test('root and evidence entry agree on all covered formats after a JSON round trip', () => {
  assert.equal(evidenceContract, 'MediaEvidence/v1')
  assert.equal(rootValidate, validateEvidence)
  for (const { report, opts } of [png, jpeg, webp, mp4]) {
    const reloaded = JSON.parse(JSON.stringify(report))
    assert.equal(isEvidenceEnvelope(reloaded), true)
    assert.deepEqual(validateEvidence(reloaded, opts), { state: 'ALLOW', issues: [] })
    assert.deepEqual(reloaded, report)
    const tail = { ...reloaded, diagnostics: { note: 'optional', state: 'BLOCK' } }
    assert.equal(validateEvidence(tail, opts).state, 'ALLOW')
    assert.equal(validateEvidence({ ...tail, status: 'INCOMPLETE', diagnostics: { state: 'ALLOW' } }, opts).state, 'UNRESOLVED')
    assert.equal(validateEvidence(reloaded, { ...opts, role: opts.role === 'VIDEO' ? 'COVER' : 'VIDEO' }).state, 'UNRESOLVED')
  }
})

for (const item of [png, jpeg, webp]) {
  test(item.report.format + ' requires current integrity, aspect and display evidence independently', () => {
    for (const [name, code] of [
      ['imageCheckVersion', 'IMAGE_RECHECK_REQUIRED'], ['imageIntegrity', 'IMAGE_RECHECK_REQUIRED'],
      ['imageDisplayVersion', 'IMAGE_DISPLAY_RECHECK_REQUIRED'], ['imageAspectChecked', 'IMAGE_ASPECT_RECHECK_REQUIRED']
    ]) {
      fails(item, (r) => delete r[name], code)
      for (const value of [undefined, null, false, String(item.report[name]) + '!', 0, 999]) {
        fails(item, (r) => { r[name] = value }, code)
      }
    }
    const old = structuredClone(item.report)
    delete old.imageDisplayVersion
    assert.equal(check(old, { ...item.opts, maxWidth: 64, geometry: 'ENCODED' }).state, 'ALLOW')
    assert.equal(validateEvidence(old, item.opts).state, 'UNRESOLVED')
    fails(item, (r) => { r.imageCheckVersion-- }, 'IMAGE_RECHECK_REQUIRED')
    fails(item, (r) => { r.checkedStreams[0].frames++ }, 'SINGLE_IMAGE_UNVERIFIED')
  })
}

test('binding is independent from claimed result, producer, config, tools and role', () => {
  const { report, opts } = png
  const { configDigest, toolchainDigest } = report
  const expected = { ...opts.expected, configDigest, toolchainDigest }
  assert.equal(validateEvidence(report, { ...opts, expected }).state, 'ALLOW')
  for (const change of [
    { sha256: jpeg.opts.expected.sha256 }, { byteLength: expected.byteLength + 1 },
    { configDigest: '1'.repeat(64) }, { toolchainDigest: '2'.repeat(64) }
  ]) {
    const request = { ...opts, expected: { ...expected, ...change } }
    assert.equal(validateEvidence(report, request).state, 'UNRESOLVED')
  }
  for (const options of [null, false, {}, { ...opts, primary: -1 }, { ...opts, expected: {} },
    { ...opts, primary: 999 }, { ...opts, role: 'ANY' }, { ...opts, verify: false }])
    assert.equal(validateEvidence(report, options).state, 'UNRESOLVED')
  for (const mutate of [
    (r) => delete r.tools.binding,
    (r) => (r.tools.ffmpeg += '-other'),
    (r) => (r.tools.ffprobe += '-other'),
    (r) => (r.tools.magick = 'other'),
    (r) => (r.configDigest = '3'.repeat(64)),
    (r) => (r.toolchainDigest = '4'.repeat(64)),
  ]) fails(png, mutate, 'CONTEXT_MISMATCH')
  fails(webp, (r) => delete r.tools.magick, 'IMAGE_RECHECK_REQUIRED')
  fails(png, (r) => { r.schema = 'Inspection/v2' }, 'BINDING')
  for (const inspector of ['0.1.0-alpha.1', 'future'])
    fails(png, (r) => { r.inspector = inspector }, 'INSPECTOR_RECHECK_REQUIRED')
})

test('invalid, partial and cancelled reports cannot supply current delivery facts', () => {
  const { report, opts } = png
  const invalid = { ...report, status: 'INVALID', reason: 'DECODE' }
  assert.equal(validateEvidence(invalid, opts).state, 'BLOCK')
  assert.equal(validateEvidence(invalid, jpeg.opts).state, 'UNRESOLVED')
  for (const change of [
    { mode: 'SAMPLE' }, { mode: 'PROBE' }, { status: 'CANCELLED' }, { reason: 'INPUT_CHANGED' },
    { status: 'FUTURE' }, { inventoryComplete: false }, { checkedStreams: [] }, { audioSignal: 'PRESENT' },
  ]) fails(png, (r) => Object.assign(r, change))
})

test('each picture needs its own complete frame count and display evidence', () => {
  const { report, opts } = mp4
  assert.equal(report.streamInventory.length, 2)
  const copy = structuredClone(report)
  copy.checkedStreams.reverse()
  assert.equal(validateEvidence(copy, opts).state, 'ALLOW')
  for (const i of [0, 1]) {
    fails(mp4, (r) => delete r.streamInventory[i].geometryFrames, 'FRAME_GEOMETRY_RECHECK_REQUIRED')
    fails(mp4, (r) => r.streamInventory[i].geometryFrames++, 'FRAME_GEOMETRY_RECHECK_REQUIRED')
    fails(mp4, (r) => delete r.streamInventory[i].displayTransformVerified, 'DISPLAY_CONFLICT')
    fails(mp4, (r) => delete r.checkedStreams[i].range, 'STREAM_SET')
    fails(mp4, (r) => (r.checkedStreams[i].index = 1 - i), 'STREAM_SET')
    fails(mp4, (r) => (r.streamInventory[i].streamDuration.source = 'format.duration'), 'CONFLICTING_REPORT')
  }
})

test('unknown display facts stay unknown without excusing contradictory measurements', () => {
  const { report, opts } = png
  for (const change of [
    { rotation: null, displayWidth: null, displayHeight: null },
    { pixelAspect: '2:1', displayWidth: null, displayHeight: null },
    { rotation: 270, displayWidth: 48, displayHeight: 64, pixelAspect: '1:1' },
  ]) {
    const r = structuredClone(report)
    Object.assign(r.streamInventory[0], change)
    assert.equal(validateEvidence(r, opts).state, 'ALLOW')
  }
  for (const change of [
    { displayTransformVerified: false }, { pixelAspect: '2:1' }, { rotation: 45 },
    { rotation: 90 }, { rotation: null }, { displayWidth: 750 }, { displayHeight: 0 }
  ]) fails(png, (r) => Object.assign(r.streamInventory[0], change), 'DISPLAY_CONFLICT')
})

test('closed delivery fields, data objects and historical envelopes', () => {
  const { report, opts } = mp4
  const sparse = { schema: 'Inspection/v1', streamInventory: [{ index: 0 }], checkedStreams: [{ index: 0 }] }
  assert.equal(isEvidenceEnvelope(sparse), true)
  assert.equal(validateEvidence(sparse, opts).state, 'UNRESOLVED')
  for (const mutate of [
    (r) => (r.optional = 'new'), (r) => (r.tools.required = true),
    (r) => (r.streamInventory[0].revision = 1), (r) => (r.checkedStreams[0].required = true),
    (r) => (r.checkedStreams[0].range.future = true), (r) => (r.containerDuration.rounded = 1),
    (r) => (r.streamInventory[0].streamDuration.revision = 1),
    (r) => (r.diagnostics = { action: { enabled: true } }), (r) => (r.diagnostics = { future: false }),
    (r) => (r.diagnostics = ['ok']), (r) => (r.diagnostics = null),
    (r) => (r.diagnostics = { note: '\ud800' }), (r) => { delete r.checkedStreams[0] },
    (r) => (r.checkedStreams.hidden = 42), (r) => Object.defineProperty(r, 'hidden', { value: true }),
    (r) => (r[Symbol('required')] = true), (r) => (r.diagnostics = r), (r) => (r.diagnostics = new Date())
  ]) {
    const r = structuredClone(report)
    mutate(r)
    assert.equal(isEvidenceEnvelope(r), false)
    assert.equal(validateEvidence(r, opts).state, 'UNRESOLVED')
  }
  let reads = 0
  const getter = { ...report, get status() { reads++; return 'COMPLETE' } }
  const proxy = new Proxy(report, { getPrototypeOf() { throw new Error('unexpected inspection') } })
  for (const value of [getter, proxy, undefined, null, true, 4, 'text', {}, [], [report], new Set()])
    assert.equal(validateEvidence(value, opts).state, 'UNRESOLVED')
  assert.equal(reads, 0)
})
