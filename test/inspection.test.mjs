import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { createInspector, inspect, check } from '../dist/index.js'

const dir = mkdtempSync(join(tmpdir(), '验片 test '))
after(() => rmSync(dir, { recursive: true, force: true }))
const file = (name) => join(dir, name)
const make = (out, ...args) => {
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args, file(out)])
  return file(out)
}
const ok = make(
  '短 片.mp4',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=s=320x240:r=25:d=2',
  '-f',
  'lavfi',
  '-i',
  'sine=d=2',
  '-c:v',
  'mpeg4',
  '-q:v',
  '6',
  '-c:a',
  'aac',
  '-movflags',
  '+faststart'
)
const bytes = readFileSync(ok),
  sha = createHash('sha256').update(bytes).digest('hex')
const broken = file('broken.mp4')
writeFileSync(broken, bytes.subarray(0, Math.floor((bytes.length * 2) / 3)))
const rotated = make('rotated.mp4', '-display_rotation', '90', '-i', ok, '-an', '-c:v', 'copy')
const extra = make(
  'extra.mp4',
  '-i',
  ok,
  '-f',
  'lavfi',
  '-i',
  'color=c=red:s=160x120:r=25:d=2',
  '-map',
  '0:v',
  '-map',
  '0:a',
  '-map',
  '1:v',
  '-c',
  'copy',
  '-c:v:1',
  'mpeg4',
  '-disposition:v:1',
  '0'
)
const mixed = make(
  'mixed.mp4',
  '-i',
  ok,
  '-f',
  'lavfi',
  '-i',
  'sine=d=3',
  '-map',
  '0:v',
  '-map',
  '1:a',
  '-c:v',
  'copy',
  '-c:a',
  'aac'
)
const fixture = await inspect(ok)

