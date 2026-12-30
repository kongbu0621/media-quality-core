import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { agreesWithAspect } from './orientation.js'
import { displayRotation, inputFormats, setDisplay, type Coverage, type Mode, type Stream } from './model.js'

const maxOutput = 2 * 1024 * 1024

// Match a whole line even when the pipe splits it across chunks. A failed
// prefix stays failed until LF. Only trailing whitespace may follow the end
// marker, so neither long lines nor blank tails need to be buffered.
const endMarker = 'progress=end'
export class DecoderProgress {
  #matched = 0
  ended = false

  write(text: string) {
    for (const ch of text) {
      if (ch === '\n') {
        this.#matched = 0
        continue
      }
      this.#matched = this.#matched >= 0 && ch === endMarker[this.#matched] ? this.#matched + 1 : -1
      if (!/\s/.test(ch)) this.ended = this.#matched === endMarker.length
    }
  }
}

export async function run(
  binary: string,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  line?: (line: string) => void
) {
  let out = '',
    error = '',
    failure = ''
  if (signal.aborted) return { out, error, progressEnded: false, failure: 'ABORTED', code: null }
  const unavailable = { out, error, progressEnded: false, failure: 'TOOL_UNAVAILABLE', code: null }
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true })
  } catch {
    return unavailable
  }
  child.once('error', () => {
    failure ||= 'TOOL_UNAVAILABLE'
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  // EMFILE can leave even stdio uninitialised. Drain the failed start
  // without installing a timeout or reporting a system error as an exit code.
  if (child.pid === undefined) {
    await closed
    return unavailable
  }
  function stop(why: string) {
    if (failure) return
    failure = why
    child.kill('SIGKILL')
  }
  const timer = setTimeout(() => stop('TIMEOUT'), timeout)
  // Another observer of a caller-owned signal may stop event propagation.
  const listener = addAbortListener(signal, () => stop('ABORTED'))
  child.stdout!.setEncoding('utf8').on('data', (text: string) => {
    if (failure) return
    out += text
    if (line) {
      const lines = out.split('\n')
      out = lines.pop()!
      for (const item of lines) line(item.trim())
    }
    if (out.length > maxOutput) stop('OUTPUT_LIMIT')
  })
  child.stderr!.setEncoding('utf8').on('data', (s: string) => {
    // Keep earlier diagnostics, even when later output is whitespace.
    // Stop on overflow instead of certifying a partial diagnostic stream.
    if (error.length > maxOutput) return
    error += s
    if (error.length > maxOutput) stop('OUTPUT_LIMIT')
  })
  const progress = new DecoderProgress()
  const pipe = child.stdio[3]
  if (pipe && 'setEncoding' in pipe)
    pipe.setEncoding('utf8').on('data', (text: string) => progress.write(text))
  for (const pipe of child.stdio) pipe?.on('error', () => stop('PIPE_ERROR'))
  try {
    const code = await closed
    return { out, error, progressEnded: progress.ended, failure, code }
  } finally {
    clearTimeout(timer)
    listener[Symbol.dispose]()
  }
}

export const inputArgs = (file: string) => [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  inputFormats,
  '-i',
  file,
]
// FFmpeg includes the snapshot path in diagnostics. Its directory name
// is not a decoder observation (for example, a temp root named "truncated").
export const damaged = (s: string, file: string) =>
  /crc mismatch|corrupt|invalid data found|error (while )?decoding|partial file|invalid nal|damaged|truncat|moov atom not found|invalid buffer size/i.test(
    s.replaceAll(file, '<input>')
  )

// Each invocation maps one input stream to output stream 0. Extra fields
// after the checksum may contain FFmpeg packet flags or side data.
function packet(s: string) {
  const cols = s.split(',').map((v) => v.trim())
  if (
    cols[0] !== '0' ||
    !/^-?\d{1,20}$/.test(cols[1] ?? '') ||
    !/^-?\d{1,20}$/.test(cols[2] ?? '') ||
    !/^\d{1,20}$/.test(cols[3] ?? '') ||
    !/^[1-9]\d*$/.test(cols[4] ?? '') ||
    !/^0x[\da-f]{8}$/i.test(cols[5] ?? '')
  )
    return null
  return { pts: BigInt(cols[2]!), length: BigInt(cols[3]!) }
}

// Native WebP decoding can conceal a short VP8 partition. Ask an independent
// decoder to consume exactly this chunk (no padding, EXIF or next chunk).
export async function verifyVP8(
  binary: string,
  file: string,
  span: { start: number; end: number },
  row: Stream,
  signal: AbortSignal,
  timeout: number
) {
  const { start, end } = span
  const result = await run(
    binary,
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-protocol_whitelist',
      'file,subfile',
      '-f',
      'image2pipe',
      '-frame_size',
      String(end - start),
      '-c:v',
      'libvpx',
      '-i',
      `subfile,,start,${start},end,${end},,:${file}`,
      '-threads:v',
      '1',
      '-f',
      'framecrc',
      'pipe:1',
    ],
    signal,
    timeout
  )
  if (result.failure) return result.failure
  const lines = result.out.trim().split(/\r?\n/)
  const dimensions = lines.filter((s) => s.startsWith('#dimensions '))
  const frames = lines.filter((s) => s && !s.startsWith('#'))
  if (
    result.code !== 0 ||
    result.error.trim() ||
    dimensions.length !== 1 ||
    dimensions[0]!.replace(/\s+/g, ' ') !== '#dimensions 0: ' + row.width + 'x' + row.height ||
    frames.length !== 1 ||
    !packet(frames[0]!)
  )
    return 'WEBP_VP8_UNVERIFIED'
  return null
}

