import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { decimal, hash, isHash, stream } from './model.js'
import type { Inspection, Options } from './model.js'
import { run, damaged, decode, inputArgs } from './process.js'
export type * from './model.js'
export { check } from './check.js'

const inspector = '0.1.0-alpha.1'
const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647

async function readBytes(path: string, signal: AbortSignal, copy?: string) {
  if (!path || !(await lstat(path)).isFile()) throw Error('NOT_FILE')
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
  return { inputSha256: digest.digest('hex'), byteLength: size }
}

async function version(binary: string, signal: AbortSignal, timeout: number, name: string) {
  const r = await run(binary, ['-version'], signal, timeout)
  if (r.failure || r.code !== 0 || !r.out.startsWith(name + ' version ')) return null
  return { version: r.out.split(/\s+/)[2]!, fingerprint: hash([binary, r.out]) }
}

async function analyze(
  file: string,
  base: Inspection,
  binary: { ffmpeg: string; ffprobe: string },
  selected: number[] | null,
  timeout: number,
  signal: AbortSignal
) {
  const report = structuredClone(base)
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
    const indices = report.streamInventory.map((s) => s.index)
    if (new Set(indices).size !== indices.length) throw Error('DUPLICATE_INDEX')
    report.inventoryComplete = true
    const wanted = selected ?? indices
    for (const row of report.streamInventory) {
      if (signal.aborted) break
      if (wanted.includes(row.index))
        report.checkedStreams.push(
          await decode(binary.ffmpeg, file, row, report.mode, report.sampleMs, signal, timeout)
        )
    }
    const invalid = report.checkedStreams.find((c) => c.status === 'INVALID')
    const missing = report.checkedStreams.find((c) => c.status !== 'COMPLETE')
    if (signal.aborted) return { ...report, status: 'CANCELLED' as const, reason: 'ABORTED' }
    if (invalid) return { ...report, status: 'INVALID' as const, reason: invalid.reason }
    if (missing || wanted.length !== report.checkedStreams.length)
      return { ...report, reason: missing?.reason ?? 'STREAM_MISSING' }
    return { ...report, status: 'COMPLETE' as const, reason: 'REQUEST_COVERED' }
  } catch {
    return { ...report, reason: 'INSPECTION_FAILED' }
  }
}

interface Job {
  controller: AbortController
  subscribers: number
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
    const mode = options.mode ?? 'FULL'
    const sampleMs = mode === 'SAMPLE' ? (options.sampleMs ?? 1000) : null
    const timeout = options.timeoutMs ?? 120000
    const streams = options.streams ? [...options.streams].sort((a, b) => a - b) : null
    const binary = { ffprobe: options.ffprobe ?? 'ffprobe', ffmpeg: options.ffmpeg ?? 'ffmpeg' }
    if (
      !['FULL', 'PROBE', 'SAMPLE'].includes(mode) ||
      !positive(timeout) ||
      (sampleMs !== null && !positive(sampleMs)) ||
      (streams &&
        (!streams.length ||
          new Set(streams).size !== streams.length ||
          streams.some((s) => !Number.isSafeInteger(s) || s < 0)))
    )
      throw RangeError('INVALID_OPTIONS')
    const base: Inspection = {
      schema: 'Inspection/v1',
      inspector,
      status: 'INCOMPLETE',
      reason: 'NOT_READ',
      inputSha256: null,
      byteLength: null,
      tools: { ffmpeg: null, ffprobe: null },
      configDigest: hash({ inspector, mode, sampleMs, streams, strict: true, timeout }),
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
    const cancelled = (): Inspection => ({ ...base, status: 'CANCELLED', reason: 'ABORTED' })
    try {
      if (signal.aborted) return cancelled()
      dir = await mkdtemp(join(tmpdir(), 'media-inspect-'))
      const input = join(dir, 'snapshot')
      const identity = await readBytes(path, signal, input)
      Object.assign(base, identity)
      if (!identity.byteLength) return { ...base, status: 'INVALID', reason: 'EMPTY_FILE' }
      const probe = await version(binary.ffprobe, signal, timeout, 'ffprobe')
      const decoder = mode === 'PROBE' ? null : await version(binary.ffmpeg, signal, timeout, 'ffmpeg')
      if (signal.aborted) return cancelled()
      base.tools = { ffprobe: probe?.version ?? null, ffmpeg: decoder?.version ?? null }
      base.toolchainDigest = hash([probe, decoder])
      if (!probe || (!decoder && mode !== 'PROBE')) return { ...base, reason: 'TOOL_UNAVAILABLE' }
      const key = hash([identity, base.configDigest, base.toolchainDigest])
      let report = cache.get(key)
      if (!report) {
        let job = active.get(key)
        if (!job) {
          runs++
          const controller = new AbortController()
          const owned = dir
          const result = analyze(input, base, binary, streams, timeout, controller.signal).finally(
            async () => {
              if (active.get(key)?.controller === controller) active.delete(key)
              await rm(owned, { recursive: true, force: true })
            }
          )
          dir = undefined
          job = { result, controller, subscribers: 0 }
          active.set(key, job)
        }
        const shared = job
        shared.subscribers++
        let leave!: () => void
        const abort = new Promise<Inspection>((resolve) => {
          leave = () => resolve(cancelled())
          signal.addEventListener('abort', leave, { once: true })
        })
        try {
          report = await Promise.race([shared.result, abort])
        } finally {
          signal.removeEventListener('abort', leave)
          if (--shared.subscribers === 0 && signal.aborted) {
            if (active.get(key) === shared) active.delete(key)
            shared.controller.abort()
            const last = await shared.result
            if (last.checkedStreams.some((c) => c.status === 'INVALID')) report = last
          }
        }
      }
      if (signal.aborted) return { ...report, status: 'CANCELLED', reason: 'ABORTED' }
      const current = await readBytes(path, signal)
      if (current.inputSha256 !== identity.inputSha256 || current.byteLength !== identity.byteLength)
        return { ...report, status: 'INCOMPLETE', reason: 'INPUT_CHANGED' }
      if (signal.aborted) return cancelled()
      if (maxEntries && report.status === 'COMPLETE' && isHash(report.inputSha256)) {
        cache.set(key, report)
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value!)
      }
      return structuredClone(report)
    } catch {
      return signal.aborted ? cancelled() : { ...base, reason: 'READ_FAILED' }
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
