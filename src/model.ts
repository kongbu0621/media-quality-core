import { createHash } from 'node:crypto'

// Producer protocol. A compatible package update need not change this value.
export const inspector = '0.1.0-alpha.2'
export type Mode = 'PROBE' | 'SAMPLE' | 'FULL'
export type Status = 'COMPLETE' | 'INCOMPLETE' | 'INVALID' | 'CANCELLED'
export interface Options {
  mode?: Mode
  /** Sample a prefix, in milliseconds. */
  sampleMs?: number
  streams?: readonly number[]
  timeoutMs?: number
  ffmpeg?: string
  ffprobe?: string
  /** ImageMagick with WebP support for lossless data and compressed alpha. */
  magick?: string
}
export interface Time {
  numerator: string
  denominator: string
  unit: 's'
  source: 'duration_ts' | 'format.duration'
}
export interface Stream {
  index: number
  kind: 'video' | 'audio' | 'subtitle' | 'attachment' | 'data' | 'unknown'
  attached: boolean
  default: boolean
  codec: string | null
  language: string | null
  width: number | null
  height: number | null
  displayWidth: number | null
  displayHeight: number | null
  /** Absent on older reports that only used ffprobe's rounded angle. */
  displayTransformVerified?: true
  /** FULL video frames checked before any automatic scaling or rotation. */
  geometryFrames?: number
  rotation: number | null
  pixelAspect: string | null
  timeBase: string | null
  startPts: string | null
  streamDuration: Time | null
  declaredFrames: string | null
  /** Original AVI nb_frames when its index includes empty timing slots. */
  aviTimingSlots?: string
}
export interface Coverage {
  index: number
  mode: Mode
  status: Status
  reason: string
  frames: number
  exitCode: number | null
  /** Decoded range in framecrc output time base, not playback duration. */
  range: { start: string; end: string; timeBase: string } | null
}
export interface Inspection {
  schema: 'Inspection/v1'
  inspector: string
  status: Status
  reason: string
  inputSha256: string | null
  byteLength: number | null
  configDigest: string
  toolchainDigest: string
  tools: { ffprobe: string | null; ffmpeg: string | null; magick?: string | null; binding?: string }
  mode: Mode
  sampleMs: number | null
  inventoryComplete: boolean
  streamInventory: Stream[]
  checkedStreams: Coverage[]
  containerDuration: Time | null
  format: string | null
  /** Present only after the matching FULL single-image checks succeeded. */
  imageIntegrity?: 'PNG_CRC_IEND' | 'JPEG_SCAN' | 'WEBP_CHUNKS' | 'JPEG_EOI' | 'WEBP_RIFF_SIZE'
  /** The policy applied to the bytes, independent of the wire schema. */
  imageCheckVersion?: number
  /** FULL compared probe, decoded aspect and any PNG/JFIF density declarations. */
  imageAspectChecked?: true
  /** Orientation policy used for DISPLAY measurements only. */
  imageDisplayVersion?: number
  /** FULL rotation tag policy for Matroska and WebM streams. */
  videoDisplayVersion?: number
  /** Which WebP data required a second lossless decoder, if any. */
  webpLosslessPayload?: 'ALPH' | 'VP8L' | 'NONE'
  /** Present on FULL inspections of containers with explicit outer lengths. */
  containerIntegrity?: 'ISO_BOXES' | 'AVI_RIFF'
  /** No loudness analysis is performed. */
  audioSignal: 'UNKNOWN'
  /** Optional human-readable observations. Never a source of delivery facts. */
  diagnostics?: Record<string, string>
}
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// The toolchain hash includes private binary names and full version output.
// Bind visible versions to both opaque digests without disclosing those names.
export function toolBinding(r: Inspection) {
  return hash([r.toolchainDigest, r.configDigest, r.tools.ffprobe, r.tools.ffmpeg, r.tools.magick ?? null])
}
export const isHash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

// Display evidence can expire without invalidating encoded dimensions.
export const imageDisplayVersion = 1
// The cache and portable reports use the same per-format revisions.
const images = new Map<
  string,
  { codec: string; integrity: NonNullable<Inspection['imageIntegrity']>; version: number }
