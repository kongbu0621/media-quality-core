import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { check, inspect, validateEvidence as rootValidate } from '@kongbu0621/media-quality-core'
import { evidenceContract, imagePixelAspect, isEvidenceEnvelope, validateEvidence } from '@kongbu0621/media-quality-core/evidence'

const dir = mkdtempSync(join(tmpdir(), 'quality-contract-'))
after(() => rmSync(dir, { recursive: true, force: true }))

async function fixture(name, ...output) {
  const file = join(dir, name)
  execFileSync('ffmpeg', [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:d=0.2:r=10', ...output, file
  ])
  return read(name)
}

async function read(name, mode = 'FULL') {
  const file = join(dir, name)
  const bytes = readFileSync(file)
  const expected = { sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length }
  const report = await inspect(file, { mode })
  const opts = { role: /\.(mp4|mkv)$/.test(name) ? 'VIDEO' : 'COVER', primary: 0, expected }
  return { report, opts }
}

const png = await fixture('one.png', '-frames:v', '1', '-threads', '1')
const jpeg = await fixture('two.jpg', '-frames:v', '1')
const webp = await fixture('three.webp', '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '1')
const mp4 = await fixture('tracks.mp4', '-map', '0:v', '-map', '0:v', '-c:v', 'mpeg4')

test('Matroska rotation tags keep their meaning across casing, history and display limits', async () => {
  const name = 'tagged.mkv'
  const { report, opts } = await fixture(name, '-c:v', 'mpeg4', '-metadata:s:v:0', 'ROTATE=90', '-write_crc32', '0')
  const bytes = readFileSync(join(dir, name))
  const position = bytes.indexOf('ROTATE')
  assert.ok(position >= 0)
  for (const key of ['ROTATE', 'rotate', 'Rotate']) {
    bytes.write(key, position)
    writeFileSync(join(dir, name), bytes)
    const item = await read(name)
    const row = item.report.streamInventory[0]
    assert.deepEqual([row.rotation, row.displayWidth, row.displayHeight], [90, 48, 64], key)
    assert.equal(item.report.videoDisplayVersion, 1)
    assert.equal(check(item.report, { ...item.opts, geometry: 'DISPLAY', maxHeight: 48 }).state, 'BLOCK')
    assert.equal(check(item.report, { ...item.opts, geometry: 'ENCODED', maxHeight: 48 }).state, 'ALLOW')
    assert.equal(validateEvidence(item.report, item.opts).state, 'ALLOW')
  }
  const plain = await fixture('untagged.mkv', '-c:v', 'mpeg4')
  const first = plain.report.streamInventory[0]
  assert.deepEqual([first.rotation, first.displayWidth, first.displayHeight], [0, 64, 48])
  assert.equal(validateEvidence(plain.report, plain.opts).state, 'ALLOW')
  for (const format of ['matroska', 'webm', 'matroska,webm']) {
    const old = structuredClone(report)
    old.format = format
    delete old.videoDisplayVersion
    assert.ok(isEvidenceEnvelope(old))
    const problem = { path: 'videoDisplayVersion', code: 'FRAME_GEOMETRY_RECHECK_REQUIRED', state: 'UNRESOLVED' }
    assert.deepEqual(validateEvidence(old, opts).issues[0], problem)
    assert.deepEqual(check(old, { ...opts, geometry: 'DISPLAY', maxHeight: 48 }).issues[0], problem)
    assert.equal(check(old, { ...opts, geometry: 'ENCODED', maxHeight: 48 }).state, 'ALLOW')
    for (const version of [0, 2, '1', null])
      assert.deepEqual(validateEvidence({ ...old, videoDisplayVersion: version }, opts).issues[0], problem)
  }
  for (const item of [mp4, png, jpeg, webp]) {
    assert.equal(item.report.videoDisplayVersion, undefined)
    fails(item, r => r.videoDisplayVersion = 1, 'CONFLICTING_REPORT')
  }
})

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

test('binding failures identify the report field or the request value that failed', () => {
  const { report, opts } = png
  const issue = (path, code = 'BINDING') => ({ path, code, state: 'UNRESOLVED' })
  for (const [path, value] of [
    ['schema', 'Inspection/v2'], ['inputSha256', jpeg.report.inputSha256],
    ['byteLength', report.byteLength + 1], ['byteLength', null]
  ]) {
    const changed = { ...report, [path]: value }
    assert.deepEqual(check(changed, opts).issues[0], issue(path))
    assert.deepEqual(validateEvidence(changed, opts).issues[0], issue(path))
  }
  for (const [field, value] of [['sha256', 'invalid'], ['byteLength', -1]]) {
    const request = { ...opts, expected: { ...opts.expected, [field]: value } }
    assert.deepEqual(check(report, request).issues, [issue('expected.' + field)])
    assert.deepEqual(validateEvidence(report, request).issues, [issue('expected.' + field)])
  }
  for (const [field, value] of [['primary', -1], ['role', 'other']]) {
    assert.deepEqual(validateEvidence(report, { ...opts, [field]: value }).issues, [issue(field)])
  }
  for (const field of ['configDigest', 'toolchainDigest']) {
    const request = { ...opts, expected: { ...opts.expected, [field]: '0'.repeat(64) } }
    assert.deepEqual(validateEvidence(report, request).issues, [issue(field, 'CONTEXT_MISMATCH')])
  }
  const unbound = structuredClone(report)
  delete unbound.tools.binding
  assert.deepEqual(validateEvidence(unbound, opts).issues, [issue('tools.binding', 'CONTEXT_MISMATCH')])
  // A probe can identify a damaged empty file. Delivery still requires non-empty bytes.
  const empty = {
    ...report, byteLength: 0, inputSha256: createHash('sha256').digest('hex'),
    status: 'INVALID', reason: 'PROBE_ERROR', inventoryComplete: false, streamInventory: [], checkedStreams: []
  }
  const request = { ...opts, expected: { sha256: empty.inputSha256, byteLength: 0 } }
  assert.equal(check(empty, request).state, 'BLOCK')
  assert.deepEqual(validateEvidence(empty, request).issues, [issue('expected.byteLength')])
})

test('request diagnostics never read accessors or proxies before checking plain data', () => {
  const { report, opts } = png
  let reads = 0
  for (const request of [
    { ...opts, get primary() { reads++; return 0 } },
    { ...opts, expected: { ...opts.expected, get byteLength() { reads++; return 1 } } },
    new Proxy(opts, { get() { reads++ } })
  ]) {
    const result = validateEvidence(report, request)
    assert.equal(result.state, 'UNRESOLVED')
    assert.equal(result.issues[0].code, 'BINDING')
  }
  assert.equal(reads, 0)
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

test('damage applies only to the inspected bytes under a current, consistent context', async () => {
  const bytes = readFileSync(join(dir, 'one.png'))
  bytes[29] ^= 8 // invalid IHDR CRC
  writeFileSync(join(dir, 'damaged.png'), bytes)
  writeFileSync(join(dir, 'header.mp4'), readFileSync(join(dir, 'tracks.mp4')).subarray(0, 16))
  const broken = await read('damaged.png')
  const header = await read('header.mp4', 'PROBE')
  assert.equal(broken.report.reason, 'DECODE_ERROR')
  assert.equal(header.report.reason, 'PROBE_ERROR')
  for (const item of [broken, header, await read('damaged.png', 'SAMPLE'), await read('header.mp4')]) {
    const { report, opts } = item
    const result = validateEvidence(report, opts)
    assert.equal(result.state, 'BLOCK')
    assert.equal(result.issues.find(i => i.code === report.reason)?.state, 'BLOCK')
    assert.equal(result.issues.find(i => i.code === 'STREAM_SET')?.state, 'UNRESOLVED')
    for (const key of ['configDigest', 'toolchainDigest']) {
      const expected = { ...opts.expected, [key]: '0'.repeat(64) }
      assert.equal(validateEvidence(report, { ...opts, expected }).state, 'UNRESOLVED')
    }
    for (const edit of [
      r => delete r.inspector, r => r.inspector = '0.1.0-alpha.1', r => r.inspector = 'future',
      r => delete r.tools, r => delete r.tools.binding, r => r.tools.ffprobe += '-other',
      r => r.mode = 'unknown', r => r.reason = 'FUTURE', r => r.reason = 'REQUEST_COVERED',
    ]) fails(item, edit)
  }
  assert.doesNotThrow(() => fails(broken, r => r.checkedStreams[0].index++))
  fails(broken, r => r.checkedStreams[0].status = 'COMPLETE')
  fails(broken, r => r.checkedStreams[0].reason = 'FUTURE')
  fails(header, r => r.inventoryComplete = true)
  for (const reason of ['REQUEST_COVERED', 'DECODE_ERROR', 'PROBE_ERROR', 'FUTURE']) {
    fails(png, r => Object.assign(r, { status: 'INVALID', reason }))
  }
})

test('decoded range must be able to cover its own stream, including the final packet allowance', async () => {
  const item = await fixture('sound.mp4', '-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'aac', '-c:v', 'mpeg4')
  const { report, opts } = item
  report.checkedStreams.reverse()
  assert.deepEqual(report.streamInventory.map(s => s.kind), ['video', 'audio'])
  assert.equal(validateEvidence(report, opts).state, 'ALLOW')
  for (const s of report.streamInventory) {
    assert.ok(s.streamDuration)
    const bad = structuredClone(report)
    const row = bad.checkedStreams.find(c => c.index === s.index)
    row.range = { start: '-2', end: '-1', timeBase: '1/44100' }
    assert.deepEqual(check(bad).uncovered, [s.index])
    assert.equal(validateEvidence(bad, opts).state, 'UNRESOLVED')
    // End and start are output ticks, independent of the input time base.
    // The declared duration can equal twice the span but cannot exceed it.
    const { numerator, denominator } = s.streamDuration
    const start = -(10n ** 18n)
    const end = start + BigInt(numerator)
    row.range = { start: String(start), end: String(end), timeBase: '1/' + (2n * BigInt(denominator)) }
    assert.equal(validateEvidence(bad, opts).state, 'ALLOW')
    row.range.end = String(end - 1n)
    assert.equal(validateEvidence(bad, opts).state, 'UNRESOLVED')
  }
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

test('an audio label cannot conceal an additional picture with its own geometry', () => {
  const { report, opts } = mp4
  const second = report.streamInventory[1]
  assert.equal(second.kind, 'video')
  for (const field of ['width', 'height', 'displayWidth', 'displayHeight', 'pixelAspect', 'geometryFrames']) {
    const bad = structuredClone(report)
    const row = bad.streamInventory[1]
    row.kind = 'audio'
    row.width = row.height = row.displayWidth = row.displayHeight = row.pixelAspect = null
    delete row.geometryFrames
    row[field] = second[field]
    assert.equal(check(bad, { role: 'VIDEO', primary: 0, requireAudio: true }).state, 'UNRESOLVED', field)
    assert.equal(validateEvidence(bad, opts).state, 'UNRESOLVED', field)
  }
  fails(mp4, r => {
    r.streamInventory[1].kind = 'audio'
    delete r.streamInventory[1].geometryFrames
  })
})

test('a decode diagnostic cannot attribute damage to an ambiguous stream or contradictory row', async () => {
  const bytes = readFileSync(join(dir, 'one.png'))
  bytes[29] ^= 8
  writeFileSync(join(dir, 'crc-error.png'), bytes)
  const broken = await read('crc-error.png')
  const { report, opts } = broken
  assert.equal(report.reason, 'DECODE_ERROR')
  assert.equal(validateEvidence(report, opts).state, 'BLOCK')
  // Zero exit does not erase an explicit decoder error. A process stopped by
  // a signal can also emit an error before its exit status becomes unavailable.
  for (const exitCode of [0, null]) {
    const observed = structuredClone(report)
    observed.checkedStreams[0].exitCode = exitCode
    assert.equal(validateEvidence(observed, opts).state, 'BLOCK')
  }
  for (const edit of [
    r => r.streamInventory.push({ ...r.streamInventory[0], kind: 'audio' }),
    r => r.checkedStreams.push({ ...png.report.checkedStreams[0] }),
    r => r.checkedStreams.unshift({ ...png.report.checkedStreams[0] }),
    r => r.checkedStreams[0].mode = 'SAMPLE',
    r => delete r.checkedStreams[0].frames,
    r => r.checkedStreams[0].frames = -1,
    r => { r.checkedStreams[0].frames = -1; r.checkedStreams[0].range = png.report.checkedStreams[0].range },
    r => r.checkedStreams[0].exitCode = {},
    r => r.checkedStreams[0].exitCode = -1,
    r => r.checkedStreams[0].range = { start: '0', end: '-1', timeBase: '1/25' },
    r => r.streamInventory[0].kind = 'subtitle',
    r => r.streamInventory[0].kind = 'audio',
    r => r.streamInventory[0].attached = null,
    r => { r.checkedStreams[0].frames = 1; r.checkedStreams[0].range = { start: '2', end: '1', timeBase: '1/25' } },
    r => { r.reason = 'DECODE'; r.checkedStreams = [{}] },
    r => { r.reason = 'DECODE'; r.checkedStreams[0].status = 'CANCELLED' },
    r => { r.reason = 'DECODE'; r.checkedStreams[0].index++ }
  ]) fails(broken, edit, 'CONFLICTING_REPORT')
})

test('a report-level diagnostic cannot contradict a complete or incomplete row', () => {
  const damaged = structuredClone(png)
  const { report, opts } = damaged
  Object.assign(report, { status: 'INVALID', reason: 'DECODE' })
  assert.equal(validateEvidence(report, opts).state, 'BLOCK')
  for (const patch of [
    { exitCode: 1 }, { exitCode: null }, { frames: 0, range: null }, { range: null }, { reason: 'PREFIX' },
    { status: 'INCOMPLETE' }, { status: 'INCOMPLETE', reason: 'DECODE_ERROR' },
    { status: 'INCOMPLETE', reason: 'PREFIX' }, { status: 'INCOMPLETE', reason: 'METADATA_ONLY' }
  ]) fails(damaged, r => Object.assign(r.checkedStreams[0], patch), 'CONFLICTING_REPORT')
})

test('missing terminal evidence on a sibling requires a zero exit in both decode modes', async () => {
  for (const mode of ['FULL', 'SAMPLE']) {
    const item = await read('tracks.mp4', mode)
    const { report, opts } = item
    Object.assign(report, { status: 'INVALID', reason: 'DECODE_ERROR' })
    Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR' })
    Object.assign(report.checkedStreams[0], { status: 'INCOMPLETE', reason: 'NO_END_EVIDENCE' })
    assert.equal(report.checkedStreams[0].exitCode, 0)
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    for (const code of [1, null])
      fails(item, r => { r.checkedStreams[0].exitCode = code }, 'CONFLICTING_REPORT')
  }
})

test('local checks and delivery validation distinguish an invalid label from observed damage', () => {
  const { report, opts } = structuredClone(mp4)
  Object.assign(report, { status: 'INVALID', reason: 'DECODE' })
  for (const stream of report.streamInventory) delete stream.geometryFrames
  for (const row of report.checkedStreams)
    Object.assign(row, { status: 'INCOMPLETE', reason: 'TOOL_UNAVAILABLE', frames: 0, range: null, exitCode: null })
  const verify = state => {
    for (const result of [check(report), check(report, opts), validateEvidence(report, opts)]) {
      assert.equal(result.state, state)
      if (state === 'UNRESOLVED') {
        assert.ok(result.issues.some(i => i.path === 'reason' && i.code === 'CONFLICTING_REPORT'))
        assert.ok(result.issues.every(i => i.state === state))
      }
    }
  }
  verify('UNRESOLVED')
  report.reason = 'DECODE_ERROR'
  verify('UNRESOLVED')
  Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR', exitCode: 1 })
  verify('BLOCK')
  report.checkedStreams[0].exitCode = 0
  verify('UNRESOLVED')
  report.checkedStreams.shift()
  verify('BLOCK')
  report.checkedStreams.push(structuredClone(report.checkedStreams[0]))
  verify('UNRESOLVED')
})

test('an unavailable decoder cannot produce frames, an exit code or a damage observation', async () => {
  for (const mode of ['FULL', 'SAMPLE']) {
    const item = await read('tracks.mp4', mode)
    const { report, opts } = item
    delete report.containerIntegrity
    for (const stream of report.streamInventory) delete stream.geometryFrames
    for (const row of report.checkedStreams)
      Object.assign(row, { status: 'INCOMPLETE', reason: 'TOOL_UNAVAILABLE', exitCode: null, frames: 0, range: null })
    report.status = 'INVALID'
    fails(item, r => { r.reason = 'DECODE' }, 'CONFLICTING_REPORT')

    // An independent decoder can still have observed damage on another track.
    Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR', exitCode: 1 })
    for (const reason of ['DECODE', 'DECODE_ERROR']) {
      report.reason = reason
      assert.equal(validateEvidence(report, opts).state, 'BLOCK')
      fails(item, r => { r.streamInventory[0].geometryFrames = 0 }, 'CONFLICTING_REPORT')
      for (const change of [
        { exitCode: 0 }, { exitCode: 1 },
        { frames: 1, range: { start: '0', end: '1', timeBase: '1/25' } }
      ]) fails(item, r => Object.assign(r.checkedStreams[0], change), 'CONFLICTING_REPORT')
    }
  }
})

test('a failed track permits partial coverage but completed siblings must match their decode mode', async () => {
  for (const mode of ['FULL', 'SAMPLE']) {
    const item = await read('tracks.mp4', mode)
    const { report, opts } = item
    assert.equal(report.status, 'COMPLETE')
    Object.assign(report, { status: 'INVALID', reason: 'DECODE_ERROR' })
    Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR' })
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    for (const edit of [
      r => r.streamInventory[0].kind = 'audio',
      r => r.checkedStreams[0].exitCode = 1,
      r => r.checkedStreams[0].reason = mode === 'FULL' ? 'PREFIX' : 'EOF'
    ]) fails(item, edit, 'CONFLICTING_REPORT')
    report.streamInventory[0].declaredFrames = '100'
    assert.equal(validateEvidence(report, opts).state, mode === 'FULL' ? 'UNRESOLVED' : 'BLOCK')
    Object.assign(report.checkedStreams[0], { status: 'INCOMPLETE', reason: 'TOOL_ERROR' })
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    report.checkedStreams.shift()
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
  }
})

test('damage requires a coherent result for each attempted decode, including unfinished tracks', async () => {
  for (const mode of ['FULL', 'SAMPLE']) {
    const item = await read('tracks.mp4', mode)
    const { report, opts } = item
    Object.assign(report, { status: 'INVALID', reason: 'DECODE_ERROR' })
    Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR' })
    const peer = report.checkedStreams[0]
    assert.ok(peer.frames > 1)
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    if (mode === 'FULL') {
      fails(item, r => r.streamInventory[0].attached = true, 'CONFLICTING_REPORT')
      fails(item, r => r.streamInventory[0].geometryFrames++, 'CONFLICTING_REPORT')
    }
    Object.assign(peer, { status: 'INCOMPLETE', reason: 'TOOL_ERROR' })
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    for (const kind of ['audio', 'subtitle', 'unknown', 'future'])
      fails(item, r => r.streamInventory[0].kind = kind, 'CONFLICTING_REPORT')
    for (const reason of ['ABORTED', 'UNSUPPORTED_STREAM', 'FUTURE', 'REQUEST_COVERED'])
      fails(item, r => r.checkedStreams[0].reason = reason, 'CONFLICTING_REPORT')
    for (const reason of ['SHORT_DECODE', 'SHORT_FRAME_COUNT', 'AVI_INDEX_CONFLICT', 'ATTACHED_FRAME_COUNT',
      'IMAGE_DIMENSIONS_UNVERIFIED'])
      fails(item, r => r.checkedStreams[0].reason = reason, 'CONFLICTING_REPORT')
    if (mode === 'FULL') {
      peer.reason = 'SHORT_FRAME_COUNT'
      report.streamInventory[0].declaredFrames = String(peer.frames + 1)
      assert.equal(validateEvidence(report, opts).state, 'BLOCK')
      peer.reason = 'SHORT_DECODE'
      report.streamInventory[0].declaredFrames = null
      peer.range = { start: '0', end: '1', timeBase: '1/100' }
      assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    }

    // Undecoded tracks can coexist with damage on a different track.
    report.streamInventory[0] = { index: 0, kind: 'subtitle', attached: false }
    Object.assign(peer, { reason: 'UNSUPPORTED_STREAM', exitCode: null, frames: 0, range: null })
    assert.equal(validateEvidence(report, opts).state, 'BLOCK')
    for (const edit of [
      r => { r.reason = 'DECODE'; r.checkedStreams.pop() },
      r => r.streamInventory[0].kind = 'future',
      r => r.checkedStreams[0].exitCode = 0,
      r => Object.assign(r.checkedStreams[0], { frames: 1, range: { start: '0', end: '1', timeBase: '1/25' } })
    ]) fails(item, edit, 'CONFLICTING_REPORT')
  }
})

test('only a single FULL attachment frame can coexist with confirmed damage', async () => {
  const item = await fixture('attached.mp4', '-i', join(dir, 'one.png'), '-map', '0:v', '-map', '1:v',
    '-c:v:0', 'mpeg4', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic')
  const { report, opts } = item
  assert.equal(report.status, 'COMPLETE')
  assert.equal(report.streamInventory[1].attached, true)
  assert.equal(report.checkedStreams[1].frames, 1)
  Object.assign(report, { status: 'INVALID', reason: 'DECODE_ERROR' })
  Object.assign(report.checkedStreams[0], { status: 'INVALID', reason: 'DECODE_ERROR' })
  assert.equal(validateEvidence(report, opts).state, 'BLOCK')
  fails(item, r => r.checkedStreams[1].frames++, 'CONFLICTING_REPORT')
})

test('cover pixel ratios use exact positive measurements independently of display coverage', () => {
  const partial = structuredClone(png)
  const stream = partial.report.streamInventory[0]
  Object.assign(stream, { displayWidth: null, displayHeight: null })
  for (const pixelAspect of ['0:1', '1:0', '0:0', '01:1', '1:10000000000']) {
    assert.equal(imagePixelAspect(pixelAspect), null)
    fails(partial, r => { r.streamInventory[0].pixelAspect = pixelAspect }, 'CONFLICTING_REPORT')
  }
  for (const [value, normalized] of [[null, null], ['4:2', '2:1'], ['72:72', '1:1'],
    ['4294967294:4294967292', '2147483647:2147483646']]) {
    assert.equal(imagePixelAspect(value), normalized)
    stream.pixelAspect = value
    assert.equal(validateEvidence(partial.report, partial.opts).state, 'ALLOW')
  }
})
