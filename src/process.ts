import { spawn } from 'node:child_process'
import { inputFormats, type Coverage, type Mode, type Stream } from './model.js'

const maxOutput = 2 * 1024 * 1024
export async function run(
  binary: string,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  line?: (line: string) => void
) {
  let out = '',
    error = '',
    progress = '',
    failure = ''
  if (signal.aborted) return { out, error, progress, failure: 'ABORTED', code: null }
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true })
  function stop(why: string) {
    if (failure) return
    failure = why
    child.kill('SIGKILL')
  }
  const timer = setTimeout(() => stop('TIMEOUT'), timeout)
  const abort = () => stop('ABORTED')
  signal.addEventListener('abort', abort, { once: true })
  child.once('error', () => {
    failure ||= 'TOOL_UNAVAILABLE'
  })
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
    error = (error + s).slice(-8192)
  })
  child.stdio[3]?.on('data', (chunk) => {
    progress = (progress + String(chunk)).slice(-4096)
  })
  for (const pipe of child.stdio) pipe?.on('error', () => stop('PIPE_ERROR'))
  try {
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve))
    return { out, error, progress, failure, code }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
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
export const damaged = (s: string) =>
  /crc mismatch|corrupt|invalid data found|error (while )?decoding|partial file|invalid nal|damaged|truncat|moov atom not found|invalid buffer size/i.test(
    s
  )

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
  const dimensions = /^#dimensions\s+0:\s*(\d+)x(\d+)\s*$/m.exec(result.out)
  if (
    result.code !== 0 ||
    result.error.trim() ||
    !dimensions ||
    Number(dimensions[1]) !== row.width ||
    Number(dimensions[2]) !== row.height ||
    result.out.match(/^[ \t]*0,/gm)?.length !== 1
  )
    return 'WEBP_VP8_UNVERIFIED'
  return null
}

export async function decode(
  binary: string,
  file: string,
  row: Stream,
  mode: Mode,
  sampleMs: number | null,
  signal: AbortSignal,
  timeout: number
): Promise<Coverage> {
  let frames = 0,
    first = 0n,
    end = 0n,
    unit = '',
    lastDuration = 0n,
    malformed = false
  function evidence(s: string) {
    const header = s.match(/^#tb 0:\s*(\d+\/\d+)/)
    if (header) unit = header[1]!
    if (!s || s.startsWith('#')) return
    const cols = s.split(',').map((v) => v.trim())
    if (!/^-?\d+$/.test(cols[2] ?? '') || !/^\d+$/.test(cols[3] ?? '') || !(Number(cols[4]) > 0)) {
      malformed = true
      return
    }
    const pts = BigInt(cols[2]!),
      length = BigInt(cols[3]!)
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
  const { code, failure, error, progress } = result
  if (damaged(error)) return summary('INVALID', 'DECODE_ERROR', code)
  if (signal.aborted) return summary('CANCELLED', 'ABORTED', code)
  if (failure || code !== 0 || error.trim()) return summary('INCOMPLETE', failure || 'TOOL_ERROR', code)
  const tb = unit.match(/^([1-9]\d*)\/([1-9]\d*)$/)
  if (!frames || !tb || malformed || result.out.trim() || !/^progress=end\s*$/m.test(progress))
    return summary('INCOMPLETE', 'NO_END_EVIDENCE', code)
  if (mode === 'FULL') {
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
