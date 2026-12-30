import { imageSpec, isHash, streamClock, videoSpec } from './model.js'
import type { Coverage, Inspection, Stream, Time } from './model.js'

export const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v)
export const index = (n: number) => Number.isSafeInteger(n) && n >= 0
export const positive = (n: number | null) => n !== null && index(n) && n > 0
export const text = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s === s.trim()

export function hasContext(r: Inspection) {
  return (
    isHash(r.configDigest) &&
    isHash(r.toolchainDigest) &&
    text(r.inspector) &&
    text(r.tools?.ffprobe) &&
    (r.mode === 'PROBE' ? r.tools.ffmpeg === null : text(r.tools.ffmpeg)) &&
    (r.tools.magick === undefined || text(r.tools.magick))
  )
}

function decodedRange(row: Coverage) {
  const range = row.range
  const base = streamClock(range?.timeBase)
  if (
    !range ||
    typeof range.start !== 'string' ||
    typeof range.end !== 'string' ||
    !/^-?\d{1,64}$/.test(range.start) ||
    !/^-?\d{1,64}$/.test(range.end) ||
    !base
  )
    return null
  const span = BigInt(range.end) - BigInt(range.start)
  if (span < 0n) return null
  return { span, base }
}

// Audio may omit picture fields on historical reports, but it cannot
// carry measured picture geometry, even when reporting decoder failure.
function decodableStream(s: Stream) {
  const picture = s.width != null || s.height != null || s.displayWidth != null ||
    s.displayHeight != null || s.pixelAspect != null || s.geometryFrames !== undefined
  return typeof s.attached === 'boolean' && (s.kind === 'video' || (s.kind === 'audio' && !picture))
}

// A complete row carries the same claims in a successful inspection and
// alongside a failed track. Only FULL promises the entire stream.
function completedDecode(stream: Stream, row: Coverage) {
  if (
    row.reason !== (row.mode === 'FULL' ? 'EOF' : 'PREFIX') ||
    row.exitCode !== 0 ||
    !positive(row.frames)
  )
    return false
  const range = decodedRange(row)
  if (!range) return false
  if (row.mode === 'SAMPLE') return true
  if (stream.kind === 'video' && stream.attached && row.frames !== 1) return false
  const { span, base } = range
  // FULL permits one final packet of slack. Inspection/v1 omits its
  // duration, but that packet cannot be longer than the entire range.
  // Attached stills may inherit the movie duration and do not span it.
  const duration = seconds(stream.streamDuration, stream)
  if (
    duration && !(stream.kind === 'video' && stream.attached) &&
    2n * span * BigInt(base[1]!) * BigInt(duration.denominator) <
      BigInt(duration.numerator) * BigInt(base[2]!)
  )
    return false
  const count = stream.declaredFrames
  if (stream.aviTimingSlots !== undefined)
    return (
      stream.kind === 'video' &&
      typeof stream.aviTimingSlots === 'string' &&
      /^\d{1,30}$/.test(stream.aviTimingSlots) &&
      BigInt(stream.aviTimingSlots) > BigInt(row.frames) &&
      count === String(row.frames)
    )
  // nb_frames for audio may count packets, not decoded frames.
  return (
    count === null ||
    (typeof count === 'string' &&
      /^\d{1,30}$/.test(count) &&
      (stream.kind !== 'video' || BigInt(count) <= BigInt(row.frames)))
  )
}

// Interpret each attempted decode independently of the overall result.
// Unsupported tracks and failed starts have no decoder observations.
// Only a FULL decode can reach the post-decode checks in process.decode.
const interrupted = new Set(['TIMEOUT', 'OUTPUT_LIMIT', 'PIPE_ERROR', 'TOOL_ERROR'])

// Check the specific shortfall claimed by the producer. The last packet
// duration is not on the wire, so only reject an impossible SHORT_DECODE.
function fullFailure(stream: Stream, row: Coverage, report: Inspection) {
  if (row.mode !== 'FULL' || !positive(row.frames) || row.exitCode !== 0) return false
  const video = stream.kind === 'video'
  if (row.reason === 'IMAGE_DIMENSIONS_UNVERIFIED')
    return video && report.streamInventory.length === 1 && !!imageSpec(report.format)
  if (video && stream.attached) return row.reason === 'ATTACHED_FRAME_COUNT' && row.frames !== 1
  const count = stream.declaredFrames
  if (video && typeof count === 'string' && /^\d{1,30}$/.test(count) && BigInt(count) > BigInt(row.frames))
    return row.reason === 'SHORT_FRAME_COUNT'
  if (stream.aviTimingSlots !== undefined && count !== String(row.frames))
    return row.reason === 'AVI_INDEX_CONFLICT' && video && videoSpec(report.format)?.integrity === 'AVI_RIFF'
  const duration = seconds(stream.streamDuration, stream)
  const range = decodedRange(row)
  if (row.reason !== 'SHORT_DECODE' || !duration || !range) return false
  return range.span * BigInt(range.base[1]!) * BigInt(duration.denominator) <
    BigInt(duration.numerator) * BigInt(range.base[2]!)
}