// framecrc describes the output stream. FFmpeg can silently scale later
// frames to its initial dimensions. Inspect the input frames separately,
// retaining only values that apply to the entire selected video stream.
export async function verifyGeometry(
  binary: string,
  file: string,
  row: Stream,
  frames: number,
  signal: AbortSignal,
  timeout: number
) {
  let { width, height, pixelAspect, rotation } = row
  let seen = 0,
    malformed = false
  function observe(line: string) {
    if (!line) return
    const fields = line.match(
      /^frame\|stream_index=(\d+)\|width=([1-9]\d*)\|height=([1-9]\d*)\|sample_aspect_ratio=(\d+:\d+|N\/A)(\|.*)?$/
    )
    if (!fields || Number(fields[1]) !== row.index) {
      malformed = true
      return
    }
    seen++
    if (width !== Number(fields[2])) width = null
    if (height !== Number(fields[3])) height = null
    if (pixelAspect !== fields[4]) pixelAspect = null
    // A codec can supply its own display matrix on individual frames.
    // Side data names differ across ffprobe versions.
    if (!fields[5] || fields[5] === '|') return
    const side = fields[5].split('|').filter(Boolean)
    if (side.length && rotation !== null) {
      const matrix = side[0]?.match(/(?:^|:)displaymatrix=(.+)$/)
      const angle = side[1]?.match(/(?:^|:)rotation=(-?\d+)$/)
      if (side.length !== 2 || !matrix || !angle) rotation = null
      else {
        const transform = { displaymatrix: matrix[1]!.replaceAll('\\n', '\n'), rotation: Number(angle[1]) }
        if (displayRotation({ index: row.index, side_data_list: [transform] }) !== rotation) rotation = null
      }
    }
  }
  const result = await run(
    binary,
    [
      '-v',
      'error',
      '-select_streams',
      String(row.index),
      // Bound parallel decoding independently of the host's core count.
      '-threads',
      '4',
      '-show_optional_fields',
      'always',
      '-show_entries',
      'frame=stream_index,width,height,sample_aspect_ratio:frame_side_data=rotation,displaymatrix',
      '-of',
      'compact',
      ...inputArgs(file),
    ],
    signal,
    timeout,
    observe
  )
  if (signal.aborted) return 'ABORTED'
  if (result.failure) return result.failure
  if (result.code !== 0 || result.error.trim() || result.out.trim() || malformed || seen !== frames)
    return 'FRAME_GEOMETRY_UNVERIFIED'
  Object.assign(row, { width, height, pixelAspect, geometryFrames: seen })
  setDisplay(row, rotation)
  return null
}