test('full scan is explicit, portable JSON, with no local path', () => {
  assert.equal(fixture.inputSha256, sha)
  assert.equal(fixture.byteLength, bytes.length)
  assert.equal(fixture.status, 'COMPLETE')
  assert.equal(check(fixture, { requireAudio: true }).state, 'ALLOW')
  assert.deepEqual(
    fixture.checkedStreams.map((c) => c.index),
    [0, 1]
  )
  assert.equal(fixture.checkedStreams[0].frames, 50)
  assert.equal(fixture.audioSignal, 'UNKNOWN')
  assert.ok(!JSON.stringify(fixture).includes('短 片'))
})
test('identity is exact and lowercase', () => {
  for (const value of [sha.toUpperCase(), sha.slice(1), ' ' + sha, '', 'z'.repeat(64)])
    assert.notEqual(check(fixture, { expected: { sha256: value, byteLength: bytes.length } }).state, 'ALLOW')
  assert.notEqual(check(fixture, { expected: { sha256: sha, byteLength: bytes.length + 1 } }).state, 'ALLOW')
})
test('tail damage is not certified by a readable header', async () => {
  const probe = await inspect(broken, { mode: 'PROBE' })
  assert.equal(probe.status, 'COMPLETE')
  assert.equal(check(probe).state, 'UNRESOLVED')
  const full = await inspect(broken)
  assert.notEqual(full.status, 'COMPLETE')
  assert.notEqual(check(full).state, 'ALLOW')
})
test('prefix is never a full decode', async () => {
  const r = await inspect(ok, { mode: 'SAMPLE', sampleMs: 300 })
  assert.equal(r.status, 'COMPLETE')
  assert.ok(r.checkedStreams[0].frames < 50)
  assert.equal(check(r).state, 'UNRESOLVED')
})
test('selected coverage cannot hide the second video', async () => {
  const r = await inspect(extra, { streams: [0, 1] })
  assert.equal(r.status, 'COMPLETE')
  assert.deepEqual(check(r, { indices: [0, 1] }).extra, [2])
  assert.deepEqual(check(r).uncovered, [2])
  assert.equal(check(r).state, 'UNRESOLVED')
  assert.equal(check(await inspect(extra)).state, 'ALLOW')
  assert.equal((await inspect(ok, { streams: [83] })).status, 'INCOMPLETE')
})
test('rotation applied once and silent video accepted unless audio required', async () => {
  const r = await inspect(rotated)
  const s = r.streamInventory[0]
  assert.deepEqual([s.width, s.height, s.displayWidth, s.displayHeight], [320, 240, 240, 320])
  assert.equal(check(r, { primary: 0, geometry: 'DISPLAY', maxWidth: 240 }).state, 'ALLOW')
  assert.equal(check(r, { primary: 0, geometry: 'ENCODED', maxWidth: 240 }).state, 'BLOCK')
  assert.equal(check(r, { requireAudio: true }).state, 'BLOCK')
})
test('two cover ratios are separate inputs', async () => {
  for (const [w, h] of [
    [120, 160],
    [160, 120],
  ]) {
    const png = make(
      w + '.png',
      '-f',
      'lavfi',
      '-i',
      'color=s=' + w + 'x' + h,
      '-frames:v',
      '1',
      '-threads',
      '1'
    )
    const r = await inspect(png)
    assert.equal(check(r, { primary: 0, geometry: 'ENCODED', maxWidth: w, maxHeight: h }).state, 'ALLOW')
    assert.equal(r.checkedStreams[0].frames, 1)
  }
})
test('duration source cannot be substituted', async () => {
  const r = await inspect(mixed)
  const by = (basis) => check(r, { primary: 0, duration: { basis, numerator: '5', denominator: '2' } }).state
  assert.equal(by('PRIMARY_VIDEO'), 'ALLOW')
  assert.equal(by('CONTAINER'), 'BLOCK')
  assert.equal(by('OTHER'), 'UNRESOLVED')
  r.containerDuration = null
  assert.equal(by('CONTAINER'), 'UNRESOLVED')
  assert.equal(by('PRIMARY_VIDEO'), 'ALLOW')
})
test('unsupported input and missing tools fail closed', async () => {
  const empty = file('empty')
  writeFileSync(empty, '')
  assert.equal((await inspect(empty)).status, 'INVALID')
  assert.equal((await inspect(dir)).status, 'INCOMPLETE')
  assert.equal((await inspect(file('missing'))).status, 'INCOMPLETE')
  for (const opt of ['ffprobe', 'ffmpeg'])
    assert.equal((await inspect(ok, { [opt]: file('missing') })).reason, 'TOOL_UNAVAILABLE')
  for (const options of [{ mode: 'other' }, { streams: [0, 0] }, { streams: [-1] }, { timeoutMs: 0 }])
    await assert.rejects(inspect(ok, options), RangeError)
})
test('cache shares work, isolates mutations and splits configurations', async () => {
  const pool = createInspector()
  const [a, b] = await Promise.all([pool.inspect(ok), pool.inspect(ok)])
  a.checkedStreams.length = 0
  assert.equal(b.checkedStreams.length, 2)
  assert.equal((await pool.inspect(ok)).checkedStreams.length, 2)
  assert.equal(pool.stats().runs, 1)
  await pool.inspect(ok, { mode: 'PROBE' })
  await pool.inspect(ok, { streams: [0] })
  assert.equal(pool.stats().runs, 3)
  await pool.inspect(broken)
  assert.equal(pool.stats().cached, 3)
})
async function untilActive(pool) {
  for (let i = 0; i < 500 && !pool.stats().active; i++) await wait(5)
  assert.equal(pool.stats().active, 1)
}
test('one cancelled subscriber cannot abort another', async () => {
  const pool = createInspector(),
    c = new AbortController()
  const first = pool.inspect(ok, {}, c.signal),
    other = pool.inspect(ok)
  await untilActive(pool)
  for (let i = 0; i < 400 && pool.stats().subscribers !== 2; i++) await wait(5)
  assert.equal(pool.stats().subscribers, 2)
  c.abort()
  assert.equal((await first).status, 'CANCELLED')
  assert.equal((await other).status, 'COMPLETE')
  assert.equal(pool.stats().cached, 1)
})
test('last abort drains the child, retry is fresh', async () => {
  const pool = createInspector(),
    c = new AbortController()
  const a = pool.inspect(ok, {}, c.signal)
  await untilActive(pool)
  c.abort()
  assert.equal((await a).status, 'CANCELLED')
  assert.equal(pool.stats().active, 0)
  assert.equal(pool.stats().cached, 0)
  assert.equal((await pool.inspect(ok)).status, 'COMPLETE')
  assert.equal((await pool.inspect(ok, {}, c.signal)).status, 'CANCELLED')
})
test('same path changed during scan invalidates the report', async () => {
  const path = file('change.mp4'),
    pool = createInspector()
  writeFileSync(path, bytes)
  const a = pool.inspect(path)
  await untilActive(pool)
  writeFileSync(path, Buffer.alloc(bytes.length))
  assert.equal((await a).reason, 'INPUT_CHANGED')
  assert.equal(pool.stats().cached, 0)
})
test('CLI stdout is JSON and exit status distinguishes failure', () => {
  for (const [f, code] of [
    [ok, 0],
    [broken, 1],
  ]) {
    const p = spawnSync(process.execPath, ['dist/cli.js', f], { encoding: 'utf8' })
    assert.equal(p.status, code)
    assert.equal(JSON.parse(p.stdout).schema, 'Inspection/v1')
  }
})