>([
  ['png_pipe', { codec: 'png', integrity: 'PNG_CRC_IEND', version: 6 }],
  ['jpeg_pipe', { codec: 'mjpeg', integrity: 'JPEG_SCAN', version: 8 }],
  ['webp_pipe', { codec: 'webp', integrity: 'WEBP_CHUNKS', version: 7 }],
])
export const imageCheckVersions = Object.fromEntries(
  [...images].map(([format, spec]) => [format, spec.version])
)
export const videos = [
  { aliases: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'], integrity: 'ISO_BOXES' as const },
  { aliases: ['matroska', 'webm'], integrity: undefined },
  { aliases: ['avi'], integrity: 'AVI_RIFF' as const },
  { aliases: ['mpegts'], integrity: undefined },
]
// Keep tool input formats and the report validator in sync.
export const inputFormats = [...videos.flatMap((v) => v.aliases), ...images.keys()].join(',')
export const imageSpec = (format: string | null) => (format === null ? null : (images.get(format) ?? null))
export function videoSpec(format: string | null) {
  if (typeof format !== 'string') return undefined
  const aliases = format.split(',')
  if (new Set(aliases).size !== aliases.length) return undefined
  return videos.find((group) => aliases.every((v) => group.aliases.includes(v)))
}

export function videoDisplayVersion(format: string | null) {
  return videoSpec(format)?.aliases.includes('matroska') ? 1 : undefined
}

export const streamClock = (base: unknown) =>
  typeof base === 'string' ? /^([1-9]\d{0,15})\/([1-9]\d{0,15})$/.exec(base) : null

const integer = (s: unknown): string | null =>
  typeof s === 'string' && /^-?\d{1,30}$/.test(s) ? s : Number.isSafeInteger(s) ? String(s) : null

export function decimal(value: unknown): Time | null {
  if (typeof value !== 'string' || !/^\d{1,20}(\.\d{1,12})?$/.test(value)) return null
  return {
    numerator: BigInt(value.replace('.', '')).toString(),
    denominator: String(10n ** BigInt(value.split('.')[1]?.length ?? 0)),
    unit: 's',
    source: 'format.duration',
  }
}

function duration(ticks: unknown, base: string | null): Time | null {
  const t = integer(ticks)
  const pair = streamClock(base)
  if (!t || !pair || BigInt(t) < 0) return null
  return {
    numerator: String(BigInt(t) * BigInt(pair[1]!)),
    denominator: pair[2]!,
    unit: 's',
    source: 'duration_ts',
  }
}
const size = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null)
type ProbeStream = {
  index: number
  codec_type?: Stream['kind']
  codec_name?: string
  disposition?: { default?: number; attached_pic?: number }
  side_data_list?: { rotation?: number; displaymatrix?: string }[]
  tags?: { language?: string; rotate?: string }
  width?: number
  height?: number
  sample_aspect_ratio?: string
  time_base?: string
  start_pts?: unknown
  duration_ts?: unknown
  nb_frames?: unknown
}
// ffprobe selects Matroska tags without regard to case but preserves the
// spelling in JSON. Conflicting entries cannot establish a display axis.
function rotationTag(tags: ProbeStream['tags']) {
  let angle: number | undefined
  for (const [key, value] of Object.entries(tags ?? {})) {
    if (key.toLowerCase() !== 'rotate') continue
    if (typeof value !== 'string' || !/^[+-]?\d+(?:\.0+)?$/.test(value.trim())) return null
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n % 90 !== 0) return null
    const normalized = ((n % 360) + 360) % 360
    if (angle !== undefined && angle !== normalized) return null
    angle = normalized
  }
  return angle
}

// ffprobe can round a non-orthogonal rotation to an integer. Confirm the
// actual transform before using it to compute exact display dimensions.
// The two translation entries do not change the size of the picture.
export function displayRotation(row: ProbeStream, verifyTags = false) {
  const transforms =
    row.side_data_list?.filter((s) => s.rotation !== undefined || s.displaymatrix !== undefined) ?? []
  if (transforms.length > 1) return null
  const transform = transforms[0]
  const tag = verifyTags ? rotationTag(row.tags) : undefined
  if (tag === null) return null
  const angle = transform ? transform.rotation : tag ?? Number(row.tags?.rotate ?? 0)
  if (angle === undefined || !Number.isInteger(angle) || angle % 90 !== 0) return null
  const rotation = ((angle % 360) + 360) % 360
  if (tag !== undefined && tag !== rotation) return null
  if (!transform) return rotation
  const matrix = transform.displaymatrix
  if (typeof matrix !== 'string') return null
  const lines = matrix.trim().split(/\r?\n/)
  if (lines.length !== 3) return null
  const values = lines.flatMap((line) => {
    const match = /^\s*\d+:\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)\s*$/.exec(line)
    return match ? match.slice(1).map(Number) : []
  })
  if (values.length !== 9) return null
  const [a, b, u, c, d, v, , , w] = values
  const cos = rotation === 0 ? 65536 : rotation === 180 ? -65536 : 0
  const sin = rotation === 90 ? 65536 : rotation === 270 ? -65536 : 0
  return a === cos && b === -sin && c === sin && d === cos && u === 0 && v === 0 && w === 1073741824
    ? rotation
    : null
}

export function setDisplay(row: Stream, rotation: number | null) {
  row.rotation = rotation
  if (rotation === null) delete row.displayTransformVerified
  else row.displayTransformVerified = true
  const known = rotation !== null && row.pixelAspect === '1:1'
  const swap = rotation === 90 || rotation === 270
  row.displayWidth = known ? (swap ? row.height : row.width) : null
  row.displayHeight = known ? (swap ? row.width : row.height) : null
}

export function streamInventory(rows: ProbeStream[], verifyTags: boolean) {
  return rows.map((row) => stream(row, verifyTags))
}

function stream(row: ProbeStream, verifyTags: boolean): Stream {
  if (!Number.isSafeInteger(row.index) || row.index < 0) throw Error('BAD_INDEX')
  const width = size(row.width),
    height = size(row.height)
  const rotation = displayRotation(row, verifyTags && row.codec_type === 'video')
  const pixelAspect = row.sample_aspect_ratio ?? null
  const kind =
    row.codec_type && ['video', 'audio', 'subtitle', 'attachment', 'data'].includes(row.codec_type)
      ? row.codec_type
      : 'unknown'
  const result: Stream = {
    index: row.index,
    kind,
    codec: row.codec_name ?? null,
    attached: row.disposition?.attached_pic === 1,
    default: row.disposition?.default === 1,
    language: /^[a-z]{2,3}$/i.test(row.tags?.language ?? '') ? row.tags!.language! : null,
    width,
    height,
    rotation,
    pixelAspect,
    displayWidth: null,
    displayHeight: null,
    timeBase: row.time_base ?? null,
    startPts: integer(row.start_pts),
    streamDuration: duration(row.duration_ts, row.time_base ?? null),
    declaredFrames: integer(row.nb_frames),
  }
  setDisplay(result, rotation)
  return result
}
