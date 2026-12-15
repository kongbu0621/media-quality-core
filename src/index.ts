import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  decimal,
  hash,
  imageSpec,
  imageCheckVersion,
  isHash,
  stream,
  setDisplay,
  videos,
  videoSpec,
} from './model.js'
import { containerBoundary } from './container.js'
import type { Inspection, Options } from './model.js'
import { run, damaged, decode, inputArgs, verifyGeometry, verifyVP8 } from './process.js'
import { imageBoundary, verifyPadding } from './image.js'
import { orientation } from './orientation.js'
export type * from './model.js'
export { check, type Constraints } from './check.js'

const inspector = '0.1.0-alpha.1'
const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647

class InputChanged extends Error {}

async function readBytes(path: string, signal: AbortSignal, copy?: string) {
  if (!path) throw Error('NOT_FILE')
  const before = await lstat(path, { bigint: true })
  if (!before.isFile()) throw Error('NOT_FILE')
  const digest = createHash('sha256')
  let size = 0
  const source = createReadStream(path, { signal })
  source.on('data', (chunk) => {
    size += chunk.length
    digest.update(chunk)
  })
  if (copy) await pipeline(source, createWriteStream(copy, { flags: 'wx', mode: 0o600 }), { signal })
  else
    await new Promise<void>((resolve, reject) => {
      source.once('end', resolve)
      source.once('error', reject)
    })
  if (!Number.isSafeInteger(size)) throw Error('SIZE')
  // A stream can finish reading an old inode after a rename, or after an
  // already-read prefix was overwritten. Check the path around both reads.
  const after = await lstat(path, { bigint: true })
  if (
    !after.isFile() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.size !== BigInt(size) ||
    after.size !== before.size ||
    after.ctimeNs !== before.ctimeNs ||
    after.mtimeNs !== before.mtimeNs
  )
    throw new InputChanged()
  return { inputSha256: digest.digest('hex'), byteLength: size }
}

async function version(binary: string, signal: AbortSignal, timeout: number, name: string) {
  const r = await run(binary, ['-version'], signal, timeout)
  const first = r.out.split(/\r?\n/, 1)[0]!
  const version = first.split(/\s+/)[2]
  if (r.failure || r.code !== 0 || !first.startsWith(name + ' version ') || !version) return null
  return { version, fingerprint: hash([binary, r.out]) }
}