export function decodeOutcome(stream: Stream, row: Coverage, report: Inspection) {
  if (row.mode !== 'FULL' && row.mode !== 'SAMPLE') return null
  const notStarted =
    row.status === 'INCOMPLETE' && row.frames === 0 && row.range === null &&
    row.exitCode === null && stream.geometryFrames === undefined
  if (!decodableStream(stream)) {
    return ['subtitle', 'attachment', 'data', 'unknown'].includes(stream.kind) &&
      typeof stream.attached === 'boolean' && row.reason === 'UNSUPPORTED_STREAM' && notStarted
      ? 'NOT_STARTED' : null
  }
  if (row.reason === 'TOOL_UNAVAILABLE') return notStarted ? 'NOT_STARTED' : null
  if (row.status === 'COMPLETE') return completedDecode(stream, row) ? 'COMPLETE' : null
  if (
    !index(row.frames) || (row.exitCode !== null && !index(row.exitCode)) ||
    (row.frames === 0 ? row.range !== null : !decodedRange(row))
  ) return null
  if (row.status === 'INVALID') return row.reason === 'DECODE_ERROR' ? 'INVALID' : null
  if (row.status !== 'INCOMPLETE') return null
  // decode() checks for terminal evidence only after a clean tool exit.
  if (row.reason === 'NO_END_EVIDENCE') return row.exitCode === 0 ? 'INCOMPLETE' : null
  return interrupted.has(row.reason) || fullFailure(stream, row, report) ? 'INCOMPLETE' : null
}

// Pair exactly once by index. A second row, even a successful one, makes
// coverage ambiguous. Report malformed sets without dropping diagnostics.
export function pairStreams(streams: Stream[], rows: Coverage[]) {
  const inventory = new Map<number, Stream>()
  const checks = new Map<number, Coverage>()
  const duplicate = new Set<number>()
  let invalid = false
  for (const s of streams) {
    if (!record(s) || !index(s.index) || inventory.has(s.index)) {
      invalid = true
      continue
    }
    inventory.set(s.index, s)
  }
  for (const row of rows) {
    if (!record(row) || !index(row.index) || !inventory.has(row.index)) {
      invalid = true
      continue
    }
    if (checks.has(row.index)) duplicate.add(row.index)
    checks.set(row.index, row)
  }
  return { inventory, checks, duplicate, invalid }
}

export function coverage(report: Inspection, indices?: number[]) {
  const streams = Array.isArray(report?.streamInventory) ? report.streamInventory : []
  const rows = Array.isArray(report?.checkedStreams) ? report.checkedStreams : []
  const { inventory, checks, duplicate, invalid } = pairStreams(streams, rows)
  const actual = [...inventory.keys()]
  const wanted = new Set(indices ?? actual)
  const extra = actual.filter((i) => !wanted.has(i))
  const missing = [...wanted].filter((i) => !inventory.has(i))
  const unknown: number[] = [],
    uncovered: number[] = []
  for (const [i, s] of inventory) {
    if (!decodableStream(s)) unknown.push(i)
    const row = checks.get(i)
    if (!row || duplicate.has(i) || row.mode !== 'FULL' || decodeOutcome(s, row, report) !== 'COMPLETE') uncovered.push(i)
  }
  const complete =
    !invalid && actual.length > 0 && !extra.length && !missing.length && !unknown.length && !uncovered.length
  return { complete, extra, missing, unknown, uncovered }
}

export function dimension(row: Stream | undefined, width: boolean, geometry?: 'ENCODED' | 'DISPLAY') {
  if (!row) return null
  if (geometry === 'ENCODED') return width ? row.width : row.height
  if (
    geometry !== 'DISPLAY' ||
    row.displayTransformVerified !== true ||
    row.pixelAspect !== '1:1' ||
    row.rotation === null ||
    ![0, 90, 180, 270].includes(row.rotation)
  )
    return null
  const swap = row.rotation === 90 || row.rotation === 270
  const value = width ? row.displayWidth : row.displayHeight
  return value === (width !== swap ? row.width : row.height) ? value : null
}

export function fraction(t: Pick<Time, 'numerator' | 'denominator'>) {
  return (
    record(t) &&
    typeof t.numerator === 'string' &&
    typeof t.denominator === 'string' &&
    /^\d{1,64}$/.test(t.numerator) &&
    /^[1-9]\d{0,63}$/.test(t.denominator)
  )
}

export function seconds(t: Time | null | undefined, stream?: Stream) {
  if (!t || t.unit !== 's' || !fraction(t)) return null
  if (!Object.keys(t).every((k) => ['numerator', 'denominator', 'unit', 'source'].includes(k))) return null
  if (!stream) return t.source === 'format.duration' ? t : null
  const base = streamClock(stream.timeBase)
  if (t.source !== 'duration_ts' || !base) return null
  const ticks = BigInt(t.numerator) * BigInt(base[2]!)
  return ticks % (BigInt(t.denominator) * BigInt(base[1]!)) === 0n ? t : null
}

// File densities can be 32-bit quantities. Preserve exact equality when
// comparing reduced probe output with the original frame or container ratio.
export function imageRatio(value: string | null) {
  const pair = typeof value === 'string' && /^([1-9]\d{0,9}):([1-9]\d{0,9})$/.exec(value)
  return pair ? [BigInt(pair[1]!), BigInt(pair[2]!)] as const : null
}

/** Equality key for a known image pixel aspect. Does not infer display dimensions. */
export function imagePixelAspect(value: string | null): string | null {
  const ratio = imageRatio(value)
  if (!ratio) return null
  let [a, b] = ratio
  while (b) [a, b] = [b, a % b]
  return String(ratio[0] / a) + ':' + String(ratio[1] / a)
}
