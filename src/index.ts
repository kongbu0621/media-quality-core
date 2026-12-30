import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { createReadStream, createWriteStream, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import {
  decimal,
  inspector,
  toolBinding,
  hash,
  imageSpec,
  imageCheckVersions,
  imageDisplayVersion,
  isHash,
  streamInventory,
  setDisplay,
  videos,
  videoDisplayVersion,
  videoSpec,
} from './model.js'
import { containerBoundary } from './container.js'
import type { Inspection, Options } from './model.js'
import { run, damaged, decode, inputArgs, verifyGeometry } from './process.js'
import { verifyImage } from './image.js'
import { imageGeometry } from './orientation.js'
export type * from './model.js'
export { check, type Constraints } from './check.js'

export { evidenceContract, imagePixelAspect, isEvidenceEnvelope, validateEvidence, type EvidenceRequest, type EvidenceResult } from './validation.js'

const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647

class InputChanged extends Error {}

// A file stamp belongs to one subscriber, never to the shared content key.
// Check both read windows and the interval spent waiting for the analysis.
function sameFile(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  )
}

async function readBytes(path: string, signal: AbortSignal, copy?: string) {
  if (!path) throw Error('NOT_FILE')
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw Error('NOT_FILE')
  const digest = createHash('sha256')
  let size = 0
  let prefix = ''
  const source = createReadStream(path, { signal })
  source.on('data', (chunk) => {
    size += chunk.length
    if (copy && prefix.length < 16) prefix += chunk.toString('latin1', 0, 16 - prefix.length)
    digest.update(chunk)
  })
  if (copy) await pipeline(source, createWriteStream(copy, { flags: 'wx', mode: 0o600 }), { signal })
  // EOF precedes descriptor close. A late close error must invalidate even
  // a cache hit before we compare the final stamp and deliver the report.
  else await finished(source, { cleanup: true })
  if (!Number.isSafeInteger(size)) throw Error('SIZE')
  // A stream can finish reading an old inode after a rename, or after an
  // already-read prefix was overwritten. Check the path around both reads.
  const after = await lstat(path, { bigint: true })
  if (!after.isFile() || after.size !== BigInt(size) || !sameFile(before, after)) throw new InputChanged()
  return { identity: { inputSha256: digest.digest('hex'), byteLength: size }, prefix, stamp: after }
}

async function version(binary: string | null, signal: AbortSignal, timeout: number, name: string) {
  if (binary === null) return { identity: null, failure: null }
  const r = await run(binary, ['-version'], signal, timeout)
  if (r.failure) return { identity: null, failure: r.failure }
  const first = r.out.split(/\r?\n/, 1)[0]!
  const version = first.split(/\s+/)[2]
  const label = name === 'magick' ? 'Version: ImageMagick ' : name + ' version '
  if (r.code !== 0 || !first.startsWith(label) || !version)
    return { identity: null, failure: 'TOOL_ERROR' }
  return { identity: { version, fingerprint: hash([binary, r.out]) }, failure: null }
}

