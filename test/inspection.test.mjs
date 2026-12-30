import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { crc32, deflateSync } from 'node:zlib'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter, getEventListeners } from 'node:events'
import childProcess, { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { createInspector, inspect, check } from '../dist/index.js'
import { DecoderProgress } from '../dist/process.js'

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
  assert.ok(!check(probe).issues.some((i) => i.code === 'CONFLICTING_REPORT'))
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
test('zero pixel limits do not condemn an asset or hide a real violation on the other axis', async () => {
  const cover = await inspectBytes('limits', still('limits.png', 'png'))
  for (const report of [cover, fixture]) {
    const { width, height } = report.streamInventory[0]
    const by = (maxWidth, maxHeight) =>
      check(report, { primary: 0, geometry: 'ENCODED', maxWidth, maxHeight })
    assert.equal(by(width, height).state, 'ALLOW')
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '42', null]) {
      assert.equal(by(bad, height).state, 'UNRESOLVED')
      assert.equal(by(width, bad).state, 'UNRESOLVED')
      const mixed = by(bad, height - 1)
      assert.equal(mixed.state, 'BLOCK')
      assert.deepEqual(
        mixed.issues.filter((i) => i.state === 'BLOCK').map((i) => i.path),
        ['Height']
      )
    }
  }
})
test('padded tool identities and ambiguous duration fields cannot justify a decision', () => {
  for (const report of [
    { ...fixture, inspector: ' ' + fixture.inspector },
    { ...fixture, tools: { ...fixture.tools, ffmpeg: fixture.tools.ffmpeg + '\n' } },
  ])
    assert.equal(check(report).state, 'UNRESOLVED')
  const report = structuredClone(fixture)
  const by = (basis) =>
    check(report, { primary: 0, duration: { basis, numerator: '1', denominator: '1' } }).state
  report.containerDuration.ticks = '0'
  assert.equal(by('CONTAINER'), 'UNRESOLVED')
  assert.equal(by('PRIMARY_VIDEO'), 'BLOCK')
  report.streamInventory[0].streamDuration.seconds = 0
  assert.equal(by('PRIMARY_VIDEO'), 'UNRESOLVED')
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
  for (const options of [
    { mode: 'other' },
    { mode: null },
    { timeoutMs: null },
    { timeoutMs: 2147483648 },
    { streams: false },
    { streams: null },
    { mode: 'FULL', sampleMs: 5 },
    { mode: 'SAMPLE', sampleMs: null },
    { ffprobe: '' },
    { streams: [0, 0] },
    { streams: [-1] },
    { timeoutMs: 0 },
  ])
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
test('completed scans and cache hits detach only their own abort listeners', async () => {
  const pool = createInspector()
  const { signal } = new AbortController()
  const observer = () => {}
  signal.addEventListener('abort', observer)
  for (let i = 0; i < 2; i++) {
    assert.equal((await pool.inspect(ok, {}, signal)).status, 'COMPLETE')
    assert.deepEqual(getEventListeners(signal, 'abort'), [observer])
  }
  assert.equal(pool.stats().runs, 1)
})

test('a close failure after the final byte prevents delivery and cache insertion', async () => {
  const read = fs.createReadStream
  for (const warm of [false, true])
    for (const cancel of [false, true]) {
      const pool = createInspector()
      const controller = new AbortController()
      if (warm) assert.deepEqual(await pool.inspect(ok), fixture)
      let reads = 0, closed = false
      try {
        fs.createReadStream = (path, options) => {
          if (path !== ok || ++reads !== 2) return read(path, options)
          return read(path, {
            ...options,
            fs: {
              open: fs.open,
              read: fs.read,
              close(fd, done) {
                fs.close(fd, (error) => {
                  closed = true
                  if (cancel) controller.abort()
                  done(error ?? Object.assign(Error('EIO ' + path), { code: 'EIO' }))
                })
              },
            },
          })
        }
        syncBuiltinESMExports()
        const report = await pool.inspect(ok, {}, controller.signal)
        assert.ok(closed)
        assert.equal(report.status, cancel ? 'CANCELLED' : 'INCOMPLETE')
        assert.equal(report.reason, cancel ? 'ABORTED' : 'READ_FAILED')
        assert.deepEqual(report.checkedStreams, fixture.checkedStreams)
        assert.equal(check(report).state, 'UNRESOLVED')
        assert.ok(!JSON.stringify(report).includes(ok))
        assert.equal(pool.stats().cached, warm ? 1 : 0)
        assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
      } finally {
        fs.createReadStream = read
        syncBuiltinESMExports()
      }
      assert.deepEqual(await pool.inspect(ok), fixture)
      assert.equal(pool.stats().runs, warm ? 1 : 2)
    }
})

// Simulate exhaustion of fs.rm's own retries. Remove the retained fixture
// with the original function after restoring the Node builtins.
async function cleanupFailure(run, failAt = 1, onFailure) {
  const remove = fs.promises.rm
  let count = 0, retained, options
  try {
    fs.promises.rm = async (path, opts) => {
      if (++count !== failAt) return remove(path, opts)
      retained = path
      options = opts
      onFailure?.()
      throw Object.assign(Error('EBUSY ' + path), { code: 'EBUSY' })
    }
    syncBuiltinESMExports()
    const result = await run()
    assert.ok(retained && existsSync(retained))
    assert.ok(options.recursive && options.maxRetries > 0 && options.retryDelay > 0)
    assert.ok(!JSON.stringify(result).includes('media-inspect-'))
    return result
  } finally {
    fs.promises.rm = remove
    syncBuiltinESMExports()
    if (retained) await remove(retained, { recursive: true, force: true })
  }
}

test('shared snapshot cleanup failure retains observations and never caches a success', async () => {
  const pool = createInspector()
  const results = await cleanupFailure(() => Promise.all([pool.inspect(ok), pool.inspect(ok)]))
  for (const r of results) {
    assert.equal(r.status, 'INCOMPLETE')
    assert.equal(r.reason, 'SNAPSHOT_CLEANUP_FAILED')
    assert.deepEqual(r.checkedStreams, fixture.checkedStreams)
    assert.deepEqual(r.streamInventory, fixture.streamInventory)
    assert.equal(check(r).state, 'UNRESOLVED')
  }
  assert.deepEqual(pool.stats(), { runs: 1, active: 0, cached: 0, subscribers: 0 })
  assert.deepEqual(await pool.inspect(ok), fixture)
  assert.equal(pool.stats().runs, 2)
})

test('cleanup of an unused snapshot affects only that follower or cache hit', async () => {
  const pool = createInspector()
  const results = await cleanupFailure(() => Promise.all([pool.inspect(ok), pool.inspect(ok)]), 2)
  assert.deepEqual(results.find(r => r.status === 'COMPLETE'), fixture)
  assert.equal(results.find(r => r.status === 'INCOMPLETE')?.reason, 'SNAPSHOT_CLEANUP_FAILED')
  const hit = await cleanupFailure(() => pool.inspect(ok))
  assert.equal(hit.status, 'INCOMPLETE')
  assert.equal(hit.reason, 'SNAPSHOT_CLEANUP_FAILED')
  assert.deepEqual(hit.checkedStreams, fixture.checkedStreams)
  assert.deepEqual(await pool.inspect(ok), fixture)
  assert.deepEqual(pool.stats(), { runs: 1, active: 0, cached: 1, subscribers: 0 })
})

test('snapshot cleanup failure preserves the original input or decoder failure', async () => {
  const empty = file('empty-cleanup')
  writeFileSync(empty, '')
  for (const path of [empty, file('no-input'), broken]) {
    const expected = await inspect(path)
    assert.notEqual(expected.status, 'COMPLETE')
    const result = await cleanupFailure(() => inspect(path))
    assert.deepEqual(result, { ...expected, diagnostics: { snapshotCleanup: 'SNAPSHOT_CLEANUP_FAILED' } })
  }
})

test('snapshot cleanup failure cannot replace cancellation or leave an active job', async () => {
  const pool = createInspector()
  const c = new AbortController()
  const result = await cleanupFailure(async () => {
    const pending = pool.inspect(ok, {}, c.signal)
    await untilActive(pool)
    c.abort()
    return pending
  })
  assert.equal(result.status, 'CANCELLED')
  assert.equal(result.reason, 'ABORTED')
  assert.equal(result.diagnostics.snapshotCleanup, 'SNAPSHOT_CLEANUP_FAILED')
  assert.deepEqual(pool.stats(), { runs: 1, active: 0, cached: 0, subscribers: 0 })
})

test('cancelling during private cleanup keeps both the tool failure and the cleanup warning', async () => {
  const pool = createInspector()
  const c = new AbortController()
  const result = await cleanupFailure(
    () => pool.inspect(ok, { mode: 'PROBE', ffprobe: file('no-such-probe') }, c.signal),
    1,
    () => c.abort()
  )
  assert.equal(result.status, 'CANCELLED')
  assert.equal(result.reason, 'ABORTED')
  assert.deepEqual(result.diagnostics, {
    priorReason: 'TOOL_UNAVAILABLE',
    snapshotCleanup: 'SNAPSHOT_CLEANUP_FAILED',
  })
  assert.deepEqual(pool.stats(), { runs: 0, active: 0, cached: 0, subscribers: 0 })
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

test('CLI honours SIGINT during snapshot cleanup even when the input already failed', () => {
  const empty = file('empty-cli')
  writeFileSync(empty, '')
  // Trigger the installed handler at a deterministic point during cleanup.
  const preload = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const remove = fs.promises.rm
    fs.promises.rm = (...args) => {
      process.emit('SIGINT')
      return remove(...args)
    }
    syncBuiltinESMExports()
  `
  for (const [path, priorReason] of [[file('missing-cli'), 'READ_FAILED'], [empty, 'EMPTY_FILE']]) {
    const args = ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'dist/cli.js', path]
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' })
    assert.equal(result.status, 130, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.status, 'CANCELLED')
    assert.equal(report.reason, 'ABORTED')
    assert.equal(report.diagnostics.priorReason, priorReason)
    assert.ok(!result.stdout.includes(path))
  }
})

test('single image delivery is separate from a successful decode and from video delivery', async () => {
  for (const [ext, codec] of [
    ['png', 'png'],
    ['jpg', 'mjpeg'],
    ['webp', 'libwebp'],
  ]) {
    const path = make(
      'cover.' + ext,
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=120x160',
      '-frames:v',
      '1',
      '-c:v',
      codec,
      '-threads',
      '1'
    )
    const single = await inspect(path)
    const opts = { role: 'COVER', primary: 0, geometry: 'ENCODED', maxWidth: 120, maxHeight: 160 }
    assert.equal(check(single, opts).state, 'ALLOW')
    assert.equal(check(single, { ...opts, maxWidth: 119 }).state, 'BLOCK')
    assert.notEqual(check(single, { role: 'VIDEO' }).state, 'ALLOW')
    const data = readFileSync(path)
    const pair = file('pair-' + ext)
    writeFileSync(pair, Buffer.concat([data, data]))
    const multi = await inspect(pair)
    assert.equal(multi.imageIntegrity, undefined)
    assert.equal(multi.checkedStreams[0].frames, 2)
    assert.equal(multi.status, 'COMPLETE')
    assert.equal(check(multi).state, 'UNRESOLVED')
    assert.equal(check(multi, opts).state, 'UNRESOLVED')
    for (const edit of [
      (r) => (r.streamInventory[0].attached = true),
      (r) => (r.streamInventory[0].codec = 'h264'),
      (r) => (r.streamInventory[0].width = null),
      (r) => (r.streamInventory[0].kind = 'audio'),
      (r) => (r.checkedStreams[0].frames = 2),
      (r) => (r.checkedStreams[0].frames = '1'),
    ]) {
      const r = structuredClone(single)
      edit(r)
      assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
    }
  }
  assert.equal(check(fixture, { role: 'VIDEO' }).state, 'ALLOW')
  assert.notEqual(check(fixture, { role: 'COVER' }).state, 'ALLOW')
})

test('reusing an older image report requires evidence of the matching integrity check', async () => {
  const path = make('legacy.png', '-f', 'lavfi', '-i', 'color=s=160x120', '-frames:v', '1', '-threads', '1')
  const saved = JSON.parse(JSON.stringify(await inspect(path)))
  const expected = { sha256: saved.inputSha256, byteLength: saved.byteLength }
  const legacy = { ...saved }
  delete legacy.imageIntegrity
  for (const r of [legacy, { ...saved, imageIntegrity: 'JPEG_EOI' }]) {
    assert.equal(check(r).state, 'UNRESOLVED')
    const result = check(r, { role: 'COVER', expected })
    assert.equal(result.state, 'UNRESOLVED')
    assert.ok(result.issues.some((i) => i.code === 'IMAGE_RECHECK_REQUIRED'))
  }
  assert.equal(saved.imageIntegrity, 'PNG_CRC_IEND')
  assert.equal(check(saved, { role: 'COVER', expected }).state, 'ALLOW')
  for (const mode of ['PROBE', 'SAMPLE']) {
    const partial = await inspect(path, { mode })
    assert.equal(partial.imageIntegrity, undefined)
    assert.equal(check(partial).state, 'UNRESOLVED')
  }
  assert.equal(fixture.imageIntegrity, undefined)
  assert.equal(check(fixture).state, 'ALLOW')
})

test('a decoder may recover pixels from a truncated JPEG or a PNG with a bad CRC', async () => {
  const pool = createInspector()
  for (const [ext, codec] of [
    ['jpg', 'mjpeg'],
    ['png', 'png'],
    ['webp', 'libwebp'],
  ]) {
    const data = readFileSync(
      make(
        'integrity.' + ext,
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=320x240',
        '-frames:v',
        '1',
        '-c:v',
        codec,
        '-threads',
        '1'
      )
    )
    const path = file('damaged-' + ext)
    if (ext === 'png') data[29] ^= 8
    writeFileSync(path, ext === 'png' ? data : data.subarray(0, -1))
    const r = await pool.inspect(path)
    assert.equal(r.imageIntegrity, undefined)
    assert.notEqual(r.status, 'COMPLETE', ext)
    assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
    assert.equal(pool.stats().cached, 0)
  }
})

test('every complete report binds one consistent decode to each inventoried stream', () => {
  const reordered = structuredClone(fixture)
  reordered.checkedStreams.reverse()
  assert.equal(check(reordered).state, 'ALLOW')
  for (const change of [
    (r) => r.checkedStreams.push({ ...r.checkedStreams[0], status: 'INVALID' }),
    (r) => r.checkedStreams.push({ ...r.checkedStreams[0], index: 88 }),
    (r) => (r.checkedStreams[0].range = null),
    (r) => (r.checkedStreams[0].range.end = '-1'),
    (r) => (r.checkedStreams[0].range.timeBase = '1/0'),
    (r) => (r.checkedStreams[0].frames = 1.5),
    (r) => (r.streamInventory[0].declaredFrames = '51'),
    (r) => (r.streamInventory[0].kind = 'other'),
    (r) => (r.streamInventory[0].index = r.checkedStreams[0].index = -1),
    (r) => (r.inventoryComplete = 'true'),
    (r) => (r.reason = 'INPUT_CHANGED'),
    (r) => (r.sampleMs = 10),
    (r) => (r.tools.ffprobe = null),
    (r) => (r.configDigest = ''),
    (r) => (r.toolchainDigest = ''),
    (r) => (r.inspector = ''),
    (r) => (r.format = 'unexpected'),
    (r) => (r.checkedStreams = [null]),
    (r) => (r.streamInventory = null),
  ]) {
    const r = structuredClone(fixture)
    change(r)
    assert.equal(check(r).state, 'UNRESOLVED', String(change))
  }
  const audio = structuredClone(fixture)
  audio.streamInventory[1].declaredFrames = '9999999'
  assert.equal(check(audio).state, 'ALLOW')
})

test('unbound evidence cannot impose a block on another file or answer its constraints', () => {
  const other = { sha256: '0'.repeat(64), byteLength: fixture.byteLength }
  const constraints = { expected: other, primary: 0, maxWidth: 1, geometry: 'ENCODED' }
  assert.equal(check(fixture, constraints).state, 'UNRESOLVED')
  assert.equal(check({ ...fixture, status: 'INVALID' }, constraints).state, 'UNRESOLVED')
  // The successful REQUEST_COVERED rows do not explain an INVALID label.
  const conflict = check({ ...fixture, status: 'INVALID' })
  assert.equal(conflict.state, 'UNRESOLVED')
  assert.deepEqual(conflict.issues, [{ path: 'reason', code: 'CONFLICTING_REPORT', state: 'UNRESOLVED' }])
  for (const options of [
    { expected: null },
    { duration: null },
    { indices: 0 },
    { indices: null },
    { role: 'OTHER' },
    { requireAudio: 'yes' },
    { maxWidht: 1 },
  ]) {
    assert.equal(check(fixture, options).state, 'UNRESOLVED')
  }
})

test('duration source, exact ticks, and independent display axes are checked before limits', () => {
  const r = structuredClone(fixture)
  const s = r.streamInventory[0]
  const time = (basis) =>
    check(r, { primary: 0, duration: { basis, numerator: '2', denominator: '1' } }).state
  s.streamDuration.source = 'format.duration'
  assert.equal(time('PRIMARY_VIDEO'), 'UNRESOLVED')
  assert.equal(time('CONTAINER'), 'ALLOW')
  r.containerDuration.source = 'duration_ts'
  assert.equal(time('CONTAINER'), 'UNRESOLVED')
  s.streamDuration = { source: 'duration_ts', numerator: '1001', denominator: '1000', unit: 's' }
  s.timeBase = '1/25'
  assert.equal(time('PRIMARY_VIDEO'), 'UNRESOLVED')
  s.timeBase = '1/30000'
  assert.equal(time('PRIMARY_VIDEO'), 'ALLOW')
  s.streamDuration.numerator = 1001
  assert.equal(time('PRIMARY_VIDEO'), 'UNRESOLVED')
  const opts = { primary: 0, geometry: 'DISPLAY', maxWidth: 320, maxHeight: 240 }
  s.displayWidth = 17
  assert.equal(check(r, opts).state, 'UNRESOLVED')
  assert.equal(check(r, { ...opts, maxHeight: 239 }).state, 'BLOCK')
  assert.equal(check(r, { ...opts, geometry: 'ENCODED' }).state, 'ALLOW')
  s.width = -1
  assert.equal(check(r, { ...opts, geometry: 'ENCODED' }).state, 'UNRESOLVED')
})

test('changing one shared input cannot expose mutable state from the other subscriber or cache', async () => {
  const pool = createInspector()
  const path = file('shared.mp4')
  writeFileSync(path, bytes)
  const first = pool.inspect(path),
    other = pool.inspect(ok)
  await untilActive(pool)
  for (let i = 0; i < 400 && pool.stats().subscribers !== 2; i++) await wait(5)
  assert.equal(pool.stats().subscribers, 2)
  writeFileSync(path, Buffer.alloc(bytes.length))
  const [changed, clean] = await Promise.all([first, other])
  assert.equal(changed.reason, 'INPUT_CHANGED')
  assert.equal(clean.status, 'COMPLETE')
  assert.equal(check(changed, { primary: 0, geometry: 'ENCODED', maxWidth: 1 }).state, 'UNRESOLVED')
  changed.streamInventory[0].width = 7777
  changed.checkedStreams.length = 0
  const cached = await pool.inspect(ok)
  assert.deepEqual(cached, clean)
  assert.equal(pool.stats().runs, 1)
})

test(
  'subscribers keep independent evidence at cancellation, including a prior decode error',
  { skip: process.platform === 'win32' },
  async () => {
    // A deterministic pause between streams, without relying on decoder speed.
    const marker = file('audio-started')
    const ffmpeg = file('controlled-decoder')
    writeFileSync(
      ffmpeg,
      `#!/usr/bin/env node
const fs = require('node:fs')
if (process.argv.includes('-version')) console.log('ffmpeg version test')
else if (process.argv.includes('0:0')) {
  console.error('error while decoding')
  process.exitCode = 1
} else {
  fs.writeFileSync(${JSON.stringify(marker)}, 'started')
  setInterval(()=>{},1000)
}
`,
      { mode: 0o700 }
    )
    const pool = createInspector()
    const a = new AbortController(),
      b = new AbortController()
    for (const c of [a, b]) c.signal.addEventListener('abort', e => e.stopImmediatePropagation())
    const first = pool.inspect(ok, { ffmpeg, timeoutMs: 8000 }, a.signal)
    const last = pool.inspect(ok, { ffmpeg, timeoutMs: 8000 }, b.signal)
    try {
      for (let i = 0; i < 800 && (!existsSync(marker) || pool.stats().subscribers !== 2); i++) await wait(5)
      assert.ok(existsSync(marker))
      assert.equal(pool.stats().subscribers, 2)
      a.abort()
      const partial = await first
      assert.equal(partial.status, 'CANCELLED')
      assert.equal(partial.checkedStreams.length, 1)
      assert.equal(partial.checkedStreams[0].status, 'INVALID')
      assert.equal(pool.stats().subscribers, 1)
      partial.checkedStreams.length = 0
      b.abort()
      const stopped = await last
      assert.equal(stopped.status, 'CANCELLED')
      assert.equal(stopped.checkedStreams[0].status, 'INVALID')
      assert.equal(stopped.checkedStreams[1].status, 'CANCELLED')
      assert.deepEqual(pool.stats(), { runs: 1, active: 0, cached: 0, subscribers: 0 })
    } finally {
      a.abort()
      b.abort()
      await Promise.allSettled([first, last])
    }
  }
)

function still(name, codec, source = 'testsrc2=s=160x120') {
  return readFileSync(
    make(name, '-f', 'lavfi', '-i', source, '-frames:v', '1', '-c:v', codec, '-threads', '1')
  )
}
async function inspectBytes(name, data, pool = createInspector()) {
  const path = file(name)
  writeFileSync(path, data)
  return pool.inspect(path)
}

test('a WebP needs one image and complete padded chunks even when the outer length matches', async () => {
  const data = still('source.webp', 'libwebp')
  assert.equal(data.toString('ascii', 12, 16), 'VP8 ')
  const append = (chunk) => {
    const riff = Buffer.concat([data, chunk])
    riff.writeUInt32LE(riff.length - 8, 4)
    return riff
  }
  const pool = createInspector()
  const odd = Buffer.from([84, 69, 83, 84, 1, 0, 0, 0, 42, 0])
  const badSize = Buffer.from(data)
  badSize.writeUInt32LE(data.readUInt32LE(16) - 8, 16)
  const broken = [
    append(data.subarray(12)),
    append(odd.subarray(0, 4)),
    append(odd.subarray(0, 8)),
    append(odd.subarray(0, 9)),
    append(Buffer.from('ANIM\x06\0\0\0\0\0\0\0\0\0')),
    badSize,
  ]
  for (const [i, b] of broken.entries()) {
    const r = await inspectBytes('bad-chunks-' + i, b, pool)
    assert.notEqual(r.status, 'COMPLETE', String(i))
    assert.equal(r.imageIntegrity, undefined)
    assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
  }
  assert.equal(pool.stats().cached, 0)
  const padded = await inspectBytes('extra-chunk', append(odd))
  assert.equal(check(padded, { role: 'COVER' }).state, 'ALLOW')
})

test('transparent WebP canvas and animation flags agree with a single decoded image', async () => {
  const data = still('transparent.webp', 'libwebp', 'color=c=red@0.5:s=160x120,format=rgba')
  assert.equal(data.toString('ascii', 12, 16), 'VP8X')
  assert.equal(check(await inspectBytes('alpha', data)).state, 'ALLOW')
  for (const [pos, mask] of [
    [20, 2],
    [24, 4],
    [27, 1],
  ]) {
    const changed = Buffer.from(data)
    changed[pos] ^= mask
    const r = await inspectBytes('canvas-' + pos, changed)
    assert.notEqual(r.status, 'COMPLETE')
    assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
  }
})

test('JPEG must end at the first actual EOI, ignoring marker bytes in a length-delimited comment', async () => {
  const data = still('source.jpg', 'mjpeg')
  const comment = Buffer.from([255, 254, 0, 6, 255, 217, 255, 216])
  const tagged = Buffer.concat([data.subarray(0, 2), comment, data.subarray(2)])
  assert.equal(check(await inspectBytes('tagged', tagged), { role: 'COVER' }).state, 'ALLOW')
  for (const extra of [Buffer.from([255, 217]), Buffer.from([0, 1, 2, 255, 217])]) {
    const r = await inspectBytes('extra-eoi', Buffer.concat([data, extra]))
    assert.notEqual(r.status, 'COMPLETE')
    assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
  }
})

test('JPEG snapshot cleanup waits for the parser handle, including close failures and cancellation', async () => {
  const name = 'parser-close.jpg'
  const data = still(name, 'mjpeg')
  const { open, rm } = fs.promises
  for (const outcome of ['fail', 'abort', 'success']) {
    const pool = createInspector()
    const controller = new AbortController()
    const events = []
    try {
      fs.promises.open = async (...args) => {
        const input = await open(...args)
        if (!args[0].endsWith('snapshot')) return input
        // A short first read leaves the EOI marker split across two chunks.
        const read = input.read.bind(input)
        input.read = (buf, offset, length, position) =>
          read(buf, offset, Math.min(length, data.length - 1), position)
        const close = input.close.bind(input)
        input.close = async () => {
          if (outcome === 'abort') controller.abort()
          await close()
          events.push('closed')
          if (outcome === 'fail') throw Error('EIO ' + args[0])
        }
        return input
      }
      fs.promises.rm = (...args) => {
        events.push('cleanup')
        return rm(...args)
      }
      syncBuiltinESMExports()
      const report = await pool.inspect(file(name), {}, controller.signal)
      assert.deepEqual(events, ['closed', 'cleanup'])
      assert.equal(report.checkedStreams[0]?.frames, 1)
      assert.ok(!JSON.stringify(report).includes('media-inspect-'))
      if (outcome === 'success') assert.equal(check(report, coverOptions).state, 'ALLOW')
      else {
        assert.equal(report.status, outcome === 'fail' ? 'INCOMPLETE' : 'CANCELLED')
        assert.equal(report.reason, outcome === 'fail' ? 'INSPECTION_FAILED' : 'ABORTED')
        assert.equal(check(report, coverOptions).state, 'UNRESOLVED')
      }
      assert.equal(pool.stats().cached, outcome === 'success' ? 1 : 0)
    } finally {
      fs.promises.open = open
      fs.promises.rm = rm
      syncBuiltinESMExports()
    }
  }
})

test('a weaker image check cannot stand in for the new one or become a video by changing format', async () => {
  for (const [ext, codec, legacy] of [
    ['jpg', 'mjpeg', 'JPEG_EOI'],
    ['webp', 'libwebp', 'WEBP_RIFF_SIZE'],
  ]) {
    const r = await inspectBytes('strong-' + ext, still('strong.' + ext, codec))
    assert.equal(check(r).state, 'ALLOW')
    assert.equal(check({ ...r, imageIntegrity: legacy }).issues[0]?.code, 'IMAGE_RECHECK_REQUIRED')
    assert.equal(check({ ...r, format: 'mp4' }, { role: 'VIDEO' }).state, 'UNRESOLVED')
  }
})

test('rounded probe angles cannot establish exact display dimensions', async () => {
  for (const angle of ['0.3', '90.1', '-0.3']) {
    const path = make('angle-' + angle + '.mp4', '-display_rotation', angle, '-i', ok, '-an', '-c:v', 'copy')
    const r = await inspect(path)
    assert.equal(r.status, 'COMPLETE')
    const s = r.streamInventory[0]
    assert.deepEqual([s.rotation, s.displayWidth, s.displayHeight], [null, null, null])
    assert.equal(check(r, { primary: 0, geometry: 'DISPLAY', maxWidth: 320 }).state, 'UNRESOLVED')
    assert.equal(check(r, { primary: 0, geometry: 'ENCODED', maxWidth: 320 }).state, 'ALLOW')
  }
})

test('an unreadable final input or a cancelled scan cannot impose stale limits', async () => {
  const path = file('removed.mp4'),
    pool = createInspector()
  writeFileSync(path, bytes)
  const pending = pool.inspect(path)
  await untilActive(pool)
  rmSync(path)
  const lost = await pending
  assert.equal(lost.reason, 'READ_FAILED')
  assert.equal(lost.checkedStreams.length, 2)
  assert.equal(pool.stats().cached, 0)
  const limits = {
    primary: 0,
    geometry: 'ENCODED',
    maxWidth: 1,
    duration: { basis: 'PRIMARY_VIDEO', numerator: '1', denominator: '1' },
  }
  for (const r of [lost, { ...fixture, status: 'CANCELLED', reason: 'ABORTED' }]) {
    const result = check(r, limits)
    assert.equal(result.state, 'UNRESOLVED')
    assert.ok(result.issues.every((i) => i.state === 'UNRESOLVED'))
  }
  writeFileSync(path, bytes)
  assert.equal(check(await pool.inspect(path), limits).state, 'BLOCK')
})

test('a baseline JPEG with an intact EOI still needs enough data to finish its final block', async () => {
  const data = still('entropy.jpg', 'mjpeg', 'testsrc2=s=320x240')
  assert.equal(data.readUInt16BE(data.length - 2), 0xffd9)
  assert.equal(check(await inspectBytes('all-blocks', data)).state, 'ALLOW')
  const lost = Buffer.concat([data.subarray(0, -3), data.subarray(-2)])
  const r = await inspectBytes('short-scan', lost)
  assert.notEqual(r.status, 'COMPLETE')
  assert.notEqual(check(r, { role: 'COVER' }).state, 'ALLOW')
})

test('JPEG Huffman tables must leave the all-ones code unused', async () => {
  // One grayscale block, zero DC and EOB. The extra codes are never read.
  const segment = (id, data) => Buffer.from([255, id, 0, data.length + 2, ...data])
  const table = (bits, count) => {
    const counts = Array(16).fill(0)
    counts[bits - 1] = count
    return [...counts, ...Array.from({ length: count }, (_, i) => i)]
  }
  for (const bits of [1, 2])
    for (const ac of [false, true])
      for (const full of [false, true]) {
        const codes = table(bits, 2 ** bits - (full ? 0 : 1))
        const zero = table(1, 1)
        const bytes = Buffer.concat([
          Buffer.from([255, 216]),
          segment(0xdb, [0, ...Array(64).fill(1)]),
          segment(0xc0, [8, 0, 8, 0, 8, 1, 1, 17, 0]),
          segment(0xc4, [0, ...(ac ? zero : codes), 16, ...(ac ? codes : zero)]),
          segment(0xda, [1, 1, 0, 0, 63, 0]),
          Buffer.from([255 >>> (bits + 1), 255, 217]),
        ])
        const r = await inspectBytes('huffman', bytes)
        assert.equal(check(r, coverOptions).state === 'ALLOW', !full)
        if (full) assert.equal(r.imageIntegrity, undefined)
      }
})
test('JPEG restart markers separate complete intervals in sequence', async () => {
  // Two 8x8 grayscale blocks. Each uses a one-bit DC zero, one-bit end of
  // block and six alignment bits. The restart interval is one block.
  const table = [1, ...Array(16).fill(0)]
  const header = Buffer.from([
    255,
    216, // SOI
    255,
    219,
    0,
    67,
    0,
    ...Array(64).fill(1), // quantization
    255,
    192,
    0,
    11,
    8,
    0,
    8,
    0,
    16,
    1,
    1,
    17,
    0, // SOF0
    255,
    196,
    0,
    38,
    0,
    ...table,
    16,
    ...table, // DC and AC Huffman tables
    255,
    221,
    0,
    4,
    0,
    1, // DRI
    255,
    218,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0, // SOS
  ])
  const run = async (...scan) => {
    const r = await inspectBytes('interval', Buffer.concat([header, Buffer.from([...scan, 255, 217])]))
    return check(r, { role: 'COVER' }).state
  }
  assert.equal(await run(63, 255, 208, 63), 'ALLOW')
  assert.notEqual(await run(63, 255, 209, 63), 'ALLOW')
  assert.notEqual(await run(63, 255, 208), 'ALLOW')
  assert.notEqual(await run(63, 255, 208, 63, 63), 'ALLOW')
})

test('older display measurements need rechecking only for display constraints', async () => {
  const legacy = JSON.parse(JSON.stringify(await inspect(rotated)))
  delete legacy.streamInventory[0].displayTransformVerified
  assert.equal(check(legacy, { primary: 0, maxWidth: 240, geometry: 'DISPLAY' }).state, 'UNRESOLVED')
  assert.equal(check(legacy, { primary: 0, maxWidth: 320, geometry: 'ENCODED' }).state, 'ALLOW')
  assert.equal(check(legacy).state, 'ALLOW')
})

test('ambiguous Matroska rotation tags cannot establish a display axis', async () => {
  const path = make('angle.mkv', '-i', ok, '-an', '-c:v', 'copy')
  const probe = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path])
  )
  const matrix = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', rotated])
  ).streams[0].side_data_list
  await withStage(
    (binary, args) => binary === 'ffprobe' && args.includes('json'),
    () => 'console.log(' + JSON.stringify(JSON.stringify(probe)) + ')',
    async () => {
      for (const [tags, transforms] of [
        [{ ROTATE: '45' }], [{ Rotate: '' }], [{ rotate: '90', ROTATE: '0' }], [{ ROTATE: '0' }, matrix]
      ]) {
        probe.streams[0].tags = tags
        probe.streams[0].side_data_list = transforms
        const report = await inspect(path)
        assert.equal(report.status, 'COMPLETE')
        const row = report.streamInventory[0]
        assert.deepEqual([row.rotation, row.displayWidth, row.displayHeight], [null, null, null])
        assert.equal(check(report, { primary: 0, geometry: 'DISPLAY', maxHeight: 240 }).state, 'UNRESOLVED')
        assert.equal(check(report, { primary: 0, geometry: 'ENCODED', maxHeight: 240 }).state, 'ALLOW')
      }
    }
  )
})

test('video limits need matching frame geometry evidence on the chosen stream', async () => {
  const r = JSON.parse(JSON.stringify(await inspect(extra)))
  const by = (primary, geometry) => check(r, { primary, geometry, maxWidth: 160 })
  r.checkedStreams.reverse()
  assert.equal(by(2, 'ENCODED').state, 'ALLOW')
  assert.equal(by(0, 'DISPLAY').state, 'BLOCK')
  for (const count of [undefined, 0, 49, '50']) {
    r.streamInventory[0].geometryFrames = count
    assert.equal(by(0, 'DISPLAY').state, 'UNRESOLVED')
    assert.equal(by(0, 'ENCODED').issues[0].code, 'FRAME_GEOMETRY_RECHECK_REQUIRED')
    assert.equal(by(2, 'ENCODED').state, 'ALLOW')
    assert.equal(check(r).state, 'ALLOW')
  }
})

test('video size and pixel aspect changes invalidate only affected measurements', async () => {
  for (const [name, size, sar] of [
    ['first', '160x120', 1],
    ['larger', '320x120', 1],
    ['wide', '160x120', 2],
  ]) {
    make(
      name + '.ts',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=' + size + ':r=25:d=1',
      '-vf',
      'setsar=' + sar,
      '-c:v',
      'mpeg2video',
      '-threads',
      '1',
      '-bf',
      '0',
      '-g',
      '5'
    )
  }
  for (const name of ['larger', 'wide']) {
    writeFileSync(file('list.txt'), "file 'first.ts'\nfile '" + name + ".ts'\n")
    const path = make(name + '-joined.ts', '-f', 'concat', '-i', file('list.txt'), '-c', 'copy')
    const r = await inspect(path)
    const s = r.streamInventory[0]
    assert.equal(r.status, 'COMPLETE')
    assert.ok(r.checkedStreams[0].frames > 25)
    const by = (geometry, limits) => check(r, { role: 'VIDEO', primary: 0, geometry, ...limits }).state
    assert.equal(by('DISPLAY', { maxWidth: 160 }), 'UNRESOLVED')
    assert.equal(by('ENCODED', { maxHeight: 119 }), 'BLOCK')
    assert.equal(by('ENCODED', { maxHeight: 120 }), 'ALLOW')
    assert.equal(s.displayWidth, null)
    if (name === 'larger') {
      assert.equal(s.width, null)
      assert.equal(by('ENCODED', { maxWidth: 160 }), 'UNRESOLVED')
    } else {
      assert.equal(s.pixelAspect, null)
      assert.equal(by('ENCODED', { maxWidth: 160 }), 'ALLOW')
    }
  }
})

// Substitute only the requested tool stage, leaving the other processes,
// pipes, cancellation and cache paths intact.
async function withStage(match, script, exercise) {
  const real = childProcess.spawn
  try {
    childProcess.spawn = (binary, args, opts) =>
      match(binary, args) ? real(process.execPath, ['-e', script()], opts) : real(binary, args, opts)
    syncBuiltinESMExports()
    await exercise()
  } finally {
    childProcess.spawn = real
    syncBuiltinESMExports()
  }
}

test('stopping event propagation cannot delay cancellation of a version probe', async () => {
  const marker = file('version-started')
  const c = new AbortController()
  c.signal.addEventListener('abort', e => e.stopImmediatePropagation())
  await withStage(
    (binary, args) => binary === 'ffprobe' && args.includes('-version'),
    () => "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",''); setInterval(()=>{},1000)",
    async () => {
      const pending = inspect(ok, { mode: 'PROBE', timeoutMs: 8000 }, c.signal)
      try {
        for (let i = 0; i < 800 && !existsSync(marker); i++) await wait(5)
        assert.ok(existsSync(marker))
        c.abort()
        const report = await Promise.race([pending, wait(2000, null, { ref: false })])
        assert.equal(report?.status, 'CANCELLED')
      } finally {
        c.abort()
        await pending
      }
    }
  )
})

test('a stalled version probe reports timeout without starting an inspection', async () => {
  const pool = createInspector()
  await withStage(
    (binary, args) => binary === 'ffprobe' && args.includes('-version'),
    () => 'setInterval(() => {}, 1000)',
    async () => {
      const report = await pool.inspect(ok, { mode: 'PROBE', timeoutMs: 300 })
      assert.equal(report.status, 'INCOMPLETE')
      assert.equal(report.reason, 'TIMEOUT')
      assert.deepEqual(pool.stats(), { runs: 0, active: 0, cached: 0, subscribers: 0 })
    }
  )
})

test('a synchronous spawn failure preserves the other tool version and permits a retry', async () => {
  const pool = createInspector()
  await withStage(
    (binary, args) => binary === 'ffprobe' && args.includes('-version'),
    () => { throw Object.assign(Error('invalid path ' + ok), { code: 'ENAMETOOLONG' }) },
    async () => {
      const report = await pool.inspect(ok)
      assert.equal(report.status, 'INCOMPLETE')
      assert.equal(report.reason, 'TOOL_UNAVAILABLE')
      assert.equal(report.tools.ffprobe, null)
      assert.equal(report.tools.ffmpeg, fixture.tools.ffmpeg)
      assert.ok(!JSON.stringify(report).includes(ok))
      assert.deepEqual(pool.stats(), { runs: 0, active: 0, cached: 0, subscribers: 0 })
    }
  )
  assert.deepEqual(await pool.inspect(ok), fixture)
})

test('a failed spawn without pipes waits for close and leaves no abort listener or exit code', async () => {
  const real = childProcess.spawn
  const pool = createInspector()
  const { signal } = new AbortController()
  const observer = () => {}
  signal.addEventListener('abort', observer)
  let closed = 0
  try {
    for (const version of [true, false]) {
      childProcess.spawn = (binary, args, options) => {
        if (binary !== 'ffmpeg' || args.includes('-version') !== version) return real(binary, args, options)
        // With EMFILE Node can return a ChildProcess without a PID or stdio.
        const child = new EventEmitter()
        process.nextTick(() => {
          child.emit('error', Object.assign(Error('too many open files'), { code: 'EMFILE' }))
          setImmediate(() => {
            closed++
            child.emit('close', -24)
          })
        })
        return child
      }
      syncBuiltinESMExports()
      const report = await pool.inspect(ok, {}, signal)
      assert.equal(report.reason, 'TOOL_UNAVAILABLE')
      assert.equal(report.status, 'INCOMPLETE')
      assert.equal(closed, version ? 1 : 3)
      assert.deepEqual(getEventListeners(signal, 'abort'), [observer])
      assert.equal(report.checkedStreams.length, version ? 0 : 2)
      for (const row of report.checkedStreams) {
        assert.equal(row.reason, 'TOOL_UNAVAILABLE')
        assert.equal(row.exitCode, null)
      }
      assert.equal(pool.stats().cached, 0)
    }
  } finally {
    childProcess.spawn = real
    syncBuiltinESMExports()
  }
  assert.deepEqual(await pool.inspect(ok), fixture)
})

test('required tool version checks retain failure reasons and the other tool identity', async () => {
  const pool = createInspector()
  const original = await pool.inspect(ok)
  for (const [tool, other] of [['ffprobe', 'ffmpeg'], ['ffmpeg', 'ffprobe']]) {
    let script
    await withStage(
      (binary, args) => binary === tool && args.includes('-version'),
      () => script,
      async () => {
        for (const [output, reason] of [
          ["console.log('" + tool + " version example'); process.exitCode = 1", 'TOOL_ERROR'],
          ["console.log('unreadable version')", 'TOOL_ERROR'],
          ["process.stdout.write('x'.repeat(2 ** 21 + 1))", 'OUTPUT_LIMIT'],
        ]) {
          script = output
          const report = await pool.inspect(ok)
          assert.equal(report.status, 'INCOMPLETE')
          assert.equal(report.reason, reason)
          assert.equal(report.tools[tool], null)
          assert.equal(report.tools[other], original.tools[other])
          assert.notEqual(report.toolchainDigest, original.toolchainDigest)
        }
      }
    )
  }
  assert.deepEqual(await pool.inspect(ok), original)
  assert.deepEqual(pool.stats(), { runs: 1, active: 0, cached: 1, subscribers: 0 })
})

test('inconsistent cover decoder output cannot certify a single image', async () => {
  const name = 'decoder-output.jpg'
  still(name, 'mjpeg')
  const pool = createInspector()
  const packet = '0, 0, 0, 1, 28800, 0x00000000'
  let output
  await withStage(
    (binary, args) => binary === 'ffmpeg' && args.includes('framecrc'),
    () => "require('node:fs').writeSync(3,'progress=end\\n'); console.log(" + JSON.stringify(output) + ')',
    async () => {
      for (output of [
        '#tb 0: 1/25\n#dimensions 0: 1x1\n' + packet,
        '#tb 0: 1/25\n#dimensions 0: 160x120\n1, 0, 0, 1, 28800, 0x00000000',
        '#tb 0: 1/25\n#dimensions 0: 160x120\n0, 0, 0, 1, 28800',
        '#tb 0: 1/25\n#tb 0: 1/50\n#dimensions 0: 160x120\n' + packet,
      ]) {
        const r = await pool.inspect(file(name))
        assert.equal(r.status, 'INCOMPLETE')
        assert.equal(r.imageIntegrity, undefined)
        assert.equal(check(r, { role: 'COVER' }).state, 'UNRESOLVED')
        assert.equal(pool.stats().cached, 0)
      }
    }
  )
  assert.equal(check(await pool.inspect(file(name)), { role: 'COVER' }).state, 'ALLOW')
})

test('frame verification requires the right stream and full count, cancels and retries cleanly', async () => {
  const pool = createInspector()
  const marker = file('reading-frames')
  const frame = 'frame|stream_index=0|width=320|height=240|sample_aspect_ratio=1:1'
  let script
  await withStage(
    (binary, args) => binary === 'ffprobe' && args.includes('-select_streams'),
    () => script,
    async () => {
      for (const output of [Array(49).fill(frame), Array(50).fill(frame.replace('index=0', 'index=2'))]) {
        script = 'console.log(' + JSON.stringify(output.join('\n')) + ')'
        const r = await pool.inspect(ok)
        assert.equal(r.reason, 'FRAME_GEOMETRY_UNVERIFIED')
        assert.equal(r.streamInventory[0].geometryFrames, undefined)
        assert.equal(check(r).state, 'UNRESOLVED')
        assert.equal(pool.stats().cached, 0)
      }
      script = "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",''); setInterval(()=>{},1000)"
      const signal = new AbortController()
      const pending = pool.inspect(ok, { timeoutMs: 8000 }, signal.signal)
      for (let i = 0; i < 800 && !existsSync(marker); i++) await wait(5)
      signal.abort()
      const r = await pending
      assert.ok(existsSync(marker))
      assert.equal(r.status, 'CANCELLED')
      assert.equal(r.checkedStreams[0].frames, 50)
      assert.equal(r.streamInventory[0].geometryFrames, undefined)
      assert.deepEqual(pool.stats(), { runs: 3, active: 0, cached: 0, subscribers: 0 })
    }
  )
  assert.equal(
    check(await pool.inspect(ok), { primary: 0, geometry: 'DISPLAY', maxWidth: 320 }).state,
    'ALLOW'
  )
})

const coverOptions = { role: 'COVER', primary: 0 }
function pngChunk(name, body) {
  const chunk = Buffer.alloc(12 + body.length)
  chunk.writeUInt32BE(body.length)
  chunk.write(name, 4)
  body.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}
const png = (...chunks) =>
  Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', Buffer.from('00000008000000080802000000', 'hex')),
    ...chunks,
    pngChunk('IEND', Buffer.alloc(0)),
  ])

test('PNG chunk CRC and IEND cannot substitute for one complete zlib stream', async () => {
  const bytes = deflateSync(Buffer.alloc(8 * (1 + 8 * 3)))
  const data = (b) => pngChunk('IDAT', b)
  const half = data(bytes.subarray(0, 4)),
    rest = data(bytes.subarray(4))
  const meta = pngChunk('tEXt', Buffer.from('a\0IDAT acTL'))
  const ok = await inspectBytes('multi-idat', png(meta, half, rest))
  assert.equal(check(ok, coverOptions).state, 'ALLOW')
  const damaged = [
    png(data(bytes.subarray(0, -1))),
    png(data(bytes), data(bytes)),
    png(half, meta, rest),
    png(data(bytes), pngChunk('acTL', Buffer.from('0000000200000000', 'hex'))),
    png(pngChunk('fcTL', Buffer.alloc(26)), data(bytes)),
    png(data(bytes), pngChunk('fdAT', Buffer.alloc(16))),
    png(data(bytes), pngChunk('XYZW', Buffer.alloc(1))),
  ]
  const pool = createInspector()
  for (const [i, b] of damaged.entries()) {
    const r = await inspectBytes('png-check-' + i, b, pool)
    assert.notEqual(r.status, 'COMPLETE', String(i))
    assert.notEqual(check(r, coverOptions).state, 'ALLOW')
  }
  assert.equal(pool.stats().cached, 0)
})

test('WebP alpha is present exactly once before a lossy image when declared', async () => {
  const buf = still('transparent-struct.webp', 'libwebp', 'color=c=red@0.5:s=160x120,format=rgba')
  const idx = buf.indexOf('ALPH')
  assert.ok(idx > 0)
  const length = buf.readUInt32LE(idx + 4)
  const end = idx + 8 + length + (length % 2)
  const [head, alpha, picture] = [buf.subarray(0, idx), buf.subarray(idx, end), buf.subarray(end)]
  const noFlag = Buffer.from(head)
  noFlag[20] &= ~16
  for (const parts of [
    [head, picture],
    [head, picture, alpha],
    [head, alpha, alpha, picture],
    [noFlag, alpha, picture],
  ]) {
    const b = Buffer.concat(parts)
    b.writeUInt32LE(b.length - 8, 4)
    const r = await inspectBytes('invalid-alpha', b)
    assert.notEqual(r.status, 'COMPLETE')
    assert.notEqual(check(r, coverOptions).state, 'ALLOW')
  }
})

// Two tables with one zero-valued symbol each, sixteen 8x8 gray blocks.
// The DC and AC bands can be sent separately and refined one bit at a time.
const progressive = (...scans) => {
  const table = [1, ...Array(16).fill(0)]
  return Buffer.from([
    255,
    216,
    255,
    219,
    0,
    67,
    0,
    ...Array(64).fill(1),
    255,
    194,
    0,
    11,
    8,
    0,
    8,
    0,
    128,
    1,
    1,
    17,
    0,
    255,
    196,
    0,
    38,
    0,
    ...table,
    16,
    ...table,
    ...scans.flatMap(([start, end, bits]) => [255, 218, 0, 8, 1, 1, 0, start, end, bits, 0, 0]),
    255,
    217,
  ])
}
test('progressive JPEG requires complete ordered scans for all components', async () => {
  const dc = [0, 0, 0],
    ac = [1, 63, 0]
  for (const valid of [
    [dc, ac],
    [[0, 0, 1], ac, [0, 0, 16]],
    [dc, [1, 5, 0], [6, 63, 0]],
  ]) {
    const r = await inspectBytes('complete-progressive', progressive(...valid))
    assert.equal(check(r, coverOptions).state, 'ALLOW')
  }
  for (const invalid of [[dc], [ac], [ac, dc], [dc, ac, ac], [[0, 0, 1], ac, [0, 0, 33]], [dc, [1, 62, 0]]]) {
    const r = await inspectBytes('short-progressive', progressive(...invalid))
    assert.notEqual(r.status, 'COMPLETE', JSON.stringify(invalid))
    assert.notEqual(check(r, coverOptions).state, 'ALLOW')
  }
})

test('EXIF orientation affects display once without changing encoded cover limits', async () => {
  const data = still('landscape.jpg', 'mjpeg')
  for (const orientation of [6, 8, 1, 3, 2, 5]) {
    const app = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex')
    app[28] = orientation
    const r = await inspectBytes(
      'exif-' + orientation,
      Buffer.concat([data.subarray(0, 2), app, data.subarray(2)])
    )
    assert.equal(check(r, { ...coverOptions, geometry: 'ENCODED', maxHeight: 120 }).state, 'ALLOW')
    const rotated = orientation === 6 || orientation === 8,
      unsupported = orientation === 2 || orientation === 5
    const v = r.streamInventory[0]
    assert.deepEqual([v.width, v.height], [160, 120])
    assert.deepEqual(
      [v.displayWidth, v.displayHeight],
      unsupported ? [null, null] : rotated ? [120, 160] : [160, 120]
    )
    const display = check(r, { ...coverOptions, geometry: 'DISPLAY', maxHeight: 120 })
    assert.equal(display.state, unsupported ? 'UNRESOLVED' : rotated ? 'BLOCK' : 'ALLOW')
  }
})
test('all three legacy image formats need the current full integrity checks', async () => {
  for (const [ext, codec] of [
    ['png', 'png'],
    ['jpg', 'mjpeg'],
    ['webp', 'libwebp'],
  ]) {
    const r = await inspectBytes('versioned-' + ext, still('versioned.' + ext, codec))
    assert.equal(check(r, coverOptions).state, 'ALLOW')
    for (const version of [undefined, 0, '4', -1]) {
      const saved = JSON.parse(JSON.stringify({ ...r, imageCheckVersion: version }))
      const d = check(saved, coverOptions)
      assert.equal(d.state, 'UNRESOLVED')
      assert.ok(d.issues.some((i) => i.code === 'IMAGE_RECHECK_REQUIRED'))
    }
  }
})

test('delivery constraints cannot block on obsolete, partial, or contradictory evidence', async () => {
  const image = await inspectBytes('stale-coordinate', still('stale.jpg', 'mjpeg'))
  const limit = { geometry: 'DISPLAY', primary: 0, maxWidth: 1, requireAudio: true }
  assert.equal(check(image, limit).state, 'BLOCK')
  const legacy = structuredClone(image)
  delete legacy.imageCheckVersion
  for (const r of [
    legacy,
    { ...image, imageIntegrity: 'WEBP_CHUNKS' },
    { ...image, status: 'INCOMPLETE', reason: 'IMAGE_BOUNDARY' },
    { ...fixture, checkedStreams: fixture.checkedStreams.slice(0, 1) },
    { ...fixture, mode: 'SAMPLE' },
    { ...fixture, toolchainDigest: '' },
  ]) {
    const d = check(r, limit)
    assert.equal(d.state, 'UNRESOLVED', r.reason)
    assert.ok(d.issues.every((i) => i.state === 'UNRESOLVED'))
  }
})

// 16x16 grayscale gradient at quality 91. Six progressive scans, including
// a refinement scan with an end-of-band run. No external fixture dependency.
test('a final refinement scan still needs all its bits before the JPEG EOI', async () => {
  const original = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAgMDAwMDBAcFBAQEBAkGBwUHCgkLCwoJCgoM' +
      'DREODAwQDAoKDhQPEBESExMTCw4UFhQSFhESExL/wgALCAAQABABAREA/8QAFgABAQEAAAAAAAAAAAAA' +
      'AAAAAAcI/9oACAEBAAAAAa0yS//EABUQAQEAAAAAAAAAAAAAAAAAAAAW/9oACAEBAAEFAqZTKZTP/8QA' +
      'FRABAQAAAAAAAAAAAAAAAAAAADL/2gAIAQEABj8CpSlP/8QAFhAAAwAAAAAAAAAAAAAAAAAAABHw/9oA' +
      'CAEBAAE/IbZbLZbP/9oACAEBAAAAED//xAAUEAEAAAAAAAAAAAAAAAAAAAAg/9oACAEBAAE/EBtt/9k=',
    'base64'
  )
  const short = Buffer.concat([original.subarray(0, -3), original.subarray(-2)])
  assert.equal(check(await inspectBytes('gradient', original), coverOptions).state, 'ALLOW')
  const r = await inspectBytes('lost-refinement-byte', short)
  assert.notEqual(r.status, 'COMPLETE')
  assert.notEqual(check(r, coverOptions).state, 'ALLOW')
})

test('same-length replacement during a read invalidates the snapshot and cache hits', async () => {
  const path = file('changing.jpg'),
    replacement = file('replacement.jpg')
  const original = still('unchanged.jpg', 'mjpeg')
  const changed = Buffer.alloc(original.length, 0)
  const real = fs.createReadStream
  // Change the path only once the reader already has all its old bytes.
  for (const warm of [false, true])
    for (const pass of [1, 2])
      for (const rename of [true, false]) {
        const pool = createInspector()
        writeFileSync(path, original)
        writeFileSync(replacement, changed)
        if (warm) await pool.inspect(path)
        let reads = 0,
          edited = false
        fs.createReadStream = (p, ...args) => {
          const stream = real(p, ...args)
          if (p === path && ++reads === pass)
            stream.once('end', () => {
              if (rename) fs.renameSync(replacement, path)
              else {
                writeFileSync(path, changed)
                fs.utimesSync(path, 1, 1)
              }
              edited = true
            })
          return stream
        }
        syncBuiltinESMExports()
        try {
          const r = await pool.inspect(path)
          assert.ok(edited)
          assert.equal(r.reason, 'INPUT_CHANGED')
          assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
          assert.equal(pool.stats().cached, warm ? 1 : 0)
        } finally {
          fs.createReadStream = real
          syncBuiltinESMExports()
        }
      }
})

function rasterPNG({ w = 8, h = 1, depth = 8, type = 3, interlace = 0, chunks = [], data }) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(w)
  header.writeUInt32BE(h, 4)
  header[8] = depth
  header[9] = type
  header[12] = interlace
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    ...chunks,
    pngChunk('IDAT', deflateSync(Buffer.from(data))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}
test('PNG valid checksums cannot hide invalid filter bytes, depths or palette structure', async () => {
  const palette = pngChunk('PLTE', Buffer.alloc(6)),
    trns = pngChunk('tRNS', Buffer.from([0, 255]))
  const data = Buffer.alloc(9)
  const bad = [
    { type: 2, depth: 2, data: Buffer.alloc(7) },
    { type: 2, data: Buffer.alloc(25, 5) },
    { type: 0, chunks: [palette], data },
    { depth: 1, chunks: [pngChunk('PLTE', Buffer.alloc(9))], data: [0, 1] },
    { chunks: [palette, trns, trns], data },
    { chunks: [palette, pngChunk('tRNS', Buffer.alloc(3))], data },
  ]
  for (const [i, config] of bad.entries()) {
    const r = await inspectBytes('raster-' + i, rasterPNG(config))
    assert.notEqual(check(r, coverOptions).state, 'ALLOW', String(i))
  }
})
test('PNG transparency keys must fit every grayscale or RGB sample, including sub-byte depths', async () => {
  for (const [type, depth] of [
    [0, 1],
    [0, 4],
    [0, 8],
    [2, 8],
    [2, 16],
  ]) {
    const channels = type === 0 ? 1 : 3
    const key = Buffer.alloc(2 * channels)
    const data = Buffer.alloc(1 + channels * depth)
    for (const value of [2 ** depth - 1, 2 ** depth]) {
      if (value > 65535) continue
      key.writeUInt16BE(value, key.length - 2)
      const input = rasterPNG({ type, depth, chunks: [pngChunk('tRNS', key)], data })
      const pool = createInspector()
      const r = await inspectBytes('key', input, pool)
      if (value < 2 ** depth) {
        assert.equal(check(r, coverOptions).state, 'ALLOW')
        assert.equal(check({ ...r, imageCheckVersion: 5 }, coverOptions).state, 'UNRESOLVED')
      } else {
        assert.equal(r.reason, 'IMAGE_BOUNDARY')
        assert.equal(r.imageIntegrity, undefined)
        assert.equal(pool.stats().cached, 0)
        assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
      }
    }
  }
})
test('indexed PNG checks reconstructed pixels, not filters or packed padding bits', async () => {
  const chunks = [pngChunk('PLTE', Buffer.alloc(6))]
  const config = { w: 3, h: 2, chunks }
  // Sub reconstructs 1,0,1. Up and Paeth can carry values from the row above.
  for (const data of [
    [1, 1, 255, 1, 2, 0, 0, 0],
    [0, 1, 0, 1, 4, 0, 0, 0],
  ]) {
    const r = await inspectBytes('filtered', rasterPNG({ ...config, data }))
    assert.equal(check(r, coverOptions).state, 'ALLOW')
  }
  const packed = { w: 3, depth: 2, chunks }
  assert.equal(
    check(await inspectBytes('padding', rasterPNG({ ...packed, data: [0, 0b00010011] }))).state,
    'ALLOW'
  )
  for (const input of [
    { ...config, data: [0, 1, 0, 1, 2, 1, 0, 0] }, // Up yields an out-of-range index 2.
    { ...config, data: [1, 1, 1, 0, 0, 0, 0, 0] },
    { ...packed, data: [0, 0b00011000] },
  ])
    assert.notEqual(check(await inspectBytes('index', rasterPNG(input))).state, 'ALLOW')
})

test('a standalone JPEG needs the quantization tables referenced by its scans', async () => {
  const original = still('with-dqt.jpg', 'mjpeg')
  const i = original.indexOf(Buffer.from([255, 219]))
  assert.ok(i > 0)
  const end = i + 2 + original.readUInt16BE(i + 2)
  const wrong = Buffer.from(original)
  wrong[i + 4] = 3
  const zero = Buffer.from(original)
  zero[i + 5] = 0
  for (const b of [Buffer.concat([original.subarray(0, i), original.subarray(end)]), wrong, zero]) {
    const r = await inspectBytes('tables', b)
    assert.notEqual(r.status, 'COMPLETE')
    assert.notEqual(check(r, coverOptions).state, 'ALLOW')
  }
})
test('a recounted WebP RIFF cannot hide a short lossy VP8 partition', async () => {
  const original = still('full-vp8.webp', 'libwebp', 'testsrc2=s=320x240')
  assert.equal(original.toString('ascii', 12, 16), 'VP8 ')
  const pool = createInspector()
  for (const length of [8, 16, 32]) {
    const cut = Buffer.from(original.subarray(0, -length))
    cut.writeUInt32LE(cut.length - 8, 4)
    cut.writeUInt32LE(original.readUInt32LE(16) - length, 16)
    const r = await inspectBytes('vp8-short', cut, pool)
    assert.notEqual(check(r, coverOptions).state, 'ALLOW')
    assert.equal(r.imageCheckVersion, undefined)
  }
  assert.equal(pool.stats().cached, 0)
  const current = await inspectBytes('vp8-good', original, pool)
  assert.equal(check(current, coverOptions).state, 'ALLOW')
  assert.equal(check({ ...current, imageCheckVersion: 4 }, coverOptions).state, 'UNRESOLVED')
})
test('WebP declared metadata must be present and outside the VP8 payload', async () => {
  const original = still('metadata-vp8.webp', 'libwebp', 'color=c=red@0.5:s=160x120,format=rgba')
  const tagged = Buffer.from(original)
  tagged[20] |= 8
  const good = Buffer.concat([
    tagged,
    Buffer.from('455849461a00000049492a0008000000010012010300010000000600000000000000', 'hex'),
  ])
  good.writeUInt32LE(good.length - 8, 4)
  const report = await inspectBytes('vp8-tagged', good)
  assert.equal(check(report, coverOptions).state, 'ALLOW')
  assert.equal(report.streamInventory[0].rotation, 270)
  for (const mask of [4, 8, 32]) {
    const b = Buffer.from(original)
    b[20] |= mask
    assert.notEqual(check(await inspectBytes('missing-tag', b), coverOptions).state, 'ALLOW')
  }
})

test('a one-frame MP4 attachment is neither short playback nor an independent cover', async () => {
  for (const [ext, codec] of [
    ['jpg', 'mjpeg'],
    ['png', 'png'],
  ]) {
    const art = 'embedded.' + ext
    still(art, codec)
    const src = make(
      'with-' + ext + '.mp4',
      '-i',
      ok,
      '-i',
      file(art),
      '-map',
      '0',
      '-map',
      '1',
      '-c',
      'copy',
      '-disposition:v:1',
      'attached_pic'
    )
    const r = await inspect(src)
    const image = r.streamInventory.find((s) => s.attached)
    assert.ok(image)
    assert.equal(r.status, 'COMPLETE')
    const row = r.checkedStreams.find((c) => c.index === image.index)
    assert.equal(row.frames, 1)
    assert.equal(row.reason, 'EOF')
    assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
    const decision = check(r, { role: 'VIDEO', primary: 0 })
    assert.equal(decision.state, 'UNRESOLVED')
    assert.deepEqual(decision.uncovered, [])
    assert.ok(decision.issues.some((x) => x.code === 'ATTACHED_PICTURE'))
  }
})

test('outer container length must cover the tail even after every frame decoded', async () => {
  for (const ext of ['mp4', 'mov', 'avi']) {
    const src = make('tail.' + ext, '-i', ok, '-an', '-c:v', 'copy')
    const r = await inspect(src)
    assert.equal(check(r).state, 'ALLOW')
    const short = readFileSync(src).subarray(0, -8)
    const cut = await inspectBytes('cut-' + ext, short)
    assert.notEqual(cut.status, 'COMPLETE', ext)
    assert.notEqual(check(cut).state, 'ALLOW')
    const saved = structuredClone(r)
    delete saved.containerIntegrity
    const d = check(saved, { primary: 0, maxWidth: 1, geometry: 'ENCODED' })
    assert.equal(d.state, 'UNRESOLVED')
    assert.ok(d.issues.some((i) => i.code === 'CONTAINER_RECHECK_REQUIRED'))
  }
})
test('ISO terminal and extended boxes follow their declared bounds', async () => {
  for (const [hex, valid] of [
    ['000000006672656500000000', true],
    ['00000001667265650000000000000010', true],
    ['00000001667265650000000000000011', false],
    ['0000000166726565', false],
    ['0000000166726565ffffffffffffffff', false],
    ['0000000766726565', false],
  ]) {
    const report = await inspectBytes('box', Buffer.concat([bytes, Buffer.from(hex, 'hex')]))
    assert.equal(check(report).state === 'ALLOW', valid, hex)
  }
})

test('AVI timing slots are independent from decoded video frames and audio packets', async () => {
  const path = make('with-slots.avi', '-i', ok, '-c', 'copy')
  const r = await inspect(path)
  const v = r.streamInventory[0]
  assert.equal(check(r, { role: 'VIDEO', primary: 0, requireAudio: true }).state, 'ALLOW')
  assert.equal(v.declaredFrames, '50')
  assert.equal(r.checkedStreams[0].frames, 50)
  assert.equal(r.streamInventory[1].aviTimingSlots, undefined)
  const declared = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', path],
    { encoding: 'utf8' }
  ).trim()
  assert.equal(v.aviTimingSlots ?? v.declaredFrames, declared)
  const saved = structuredClone(r)
  saved.streamInventory[0].aviTimingSlots = '50'
  assert.equal(check(saved).state, 'UNRESOLVED')
  if (v.aviTimingSlots) {
    const b = readFileSync(path)
    const idx = b.lastIndexOf('idx1')
    assert.ok(idx > 0)
    // A discontinuous index cannot justify lowering the required count.
    b.writeUInt32LE(100, idx + 8 + 8)
    const invalid = await inspectBytes('uncertain-index', b)
    assert.notEqual(check(invalid).state, 'ALLOW')
  }
})

test(
  'VP8 verification is required, cancellable, and never cached on failure',
  { skip: process.platform === 'win32' },
  async () => {
    const fileName = 'vp8-review.webp'
    still(fileName, 'libwebp')
    const ffmpeg = file('check-vp8')
    const marker = file('checking-vp8')
    const hold = file('hold-vp8')
    writeFileSync(
      ffmpeg,
      `#!/usr/bin/env node
const fs = require('node:fs')
const args=process.argv.slice(2)
if(args.includes('libvpx')){
  fs.writeFileSync(${JSON.stringify(marker)},'checking')
  if(fs.existsSync(${JSON.stringify(hold)}))setInterval(()=>{},1000)
  else { console.error('Unknown decoder libvpx'); process.exitCode=1 }
} else {
  process.exitCode=require('node:child_process').spawnSync('ffmpeg',args,{stdio:['ignore',1,2,3]}).status??1
}
`,
      { mode: 0o700 }
    )
    const pool = createInspector()
    const unavailable = await pool.inspect(file(fileName), { ffmpeg })
    assert.equal(unavailable.status, 'INCOMPLETE')
    assert.equal(unavailable.reason, 'WEBP_VP8_UNVERIFIED')
    assert.equal(unavailable.imageIntegrity, undefined)
    assert.equal(pool.stats().cached, 0)
    rmSync(marker)
    writeFileSync(hold, '')
    const controller = new AbortController()
    const pending = pool.inspect(file(fileName), { ffmpeg, timeoutMs: 8000 }, controller.signal)
    for (let i = 0; i < 800 && !existsSync(marker); i++) await wait(5)
    controller.abort()
    const r = await pending
    assert.ok(existsSync(marker))
    assert.equal(r.status, 'CANCELLED')
    assert.equal(r.checkedStreams[0].frames, 1)
    assert.equal(r.imageIntegrity, undefined)
    assert.deepEqual(pool.stats(), { runs: 2, active: 0, subscribers: 0, cached: 0 })
    assert.equal(check(await pool.inspect(file(fileName)), coverOptions).state, 'ALLOW')
  }
)

// Generated 13x44 lossless and 120x160 lossy gradients. In each case
// deleting one byte of compressed data leaves an even-sized chunk.
const lossless = Buffer.from(
  'UklGRlAAAABXRUJQVlA4TEMAAAAvDMAKALmM6H/souDR/4Datm0YO8n/Z/cyK0jbgEXdnf9Q27YNY28l9QwQcGnXBb0R2WZZmd2ZMp2ZnzzwYZsrPwEAAA==',
  'base64'
)
const alphaPlane = Buffer.from(
  'UklGRtYAAABXRUJQVlA4WAoAAAAQAAAAdwAAnwAAQUxQSDsAAAABuYzof0BB2zZM+YNeEey/iAlQ27YN45SJs49g0DpCbSjO774iddUb7z9ZQKSueuP9JwuI1FVvXM8EAABWUDggdAAAAPAHAJ0BKngAoAA+kUihTKWkIyIgaACwEglpbuF1UQJcB+AAADuh1VJsmIdVSbJiHVUmyYh1VJsmIdVSbJiHVUmyYh1VJsmFgAD+/pZv//6yv5lfzK/3yP//G7cYb769LC5X1b/30qiGep936w1ozNCAAAAA',
  'base64'
)

test('WebP cannot complete an even-sized lossless stream or alpha plane with missing bits', async () => {
  const pool = createInspector()
  for (const [data, kind] of [
    [lossless, 'VP8L'],
    [alphaPlane, 'ALPH'],
  ]) {
    const p = data.indexOf(kind)
    const length = data.readUInt32LE(p + 4)
    const end = p + 8 + length
    const cut = Buffer.concat([data.subarray(0, end - 1), data.subarray(end + 1)])
    cut.writeUInt32LE(cut.length - 8, 4)
    cut.writeUInt32LE(length - 1, p + 4)
    const r = await inspectBytes('short-plane', cut, pool)
    assert.notEqual(check(r, coverOptions).state, 'ALLOW', kind)
    assert.equal(r.imageIntegrity, undefined)
    assert.equal(pool.stats().cached, 0)
  }
  for (const data of [lossless, alphaPlane]) {
    const r = await inspectBytes('full-plane', data, pool)
    assert.equal(check(r, coverOptions).state, 'ALLOW', r.reason)
    assert.ok(r.tools.magick)
    assert.equal(r.webpLosslessPayload, data === lossless ? 'VP8L' : 'ALPH')
    const saved = JSON.parse(JSON.stringify(r))
    delete saved.tools.magick
    assert.equal(check(saved, coverOptions).state, 'UNRESOLVED')
    delete r.webpLosslessPayload
    assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
    assert.deepEqual(readFileSync(file('full-plane')), data)
  }
})
test('WebP requires a valid first chunk and valid alpha preprocessing', async () => {
  const extra = Buffer.from('4a554e4b020000000102', 'hex')
  const pool = createInspector()
  for (const data of [lossless, still('first-chunk.webp', 'libwebp')]) {
    const b = Buffer.concat([data.subarray(0, 12), extra, data.subarray(12)])
    b.writeUInt32LE(b.length - 8, 4)
    assert.notEqual(check(await inspectBytes('leading', b, pool), coverOptions).state, 'ALLOW')
  }
  for (const flags of [32, 48, 64, 128]) {
    const b = Buffer.from(alphaPlane)
    b[b.indexOf('ALPH') + 8] |= flags
    assert.notEqual(check(await inspectBytes('reserved', b, pool), coverOptions).state, 'ALLOW')
  }
  assert.equal(pool.stats().cached, 0)
  const valid = Buffer.from(alphaPlane)
  valid[valid.indexOf('ALPH') + 8] |= 16
  assert.equal(check(await inspectBytes('preprocessed', valid), coverOptions).state, 'ALLOW')
})
test('only changed image policies require a new FULL inspection', async () => {
  for (const [bytes, changed] of [
    [still('versioned6.png', 'png'), false],
    [still('versioned6.jpg', 'mjpeg'), true],
    [lossless, true],
  ]) {
    const r = await inspectBytes('saved', bytes)
    assert.equal(check(r, coverOptions).state, 'ALLOW')
    const old = { ...r, imageCheckVersion: 6 }
    const d = check(old, { ...coverOptions, geometry: 'ENCODED', maxWidth: 1 })
    assert.equal(d.state, changed ? 'UNRESOLVED' : 'BLOCK')
    if (changed) assert.equal(d.issues[0].code, 'IMAGE_RECHECK_REQUIRED')
  }
})
test('a missing WebP decoder cannot reuse success and unrelated inputs still work', async () => {
  const pool = createInspector()
  const path = file('checked-lossless.webp')
  writeFileSync(path, lossless)
  const good = await pool.inspect(path)
  assert.equal(check(good, coverOptions).state, 'ALLOW')
  const magick = file('missing-image-tool')
  for (let i = 0; i < 2; i++) {
    const r = await pool.inspect(path, { magick })
    assert.equal(r.reason, 'WEBP_DECODER_UNAVAILABLE')
    assert.equal(r.status, 'INCOMPLETE')
    assert.equal(r.imageIntegrity, undefined)
    assert.notEqual(r.toolchainDigest, good.toolchainDigest)
  }
  assert.equal(pool.stats().runs, 3)
  assert.equal(pool.stats().cached, 1)
  assert.deepEqual(await pool.inspect(path), good)
  for (const other of [
    ok,
    make('simple.webp', '-f', 'lavfi', '-i', 'color=s=64x64', '-frames:v', '1', '-c:v', 'libwebp'),
  ]) {
    const r = await pool.inspect(other, { magick })
    assert.equal(check(r).state, 'ALLOW')
    assert.equal(r.tools.magick, undefined)
  }
  await assert.rejects(inspect(path, { magick: '  ' }), RangeError)
})
test('a failed optional version check affects only WebP payloads requiring that decoder', async () => {
  const opaque = Buffer.concat([alphaPlane.subarray(0, 30), alphaPlane.subarray(alphaPlane.indexOf('VP8 '))])
  opaque.writeUInt32LE(opaque.length - 8, 4)
  opaque[20] = 0
  const pool = createInspector()
  await withStage(
    (binary, args) => binary === 'magick' && args.includes('-version'),
    () => "console.log('wrong tool')",
    async () => {
      for (const bytes of [lossless, alphaPlane]) {
        const r = await inspectBytes('needs-magick', bytes, pool)
        assert.equal(r.reason, 'TOOL_ERROR')
        assert.equal(r.status, 'INCOMPLETE')
        assert.equal(r.imageIntegrity, undefined)
      }
      const other = await inspectBytes('opaque-vp8x', opaque, pool)
      assert.equal(other.webpLosslessPayload, 'NONE')
      assert.equal(check(other, coverOptions).state, 'ALLOW')
      assert.equal(pool.stats().cached, 1)
    }
  )
})

test('lossless verification requires actual pixel output and drains on cancellation', async () => {
  const path = file('cancel-lossless.webp')
  writeFileSync(path, lossless)
  const pool = createInspector()
  const marker = file('lossless-check')
  let script
  await withStage(
    (binary, args) => binary === 'magick' && args.includes('info:'),
    () => script,
    async () => {
      for (const output of ['13 44 1', '1 1 1 ' + 'a'.repeat(64), '13 44 2 ' + 'a'.repeat(64)]) {
        script = 'console.log(' + JSON.stringify(output) + ')'
        const r = await pool.inspect(path)
        assert.equal(r.reason, 'WEBP_LOSSLESS_UNVERIFIED')
        assert.equal(r.webpLosslessPayload, undefined)
        assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
      }
      script = "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",''); setInterval(()=>{},1000)"
      const c = new AbortController()
      const pending = pool.inspect(path, { timeoutMs: 8000 }, c.signal)
      for (let i = 0; i < 800 && !existsSync(marker); i++) await wait(5)
      c.abort()
      const r = await pending
      assert.ok(existsSync(marker))
      assert.equal(r.status, 'CANCELLED')
      assert.equal(r.checkedStreams[0].frames, 1)
      assert.equal(r.imageIntegrity, undefined)
      assert.deepEqual(pool.stats(), { runs: 4, active: 0, subscribers: 0, cached: 0 })
    }
  )
  assert.equal(check(await pool.inspect(path), coverOptions).state, 'ALLOW')
})
test('VP8L must decode independently of its RIFF padding', async () => {
  // Generated 25x24 and 91x75 gradients. The first stream ends at an odd
  // byte. The second needs its final byte to reconstruct the last pixels.
  const padded = Buffer.from(
    'UklGRkoAAABXRUJQVlA4TD0AAAAvGMAFALmM6H/sIqL/IVHaNhLz7H7/qXuBR58JCVJoRyFB8v+vZENp2wZMiybqF9I0EyRAqSRwQ83+Uh8RAA==',
    'base64'
  )
  const full = Buffer.from(
    'UklGRoQAAABXRUJQVlA4THgAAAAvWoASALmM6H/sIqL/AbaNJCnq0C9ynj3rYcEhmKQptv9fLkKRI0kJzhp9wp7QgAfnvien8Y9u+hNEPObrQL4Wf7XJV28wYRT7OlCOiAkACU8ivNgJCaFNFkVoAIXVsBlo5VfiytlgfB0ojGJffztEUTzm60D5IQY=',
    'base64'
  )
  const pool = createInspector()
  for (const source of [padded, full]) {
    const r = await inspectBytes('lossless', source, pool)
    assert.equal(check(r, coverOptions).state, 'ALLOW', r.reason)
    assert.deepEqual(readFileSync(file('lossless')), source)
  }
  const cut = Buffer.from(full)
  cut.writeUInt32LE(full.readUInt32LE(16) - 1, 16)
  cut[cut.length - 1] = 0
  const short = await inspectBytes('lossless', cut, pool)
  assert.notEqual(short.status, 'COMPLETE')
  assert.notEqual(check(short, coverOptions).state, 'ALLOW')
  assert.equal(pool.stats().cached, 2)
})

test('PNG and JPEG display limits cannot use the last of two conflicting densities', async () => {
  const display = { ...coverOptions, geometry: 'DISPLAY' }
  const encoded = { ...coverOptions, geometry: 'ENCODED' }
  const data = pngChunk('IDAT', deflateSync(Buffer.alloc(8 * (1 + 8 * 3))))
  const phys = (x, y, unit = 0) => {
    const raw = Buffer.alloc(9)
    raw.writeUInt32BE(x)
    raw.writeUInt32BE(y, 4)
    raw[8] = unit
    return pngChunk('pHYs', raw)
  }
  const original = still('density.jpg', 'mjpeg')
  const jfif = (x, y, unit = 0) => {
    const app = Buffer.from('ffe000104a46494600010200000100010000', 'hex')
    app[11] = unit
    app.writeUInt16BE(x, 12)
    app.writeUInt16BE(y, 14)
    return app
  }
  // Replace the generator's optional first JFIF segment.
  const offset = original.toString('latin1', 6, 11) === 'JFIF\0' ? 4 + original.readUInt16BE(4) : 2
  const jpg = (...chunks) => Buffer.concat([original.subarray(0, 2), ...chunks, original.subarray(offset)])
  for (const [makeImage, density, width] of [
    [(...chunks) => png(...chunks, data), phys, 8],
    [jpg, jfif, 160],
  ]) {
    for (const chunks of [
      [density(1, 2), density(1, 1)],
      [density(1, 1), density(1, 2)],
      [density(2, 2, 5)],
    ]) {
      const r = await inspectBytes('conflicting-density', makeImage(...chunks))
      assert.equal(r.status, 'COMPLETE', r.reason)
      assert.equal(r.streamInventory[0].pixelAspect, null)
      assert.equal(r.streamInventory[0].displayWidth, null)
      for (const maxWidth of [width - 1, width]) {
        assert.equal(check(r, { ...display, maxWidth }).state, 'UNRESOLVED')
        assert.equal(check(r, { ...encoded, maxWidth }).state, maxWidth < width ? 'BLOCK' : 'ALLOW')
      }
    }
    const square = await inspectBytes('square', makeImage(density(72, 72, 1)))
    assert.equal(check(square, { ...display, maxWidth: width }).state, 'ALLOW')
    const wide = await inspectBytes('wide', makeImage(density(1, 2)))
    assert.ok(wide.streamInventory[0].pixelAspect)
    assert.equal(check(wide, { ...display, maxWidth: width }).state, 'UNRESOLVED')
    assert.equal(check(wide, { ...encoded, maxWidth: width }).state, 'ALLOW')
  }
})

test('a cover needs consistent decoder and probe aspect for display only', async () => {
  const name = 'decoder-aspect.jpg'
  still(name, 'mjpeg')
  let sar
  await withStage(
    (binary, args) => binary === 'ffmpeg' && args.includes('framecrc'),
    () =>
      "require('node:fs').writeSync(3,'progress=end\\n'); console.log(" +
      JSON.stringify('#tb 0: 1/25\n#dimensions 0: 160x120\n' + sar + '\n0, 0, 0, 1, 28800, 0x00000000') +
      ')',
    async () => {
      for (sar of ['#sar 0: 2/1', '#sar 0: 1/1\n#sar 0: 1/1', '', '#sar 0: 1/1']) {
        const r = await inspect(file(name))
        const match = sar === '#sar 0: 1/1'
        assert.equal(check(r, { ...coverOptions, geometry: 'ENCODED', maxWidth: 160 }).state, 'ALLOW')
        const d = check(r, { ...coverOptions, geometry: 'DISPLAY', maxWidth: 159 })
        assert.equal(d.state, match ? 'BLOCK' : 'UNRESOLVED')
      }
    }
  )
})

test('old cover aspect evidence only needs renewal for display limits', async () => {
  for (const [ext, codec] of [['png', 'png'], ['jpg', 'mjpeg']]) {
    const saved = JSON.parse(JSON.stringify(await inspectBytes('saved-density', still('aspect.' + ext, codec))))
    const limit = { ...coverOptions, geometry: 'DISPLAY', maxWidth: 160 }
    assert.equal(check(saved, limit).state, 'ALLOW')
    delete saved.imageAspectChecked
    assert.equal(check(saved, coverOptions).state, 'ALLOW')
    assert.equal(check(saved, { ...limit, geometry: 'ENCODED' }).state, 'ALLOW')
    for (const maxWidth of [159, 160]) {
      const d = check(saved, { ...limit, maxWidth })
      assert.equal(d.state, 'UNRESOLVED')
      assert.equal(d.issues[0].code, 'IMAGE_ASPECT_RECHECK_REQUIRED')
    }
  }
})

test('same-byte replacement or restore between reads invalidates just that request, even on cache hits', async () => {
  const path = file('reselected.jpg')
  const next = file('replacement-same.jpg')
  const data = still('density-source.jpg', 'mjpeg')
  const real = childProcess.spawn
  for (const warm of [false, true])
    for (const rename of [true, false]) {
      const pool = createInspector()
      writeFileSync(path, data)
      writeFileSync(next, data)
      if (warm) await pool.inspect(path)
      let edited = false
      childProcess.spawn = (binary, args, opts) => {
        if (!edited && args.includes('-version')) {
          edited = true
          if (rename) fs.renameSync(next, path)
          else {
            writeFileSync(path, Buffer.alloc(data.length))
            writeFileSync(path, data)
            fs.utimesSync(path, 1, 1)
          }
        }
        return real(binary, args, opts)
      }
      syncBuiltinESMExports()
      try {
        const r = await pool.inspect(path)
        assert.ok(edited)
        assert.equal(r.status, 'INCOMPLETE')
        assert.equal(r.reason, 'INPUT_CHANGED')
        assert.equal(check(r, { ...coverOptions, geometry: 'ENCODED', maxWidth: 1 }).state, 'UNRESOLVED')
        assert.equal(pool.stats().cached, warm ? 1 : 0)
        assert.equal(pool.stats().runs, 1)
      } finally {
        childProcess.spawn = real
        syncBuiltinESMExports()
      }
      assert.equal(check(await pool.inspect(path), coverOptions).state, 'ALLOW')
      assert.equal(pool.stats().runs, warm ? 1 : 2)
    }
})

test('JPEG validates every DC and AC symbol even when the scan uses only zero codes', async () => {
  // A single 8x8 gray block uses 00 for DC zero and 00 for EOB. Code 01
  // is declared but never used. Only the low nibble is the AC magnitude.
  const segment = (id, data) => [255, id, 0, data.length + 2, ...data]
  const table = (extra) => [0, 2, ...Array(14).fill(0), 0, extra]
  const scan = (start, end, data) => [...segment(0xda, [1, 1, 0, start, end, 0]), data]
  const pool = createInspector()
  for (const progressive of [false, true])
    for (const [dc, ac, valid] of [
      [11, 0xfa, true],
      [1, 0xf0, true],
      [12, 1, false],
      [16, 1, false],
      [1, 0x0b, false],
      [1, 0xfb, false],
    ]) {
      const data = Buffer.from([
        255, 216,
        ...segment(0xdb, [0, ...Array(64).fill(1)]),
        ...segment(progressive ? 0xc2 : 0xc0, [8, 0, 8, 0, 8, 1, 1, 17, 0]),
        ...segment(0xc4, [0, ...table(dc), 16, ...table(ac)]),
        ...(progressive ? [...scan(0, 0, 63), ...scan(1, 63, 63)] : scan(0, 63, 15)),
        255, 217,
      ])
      const cached = pool.stats().cached
      const r = await inspectBytes('symbol.jpg', data, pool)
      assert.equal(check(r, coverOptions).state === 'ALLOW', valid, [progressive, dc, ac].join('/'))
      if (!valid) {
        assert.equal(r.imageIntegrity, undefined)
        assert.equal(pool.stats().cached, cached)
      }
    }
})

test('version 7 JPEG reports require reinspection without invalidating PNG or WebP', async () => {
  for (const [ext, codec, prior] of [['jpg', 'mjpeg', 7], ['png', 'png', 6], ['webp', 'libwebp', 7]]) {
    const report = await inspectBytes('policy', still('policy.' + ext, codec))
    const saved = JSON.parse(JSON.stringify({ ...report, imageCheckVersion: prior }))
    assert.equal(check(report, coverOptions).state, 'ALLOW')
    const d = check(saved, { ...coverOptions, geometry: 'ENCODED', maxWidth: 1 })
    assert.equal(d.state, ext === 'jpg' ? 'UNRESOLVED' : 'BLOCK')
    if (ext === 'jpg') assert.equal(d.issues[0].code, 'IMAGE_RECHECK_REQUIRED')
  }
})

test('unsupported cover classification is independent of the temporary directory name', () => {
  const image = file('unsupported.gif')
  writeFileSync(image, Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'))
  for (const name of ['normal', 'truncated', 'corrupted video']) {
    const temp = mkdtempSync(file(name))
    const result = spawnSync(process.execPath, ['dist/cli.js', image, 'FULL'], {
      env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    const r = JSON.parse(result.stdout)
    assert.equal(r.status, 'INCOMPLETE', name)
    assert.equal(check(r, coverOptions).state, 'UNRESOLVED')
    assert.deepEqual(fs.readdirSync(temp), [])
  }
})

async function controlledCover(name, cases) {
  const path = file(name)
  writeFileSync(path, still(name + '.jpg', 'mjpeg'))
  let pool = createInspector()
  let script
  await withStage(
    (binary, args) => binary === 'ffmpeg' && args.includes('framecrc'),
    () => script,
    async () => {
      for (const [error, progress, reason] of cases) {
        script = [
          "console.log('#tb 0: 1/25\\n#dimensions 0: 160x120\\n#sar 0: 1/1\\n0, 0, 0, 1, 28800, 0x00000000')",
          "require('node:fs').writeSync(3," + JSON.stringify(progress) + ')',
          'process.stderr.write(' + JSON.stringify(error) + ')',
        ].join(';')
        const r = await pool.inspect(path)
        assert.equal(r.checkedStreams[0].frames, 1)
        assert.equal(r.reason, reason)
        if (reason === 'REQUEST_COVERED') {
          assert.equal(check(r, coverOptions).state, 'ALLOW')
          assert.equal(pool.stats().cached, 1)
          pool = createInspector()
        } else {
          assert.notEqual(check(r, coverOptions).state, 'ALLOW')
          assert.equal(pool.stats().cached, 0)
        }
      }
    }
  )
  assert.equal(check(await pool.inspect(path), coverOptions).state, 'ALLOW')
}

test('early decode errors survive long diagnostics and zero exit status', async () => {
  await controlledCover('diagnostics', [
    ['error while decoding\n' + ' '.repeat(16384), 'progress=end\n', 'DECODE_ERROR'],
    ['error while decoding\n' + 'warning\n'.repeat(2048), 'progress=end\n', 'DECODE_ERROR'],
    ['unclassified failure\n' + ' '.repeat(16384), 'progress=end\n', 'TOOL_ERROR'],
  ])
})

test('a stale end marker cannot certify a later unfinished decode', async () => {
  await controlledCover('unfinished', [
    ['', 'progress=end\nframe=2\nprogress=continue\n', 'NO_END_EVIDENCE'],
    ['', 'progress=end\r\nframe=2', 'NO_END_EVIDENCE'],
    // A 4096-character tail would incorrectly drop the prefix of this line.
    ['', 'progress=end\ncopyprogress=end' + ' '.repeat(4084), 'NO_END_EVIDENCE'],
    ['', 'progress=end\r\n' + ' '.repeat(16384), 'REQUEST_COVERED'],
  ])
})

test('only complete end markers on real line boundaries survive arbitrary progress splits', () => {
  for (const [text, expected] of [
    ['progress=end', true],
    ['frame=2\r\nprogress=end\r\n\t \n', true],
    ['progress=end\nprogress=continue\nprogress=end  ', true],
    ['progress=continue\nprogress=en', false],
    ['progress=end\n copyprogress=end', false],
    ['progress=end\nprogress=endx', false],
    ['progress=end\nprogress=continue', false],
    ['progress=\nend', false],
  ]) {
    for (let split = 0; split <= text.length; split++) {
      const progress = new DecoderProgress()
      progress.write(text.slice(0, split))
      progress.write(text.slice(split))
      assert.equal(progress.ended, expected, JSON.stringify({ text, split }))
    }
    const progress = new DecoderProgress()
    for (const ch of text) progress.write(ch)
    assert.equal(progress.ended, expected)
  }
})

const exifRotate = Buffer.from('49492a0008000000010012010300010000000600000000000000', 'hex')
const noOrientation = Buffer.from('49492a0008000000000000000000', 'hex')
function withExif(original, ext, records, late = false, prefix = 'Exif\0\0') {
  const chunks = records.map((data) => {
    if (ext === 'png') return pngChunk('eXIf', data)
    if (ext === 'webp') {
      const head = Buffer.from('4558494600000000', 'hex')
      head.writeUInt32LE(data.length, 4)
      return Buffer.concat([head, data, Buffer.alloc(data.length % 2)])
    }
    const head = Buffer.from([255, 225, 0, 2 + prefix.length + data.length])
    return Buffer.concat([head, Buffer.from(prefix), data])
  })
  if (ext === 'webp') {
    const result = Buffer.concat([original, ...chunks])
    result[20] |= 8
    result.writeUInt32LE(result.length - 8, 4)
    return result
  }
  const pos = ext === 'png' ? (late ? -12 : 33) : late ? -2 : 2
  return Buffer.concat([original.subarray(0, pos), ...chunks, original.subarray(pos)])
}

async function uncertainDisplay(data) {
  const r = await inspectBytes('unsettled-exif', data)
  const s = r.streamInventory[0]
  assert.equal(r.status, 'COMPLETE')
  assert.deepEqual([s.width, s.height], [160, 120])
  assert.deepEqual([s.rotation, s.displayWidth, s.displayHeight], [null, null, null])
  assert.equal(s.displayTransformVerified, undefined)
  for (const axis of ['maxWidth', 'maxHeight']) {
    const limits = { ...coverOptions, [axis]: 130 }
    const display = check(r, { ...limits, geometry: 'DISPLAY' })
    assert.equal(display.state, 'UNRESOLVED')
    assert.equal(display.issues[0].code, 'DIMENSION_UNKNOWN')
    assert.equal(check(r, { ...limits, geometry: 'ENCODED' }).state, axis === 'maxWidth' ? 'BLOCK' : 'ALLOW')
  }
}

test('late EXIF cannot swap the display axes of an already delivered raster', async () => {
  for (const [ext, codec] of [['jpg', 'mjpeg'], ['png', 'png']]) {
    const data = still('late-exif.' + ext, codec)
    const early = await inspectBytes('early', withExif(data, ext, [exifRotate]))
    assert.equal(check(early, { ...coverOptions, geometry: 'DISPLAY', maxWidth: 130 }).state, 'ALLOW')
    await uncertainDisplay(withExif(data, ext, [exifRotate], true))
  }
})

test('duplicate EXIF is ambiguous even when only one directory specifies orientation', async () => {
  for (const [ext, codec] of [['jpg', 'mjpeg'], ['png', 'png'], ['webp', 'libwebp']]) {
    const data = still('multi-exif.' + ext, codec, 'color=c=red@0.5:s=160x120,format=rgba')
    for (const records of [[noOrientation, exifRotate], [exifRotate, noOrientation]])
      await uncertainDisplay(withExif(data, ext, records))
    const single = await inspectBytes('one-directory', withExif(data, ext, [noOrientation]))
    assert.equal(single.streamInventory[0].rotation, 0)
  }
})

test('EXIF envelope and complete primary directory are checked per image format', async () => {
  const jpg = still('header.jpg', 'mjpeg')
  const raw = still('header.png', 'png')
  await uncertainDisplay(withExif(jpg, 'jpg', [exifRotate], false, 'Exif\0X'))
  await uncertainDisplay(withExif(raw, 'png', [Buffer.concat([Buffer.from('Exif\0\0'), exifRotate])]))
  await uncertainDisplay(withExif(raw, 'png', [exifRotate.subarray(0, -1)]))
  const thumb = Buffer.from(noOrientation)
  thumb.writeUInt32LE(thumb.length, thumb.length - 4)
  const onlyThumbnail = Buffer.concat([thumb, exifRotate.subarray(8)])
  const report = await inspectBytes('thumb', withExif(jpg, 'jpg', [onlyThumbnail]))
  assert.equal(report.streamInventory[0].rotation, 0)
})

test('old image display evidence expires independently of integrity and encoded limits', async () => {
  for (const [ext, codec] of [['jpg', 'mjpeg'], ['png', 'png'], ['webp', 'libwebp']]) {
    const r = await inspectBytes('saved-exif', still('saved-exif.' + ext, codec))
    for (const version of [undefined, 0, '1', 2]) {
      const old = JSON.parse(JSON.stringify({ ...r, imageDisplayVersion: version }))
      assert.equal(check(old, coverOptions).state, 'ALLOW')
      for (const maxWidth of [120, 160]) {
        const c = { ...coverOptions, maxWidth }
        assert.equal(check(old, { ...c, geometry: 'ENCODED' }).state, maxWidth === 160 ? 'ALLOW' : 'BLOCK')
        const d = check(old, { ...c, geometry: 'DISPLAY' })
        assert.equal(d.state, 'UNRESOLVED')
        assert.equal(d.issues[0].code, 'IMAGE_DISPLAY_RECHECK_REQUIRED')
      }
    }
  }
  assert.equal(check({ ...fixture, imageDisplayVersion: 1 }).state, 'UNRESOLVED')
})