export async function decode(
  binary: string,
  file: string,
  row: Stream,
  image: boolean,
  mode: Mode,
  sampleMs: number | null,
  signal: AbortSignal,
  timeout: number
): Promise<Coverage> {
  let aspect: [number, number] | null | undefined
  let frames = 0,
    first = 0n,
    end = 0n,
    unit = '',
    dimensions = '',
    lastDuration = 0n,
    malformed = false
  function evidence(s: string) {
    if (s.startsWith('#tb ')) {
      const header = s.match(/^#tb 0:\s*(\d{1,16}\/\d{1,16})$/)
      if (!header || unit) malformed = true
      else unit = header[1]!
    }
    if (image && s.startsWith('#sar ')) {
      const sar = s.match(/^#sar 0:\s*([1-9]\d{0,9})\/([1-9]\d{0,9})$/)
      aspect = sar && aspect === undefined ? [Number(sar[1]), Number(sar[2])] : null
    }
    if (image && s.startsWith('#dimensions ')) {
      const size = s.match(/^#dimensions 0:\s*(\d+x\d+)$/)
      if (!size || dimensions) malformed = true
      else dimensions = size[1]!
    }
    if (!s || s.startsWith('#')) return
    const frame = packet(s)
    if (!unit || !frame) {
      malformed = true
      return
    }
    const { pts, length } = frame
    if (!frames || pts < first) first = pts
    if (!frames || pts + length > end) end = pts + length
    lastDuration = length
    frames++
  }
  const summary = (status: Coverage['status'], reason: string, exitCode: number | null = null): Coverage => ({
    index: row.index,
    mode,
    frames,
    exitCode,
    status,
    reason,
    range: unit && frames ? { start: String(first), end: String(end), timeBase: unit } : null,
  })
  if (mode === 'PROBE') return summary('COMPLETE', 'METADATA_ONLY')
  if (row.kind !== 'audio' && row.kind !== 'video') return summary('INCOMPLETE', 'UNSUPPORTED_STREAM')
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-xerror',
    '-nostats',
    '-progress',
    'pipe:3',
    ...(image ? ['-noautorotate'] : []),
    ...(row.codec === 'png' ? ['-err_detect', 'crccheck+explode'] : []),
    ...inputArgs(file),
    '-map',
    '0:' + row.index,
    ...(sampleMs === null ? [] : ['-t', sampleMs + 'ms']),
    ...(row.kind === 'video' ? ['-fps_mode', 'passthrough'] : []),
    '-f',
    'framecrc',
    'pipe:1',
  ]
  const result = await run(binary, args, signal, timeout, evidence)
  const { code, failure, error, progressEnded } = result
  if (damaged(error, file)) return summary('INVALID', 'DECODE_ERROR', code)
  if (signal.aborted) return summary('CANCELLED', 'ABORTED', code)
  if (failure || code !== 0 || error.trim()) return summary('INCOMPLETE', failure || 'TOOL_ERROR', code)
  const tb = unit.match(/^([1-9]\d*)\/([1-9]\d*)$/)
  if (!frames || !tb || malformed || result.out.trim() || !progressEnded)
    return summary('INCOMPLETE', 'NO_END_EVIDENCE', code)
  if (mode === 'FULL') {
    if (image && dimensions !== row.width + 'x' + row.height)
      return summary('INCOMPLETE', 'IMAGE_DIMENSIONS_UNVERIFIED', code)
    // A missing or inconsistent aspect does not change encoded dimensions.
    if (image && !agreesWithAspect(row.pixelAspect, aspect)) row.pixelAspect = null
    // MP4 cover art commonly inherits the entire movie's duration. Its
    // decoded still does not need to span the movie's playback clock.
    if (row.attached && row.kind === 'video')
      return frames === 1
        ? summary('COMPLETE', 'EOF', code)
        : summary('INCOMPLETE', 'ATTACHED_FRAME_COUNT', code)
    if (row.kind === 'video' && row.declaredFrames && BigInt(row.declaredFrames) > BigInt(frames))
      return summary('INCOMPLETE', 'SHORT_FRAME_COUNT', code)
    if (row.aviTimingSlots !== undefined && row.declaredFrames !== String(frames))
      return summary('INCOMPLETE', 'AVI_INDEX_CONFLICT', code)
    const d = row.streamDuration
    if (
      d &&
      (end - first + lastDuration) * BigInt(tb[1]!) * BigInt(d.denominator) <
        BigInt(d.numerator) * BigInt(tb[2]!)
    )
      return summary('INCOMPLETE', 'SHORT_DECODE', code)
  }
  return summary('COMPLETE', mode === 'FULL' ? 'EOF' : 'PREFIX', code)
}