async function analyze(
  file: string,
  report: Inspection,
  binary: { ffmpeg: string; ffprobe: string; magick: string },
  selected: number[] | null,
  timeout: number,
  signal: AbortSignal
) {
  try {
    const p = await run(
      binary.ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,time_base,start_pts,duration_ts,nb_frames' +
          ':stream_disposition=default,attached_pic:stream_tags=language,rotate:stream_side_data=rotation,displaymatrix:format=format_name,duration',
        '-of',
        'json',
        ...inputArgs(file),
      ],
      signal,
      timeout
    )
    if (damaged(p.error, file)) return { ...report, status: 'INVALID' as const, reason: 'PROBE_ERROR' }
    if (p.failure || p.code !== 0 || p.error.trim()) return { ...report, reason: p.failure || 'PROBE_FAILED' }
    // ffprobe writes 64-bit time stamps as JSON numbers. Protect them before parsing.
    const data = JSON.parse(p.out.replace(/("(?:duration_ts|start_pts)"\s*:\s*)(-?\d+)/g, '$1"$2"'))
    if (!Array.isArray(data.streams) || !data.streams.length) throw Error('NO_STREAMS')
    report.format = data.format?.format_name ?? null
    report.containerDuration = decimal(data.format?.duration)
    // Only the probe identifies the demuxer. Bind its display policy
    // without changing existing reports for unrelated formats.
    const displayVersion = videoDisplayVersion(report.format)
    if (displayVersion !== undefined) {
      report.configDigest = hash([report.configDigest, { videoDisplayVersion: displayVersion }])
      report.tools.binding = toolBinding(report)
    }
    report.streamInventory = streamInventory(data.streams, displayVersion !== undefined)
    const spec = imageSpec(report.format)
    const image = spec && report.streamInventory.length === 1 ? report.streamInventory[0] : undefined
    const geometry = imageGeometry(image?.rotation ?? null)
    // A stream-only probe misses frame-level EXIF orientation. Do not
    // expose guessed dimensions, even on cancellation or partial reads.
    if (image) setDisplay(image, null)
    const indices = report.streamInventory.map((s) => s.index)
    if (new Set(indices).size !== indices.length) throw Error('DUPLICATE_INDEX')
    report.inventoryComplete = true
    const video = report.mode === 'FULL' ? videoSpec(report.format) : undefined
    const container = video?.integrity
    const bounded =
      !container ||
      (await containerBoundary(file, report.byteLength!, container, report.streamInventory, signal))
    const wanted = selected ?? indices
    for (const row of report.streamInventory) {
      if (signal.aborted) break
      if (wanted.includes(row.index))
        report.checkedStreams.push(
          await decode(binary.ffmpeg, file, row, row === image, report.mode, report.sampleMs, signal, timeout)
        )
    }
    const invalid = report.checkedStreams.find((c) => c.status === 'INVALID')
    const missing = report.checkedStreams.find((c) => c.status !== 'COMPLETE')
    if (signal.aborted) return { ...report, status: 'CANCELLED' as const, reason: 'ABORTED' }
    if (invalid) return { ...report, status: 'INVALID' as const, reason: invalid.reason }
    if (missing || wanted.length !== report.checkedStreams.length)
      return { ...report, reason: missing?.reason ?? 'STREAM_MISSING' }
    if (!bounded) return { ...report, reason: 'CONTAINER_BOUNDARY' }
    if (container) report.containerIntegrity = container
    if (video) {
      for (const coverage of report.checkedStreams) {
        const row = report.streamInventory.find((s) => s.index === coverage.index)!
        if (row.kind !== 'video' || row.attached) continue
        const reason = await verifyGeometry(binary.ffprobe, file, row, coverage.frames, signal, timeout)
        if (reason) return { ...report, reason }
      }
    }
    if (
      report.mode === 'FULL' &&
      spec &&
      image &&
      image.codec === spec.codec &&
      report.checkedStreams[0]?.frames === 1
    ) {
      const reason = await verifyImage(binary, file, image, report, signal, timeout, geometry)
      if (reason) return { ...report, reason }
      image.pixelAspect = geometry.aspect(image.pixelAspect)
      setDisplay(image, geometry.rotation())
      report.imageAspectChecked = true
      report.imageDisplayVersion = imageDisplayVersion
      report.imageIntegrity = spec.integrity
      report.imageCheckVersion = spec.version
    }
    if (video && displayVersion !== undefined) report.videoDisplayVersion = displayVersion
    return { ...report, status: 'COMPLETE' as const, reason: 'REQUEST_COVERED' }
  } catch {
    return { ...report, reason: 'INSPECTION_FAILED' }
  }
}

// Keep both outcomes. A temporary file can still be busy after a tool
// closes. Never expose a filesystem error (or its path) in a report.
async function finishSnapshot(dir: string, work: Inspection | Promise<Inspection>): Promise<Inspection> {
  let report: Inspection
  let removed = true
  try {
    report = await work
  } finally {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {
      removed = false
    }
  }
  if (removed) return report
  // A follower may be sharing this report with a successful subscriber or
  // a cache entry. Keep the cleanup outcome local to the affected copy.
  const reason = 'SNAPSHOT_CLEANUP_FAILED'
  return {
    ...report,
    ...(report.status === 'COMPLETE' ? { status: 'INCOMPLETE' as const, reason } : {}),
    diagnostics: { ...report.diagnostics, snapshotCleanup: reason },
  }
}

