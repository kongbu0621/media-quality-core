// Explicit opt-in. No production media, downloads or zero-filled container padding.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInspector } from '../dist/index.js'
import { validateEvidence } from '../dist/validation.js'

const MiB = 1024 ** 2
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args])
const keep = process.argv[2]
if (keep && (keep !== '--keep' || process.argv.length !== 3)) throw Error('Expected only --keep')
const root = await mkdtemp(join(tmpdir(), 'quality-capacity-'))
let completed = false
try {
  for (const [name, size] of [['alpha.png', '900x1200'], ['beta.jpg', '1200x900']])
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=' + size, '-frames:v', '1', '-threads', '1', join(root, name))
  for (const target of [16, 64, 256]) {
    const file = join(root, target + '.mp4')
    // Tune duration, keeping complete A/V frames. -fs can overshoot with mux queues.
    const desired = (target - 0.5) * MiB
    let frames = Math.round(desired / 86000)
    let size = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      ffmpeg('-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25',
        '-f', 'lavfi', '-i', 'sine=frequency=440', '-c:v', 'mpeg4', '-q:v', '2', '-g', '1',
        '-threads', '2', '-c:a', 'aac', '-t', String(frames / 25), file)
      size = (await stat(file)).size
      if (size > (target - 1) * MiB && size <= target * MiB) break
      frames = Math.round(frames * desired / size)
    }
    assert.ok(size > (target - 1) * MiB && size <= target * MiB, String(size))
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(file)) hash.update(bytes)
    const inspector = createInspector()
    const start = performance.now()
    const report = await inspector.inspect(file, { mode: 'FULL', timeoutMs: 600000 })
    const ms = Math.round(performance.now() - start)
    assert.equal(report.status, 'COMPLETE', report.reason)
    assert.deepEqual(report.streamInventory.map(s => s.kind), ['video', 'audio'])
    assert.equal(validateEvidence(report, { role: 'VIDEO', primary: 0,
      expected: { sha256: hash.digest('hex'), byteLength: size } }).state, 'ALLOW')
    assert.equal(inspector.stats().active, 0)
    assert.equal(inspector.stats().subscribers, 0)
    console.log(JSON.stringify({ targetMiB: target, bytes: size, frames: report.checkedStreams[0].frames, ms }))
  }
  completed = true
  if (keep) console.log(root)
} finally {
  if (!keep || !completed) await rm(root, { recursive: true, force: true })
}