async function analyze(
  file: string,
  report: Inspection,
  binary: { ffmpeg: string; ffprobe: string },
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
    if (damaged(p.error)) return { ...report, status: 'INVALID' as const, reason: 'PROBE_ERROR' }
    if (p.failure || p.code !== 0 || p.error.trim()) return { ...report, reason: p.failure || 'PROBE_FAILED' }
    // ffprobe writes 64-bit time stamps as JSON numbers. Protect them before parsing.
    const data = JSON.parse(p.out.replace(/("(?:duration_ts|start_pts)"\s*:\s*)(-?\d+)/g, '$1"$2"'))
    if (!Array.isArray(data.streams) || !data.streams.length) throw Error('NO_STREAMS')
    report.format = data.format?.format_name ?? null
    report.containerDuration = decimal(data.format?.duration)
    report.streamInventory = data.streams.map(stream)
    const spec = imageSpec(report.format)
    const image = spec && report.streamInventory.length === 1 ? report.streamInventory[0] : undefined
    const transform = orientation(image?.rotation ?? null)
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
      const boundary = await imageBoundary(file, image, report.byteLength!, signal, transform.accept)
      if (!boundary) return { ...report, reason: 'IMAGE_BOUNDARY' }
      if (typeof boundary === 'object' && boundary.vp8) {
        const reason = await verifyVP8(binary.ffmpeg, file, boundary.vp8, image, signal, timeout)
        if (reason) return { ...report, reason }
      }
      if (typeof boundary === 'object' && boundary.padded) {
        const reason = await verifyPadding(binary.ffmpeg, file, boundary.padded, signal, timeout)
        if (reason) return { ...report, reason }
      }
      setDisplay(image, transform.result())
      report.imageIntegrity = spec.integrity
      report.imageCheckVersion = imageCheckVersion
    }
    return { ...report, status: 'COMPLETE' as const, reason: 'REQUEST_COVERED' }
  } catch {
    return { ...report, reason: 'INSPECTION_FAILED' }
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
      [options.ffmpeg, options.ffprobe].some((s) => s !== undefined && (typeof s !== 'string' || !s.trim()))
    )
      throw RangeError('INVALID_OPTIONS')
    const { mode = 'FULL', timeoutMs: timeout = 120000 } = options
    const sampleMs = mode === 'SAMPLE' ? (options.sampleMs ?? 1000) : null
    const streams = options.streams ? [...options.streams] : null
    const binary = { ffprobe: options.ffprobe ?? 'ffprobe', ffmpeg: options.ffmpeg ?? 'ffmpeg' }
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
        imageIntegrity: imageCheckVersion,
        containers: videos,
        displayMatrix: 1,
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
      const identity = await readBytes(path, signal, input)
      Object.assign(base, identity)
      if (signal.aborted) return cancelled()
      if (!identity.byteLength) return { ...base, status: 'INVALID', reason: 'EMPTY_FILE' }
      const probe = await version(binary.ffprobe, signal, timeout, 'ffprobe')
      const decoder = mode === 'PROBE' ? null : await version(binary.ffmpeg, signal, timeout, 'ffmpeg')
      if (signal.aborted) return cancelled()
      base.tools = { ffprobe: probe?.version ?? null, ffmpeg: decoder?.version ?? null }
      base.toolchainDigest = hash([probe, decoder])
      if (!probe || (!decoder && mode !== 'PROBE')) return { ...base, reason: 'TOOL_UNAVAILABLE' }
      const key = hash([identity, base.configDigest, base.toolchainDigest])
      report = cache.get(key)
      if (!report) {
        let job = active.get(key)
        if (!job) {
          runs++
          const controller = new AbortController()
          const owned = dir
          const observed = structuredClone(base)
          const result = analyze(input, observed, binary, streams, timeout, controller.signal).finally(
            async () => {
              if (active.get(key)?.controller === controller) active.delete(key)
              await rm(owned, { recursive: true, force: true })
            }
          )
          dir = undefined
          job = { result, controller, observed, subscribers: 0 }
          active.set(key, job)
        }
        const shared = job
        shared.subscribers++
        let leave!: () => void
        const abort = new Promise<Inspection>((resolve) => {
          // A departing subscriber keeps only the facts observed so far.
          leave = () => resolve(structuredClone(shared.observed))
          signal.addEventListener('abort', leave, { once: true })
        })
        try {
          report = await Promise.race([shared.result, abort])
        } finally {
          signal.removeEventListener('abort', leave)
          if (--shared.subscribers === 0 && signal.aborted) {
            if (active.get(key) === shared) active.delete(key)
            shared.controller.abort()
            report = await shared.result
          }
        }
      }
      // Dispose of a follower's or cache hit's unused copy before final
      // verification. Do not await cleanup between validation and delivery.
      if (dir) {
        await rm(dir, { recursive: true, force: true })
        dir = undefined
      }
      if (signal.aborted) return cancelled()
      const current = await readBytes(path, signal)
      if (signal.aborted) return cancelled()
      if (current.inputSha256 !== identity.inputSha256 || current.byteLength !== identity.byteLength)
        return structuredClone({ ...report, status: 'INCOMPLETE', reason: 'INPUT_CHANGED' })
      if (maxEntries && report.status === 'COMPLETE' && isHash(report.inputSha256)) {
        cache.set(key, report)
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value!)
      }
      return structuredClone(report)
    } catch (error) {
      return signal.aborted
        ? cancelled()
        : structuredClone({
            ...(report ?? base),
            status: 'INCOMPLETE',
            reason: error instanceof InputChanged ? 'INPUT_CHANGED' : 'READ_FAILED',
          })
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true })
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