// Early failures skip the subscriber's final verification. Honour a late
// abort after this caller's own cleanup, without cancelling any shared work.
async function finishFailure(dir: string, failure: Inspection, signal: AbortSignal): Promise<Inspection> {
  const result = await finishSnapshot(dir, failure)
  if (!signal.aborted || result.status === 'CANCELLED') return result
  return {
    ...result,
    status: 'CANCELLED',
    reason: 'ABORTED',
    diagnostics: { ...result.diagnostics, priorReason: result.reason },
  }
}

interface Job {
  controller: AbortController
  subscribers: number
  observed: Inspection
  result: Promise<Inspection>
}

/** Share only identical byte/config/toolchain combinations inside this instance. */
export function createInspector(maxEntries = 16) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) throw RangeError('maxEntries')
  const active = new Map<string, Job>(),
    cache = new Map<string, Inspection>()
  let runs = 0
  async function inspect(
    path: string,
    options: Options = {},
    signal = new AbortController().signal
  ): Promise<Inspection> {
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      (options.streams !== undefined && !Array.isArray(options.streams)) ||
      (options.sampleMs !== undefined && (options.mode !== 'SAMPLE' || !positive(options.sampleMs))) ||
      [options.ffmpeg, options.ffprobe, options.magick].some(
        (s) => s !== undefined && (typeof s !== 'string' || !s.trim())
      )
    )
      throw RangeError('INVALID_OPTIONS')
    const { mode = 'FULL', timeoutMs: timeout = 120000 } = options
    const sampleMs = mode === 'SAMPLE' ? (options.sampleMs ?? 1000) : null
    const streams = options.streams ? [...options.streams] : null
    const binary = {
      ffprobe: options.ffprobe ?? 'ffprobe',
      ffmpeg: options.ffmpeg ?? 'ffmpeg',
      magick: options.magick ?? 'magick',
    }
    if (
      !['FULL', 'PROBE', 'SAMPLE'].includes(mode) ||
      !positive(timeout) ||
      (streams &&
        (!streams.length ||
          new Set(streams).size !== streams.length ||
          streams.some((s) => !Number.isSafeInteger(s) || s < 0)))
    )
      throw RangeError('INVALID_OPTIONS')
    streams?.sort((a, b) => a - b)
    const base: Inspection = {
      schema: 'Inspection/v1',
      inspector,
      status: 'INCOMPLETE',
      reason: 'NOT_READ',
      inputSha256: null,
      byteLength: null,
      tools: { ffmpeg: null, ffprobe: null },
      configDigest: hash({
        inspector,
        mode,
        sampleMs,
        streams,
        strict: true,
        diagnostics: 2,
        imageIntegrity: imageCheckVersions,
        containers: videos,
        displayMatrix: 1,
        imageAspect: 1,
        imageDisplayVersion,
        frameGeometry: 1,
        timeout,
      }),
      toolchainDigest: hash(null),
      mode,
      sampleMs,
      inventoryComplete: false,
      streamInventory: [],
      checkedStreams: [],
      format: null,
      containerDuration: null,
      audioSignal: 'UNKNOWN',
    }
    let dir: string | undefined
    let report: Inspection | undefined
    const cancelled = (): Inspection =>
      structuredClone({ ...(report ?? base), status: 'CANCELLED', reason: 'ABORTED' })
    try {
      if (signal.aborted) return cancelled()
      dir = await mkdtemp(join(tmpdir(), 'media-inspect-'))
      const input = join(dir, 'snapshot')
      const { prefix, identity, stamp } = await readBytes(path, signal, input)
      Object.assign(base, identity)
      if (signal.aborted) return finishSnapshot(dir, cancelled())
      if (!identity.byteLength)
        return finishFailure(dir, { ...base, status: 'INVALID', reason: 'EMPTY_FILE' }, signal)
      const { identity: probe, failure: probeFailure } = await version(binary.ffprobe, signal, timeout, 'ffprobe')
      const { identity: decoder, failure: decoderFailure } =
        await version(mode === 'PROBE' ? null : binary.ffmpeg, signal, timeout, 'ffmpeg')
      // Fingerprint before sharing a job or using a cached result. VP8X
      // can carry either kind of data, so only require the tool after
      // parsing the actual chunks.
      const candidate =
        mode === 'FULL' && prefix.startsWith('RIFF') && ['WEBPVP8L', 'WEBPVP8X'].includes(prefix.slice(8))
      const { identity: magick, failure: imageFailure } =
        await version(candidate ? binary.magick : null, signal, timeout, 'magick')
      if (signal.aborted) return finishSnapshot(dir, cancelled())
      base.tools = { ffprobe: probe?.version ?? null, ffmpeg: decoder?.version ?? null }
      if (magick) base.tools.magick = magick.version
      base.toolchainDigest = hash(candidate ? [probe, decoder, magick] : [probe, decoder])
      base.tools.binding = toolBinding(base)
      const requiredFailure = probeFailure ?? decoderFailure
      if (requiredFailure) return finishFailure(dir, { ...base, reason: requiredFailure }, signal)
      const key = hash([identity, base.configDigest, base.toolchainDigest])
      report = cache.get(key)
      if (!report) {
        let job = active.get(key)
        if (!job) {
          runs++
          const controller = new AbortController()
          const observed = structuredClone(base)
          const result = finishSnapshot(
            dir,
            analyze(input, observed, binary, streams, timeout, controller.signal).finally(() => {
              if (active.get(key)?.controller === controller) active.delete(key)
            })
          )
          dir = undefined
          job = { result, controller, observed, subscribers: 0 }
          active.set(key, job)
        }
        const shared = job
        shared.subscribers++
        const abort = Promise.withResolvers<Inspection>()
        const listener = addAbortListener(signal, () => {
          // A departing subscriber keeps only the facts observed so far.
          abort.resolve(structuredClone(shared.observed))
        })
        try {
          report = await Promise.race([shared.result, abort.promise])
        } finally {
          listener[Symbol.dispose]()
          if (--shared.subscribers === 0 && signal.aborted) {
            if (active.get(key) === shared) active.delete(key)
            shared.controller.abort()
            report = await shared.result
          }
        }
      }
      // Missing and failed optional tools both have a null identity. Apply
      // this caller's diagnosis only when the parsed payload needs the tool.
      if (report.reason === 'WEBP_DECODER_UNAVAILABLE' && imageFailure && imageFailure !== 'TOOL_UNAVAILABLE')
        report = { ...report, reason: imageFailure }
      // Dispose of a follower's or cache hit's unused copy before final
      // verification. Do not await cleanup between validation and delivery.
      if (dir) {
        report = await finishSnapshot(dir, report)
        dir = undefined
      }
      if (signal.aborted) return cancelled()
      const { identity: current, stamp: finalStamp } = await readBytes(path, signal)
      if (signal.aborted) return cancelled()
      if (
        !sameFile(stamp, finalStamp) ||
        current.inputSha256 !== identity.inputSha256 ||
        current.byteLength !== identity.byteLength
      )
        return structuredClone({ ...report, status: 'INCOMPLETE', reason: 'INPUT_CHANGED' })
      if (maxEntries && report.status === 'COMPLETE' && isHash(report.inputSha256)) {
        cache.set(key, report)
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value!)
      }
      return structuredClone(report)
    } catch (error) {
      const failed: Inspection = signal.aborted
        ? cancelled()
        : structuredClone({
            ...(report ?? base),
            status: 'INCOMPLETE',
            reason: error instanceof InputChanged ? 'INPUT_CHANGED' : 'READ_FAILED',
          })
      return dir ? finishFailure(dir, failed, signal) : failed
    }
  }
  return {
    inspect,
    stats: () => ({
      runs,
      active: active.size,
      cached: cache.size,
      subscribers: [...active.values()].reduce((sum, job) => sum + job.subscribers, 0),
    }),
  }
}
export const inspect = createInspector(0).inspect
