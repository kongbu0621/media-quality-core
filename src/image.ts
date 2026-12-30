import type { ImageGeometry } from './orientation.js'
import { png } from './png.js'
import { jpeg } from './jpeg.js'
import { constants, copyFile, open, type FileHandle } from 'node:fs/promises'
import { inputArgs, run, verifyVP8 } from './process.js'
import type { Inspection, Stream } from './model.js'

// A decoder can stop after the first VP8 bitstream. Walk the RIFF chunk
// boundaries independently, without buffering compressed data or metadata.
async function webp(
  input: FileHandle,
  row: Stream,
  bytes: number,
  signal: AbortSignal,
  exif: (data: Buffer | null) => void
) {
  const buf = Buffer.alloc(12)
  async function read(offset: number, count: number) {
    signal.throwIfAborted()
    return (await input.read(buf, 0, count, offset)).bytesRead === count
  }
  if (
    !(await read(0, 12)) ||
    buf.toString('latin1', 0, 4) !== 'RIFF' ||
    buf.toString('latin1', 8, 12) !== 'WEBP' ||
    buf.readUInt32LE(4) + 8 !== bytes
  )
    return false
  let image = false,
    alpha = false,
    flags = 0,
    metadata = 0
  let vp8: { start: number; end: number } | undefined
  let lossless: { type: 'ALPH' | 'VP8L'; start: number; end: number } | undefined
  for (let pos = 12; pos < bytes; ) {
    if (!(await read(pos, 8))) return false
    const type = buf.toString('latin1', 0, 4)
    const length = buf.readUInt32LE(4)
    const start = pos + 8,
      end = start + length
    if (end > bytes) return false
    if (pos === 12 && !['VP8 ', 'VP8L', 'VP8X'].includes(type)) return false
    if (type === 'VP8X') {
      if (pos !== 12 || length !== 10 || !(await read(start, 10))) return false
      flags = buf[0]!
      if (
        (flags & 2) !== 0 ||
        buf.readUIntLE(4, 3) + 1 !== row.width ||
        buf.readUIntLE(7, 3) + 1 !== row.height
      )
        return false
    } else if (type === 'ANIM' || type === 'ANMF') return false
    else if (type === 'ALPH') {
      if (image || alpha || !(flags & 16) || length < 2) return false
      if (!(await read(start, 1))) return false
      const compression = buf[0]! & 3
      // ALPH has two reserved high bits and preprocessing methods 0 and 1.
      if (buf[0]! & 0xe0 || compression > 1 || (compression === 0 && length !== 1 + row.width! * row.height!))
        return false
      if (compression === 1) lossless = { type, start, end }
      alpha = true
    } else if (type === 'ICCP' || type === 'XMP ') {
      if (!length || (type === 'ICCP' && image)) return false
      metadata |= type === 'ICCP' ? 32 : 4
    } else if (type === 'EXIF') {
      metadata |= 8
      if (length > 65536) exif(null)
      else {
        const data = Buffer.alloc(length)
        if ((await input.read(data, 0, length, start)).bytesRead !== length) return false
        // WebP can carry the TIFF data with or without the APP1 identifier.
        exif(data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data)
      }
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (type === 'VP8 ' ? alpha !== Boolean(flags & 16) : alpha) return false
      if (image || length < (type === 'VP8 ' ? 10 : 5)) return false
      if (type === 'VP8 ') vp8 = { start, end }
      else lossless = { type, start, end }
      image = true
    }
    if (length % 2 && (!(await read(end, 1)) || buf[0] !== 0)) return false
    pos = end + (length % 2)
  }
  const declaredMetadata = flags & (32 | 8 | 4) // ICC profile, EXIF, XMP
  if (!image || (declaredMetadata & ~metadata) !== 0) return false
  return { vp8, lossless }
}

// FFmpeg can synthesize missing bits at EOF, even when there is no RIFF
// padding. Force a separate libwebp decode and pixel signature, not a ping.
async function verifyLossless(
  binary: string,
  file: string,
  row: Stream,
  signal: AbortSignal,
  timeout: number
) {
  const result = await run(
    binary,
    ['-regard-warnings', 'webp:' + file, '-format', '%w %h %n %#', 'info:'],
    signal,
    timeout
  )
  if (result.failure) return result.failure
  const frame = /^(\d+) (\d+) 1 [0-9a-f]{64}$/i.exec(result.out.trim())
  if (
    result.code !== 0 ||
    result.error.trim() ||
    !frame ||
    Number(frame[1]) !== row.width ||
    Number(frame[2]) !== row.height
  )
    return 'WEBP_LOSSLESS_UNVERIFIED'
  return null
}

// Some decoders read the RIFF alignment byte as part of the lossless
// stream. In a separate scratch copy, make that byte explicit and invert
// it. A complete stream must yield the same pixels in both decodes.
async function verifyPadding(
  binary: string,
  file: string,
  span: { start: number; end: number },
  signal: AbortSignal,
  timeout: number
) {
  const other = file + '.padding'
  const { start, end } = span
  signal.throwIfAborted()
  await copyFile(file, other, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const copy = await open(other, 'r+')
  try {
    signal.throwIfAborted()
    const length = Buffer.alloc(4)
    length.writeUInt32LE(end - start + 1)
    if (
      (await copy.write(length, 0, 4, start - 4)).bytesWritten !== 4 ||
      (await copy.write(Buffer.from([255]), 0, 1, end)).bytesWritten !== 1
    )
      return 'READ_FAILED'
  } finally {
    await copy.close()
  }
  const result = await run(
    binary,
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      ...inputArgs(file),
      ...inputArgs(other),
      '-map',
      '0:v:0',
      '-map',
      '1:v:0',
      '-threads:v',
      '1',
      '-f',
      'framehash',
      'pipe:1',
    ],
    signal,
    timeout
  )
  if (result.failure) return result.failure
  const frames = result.out
    .split(/\r?\n/)
    .filter((s) => s && !s.startsWith('#'))
    .map((s) => s.split(',').map((c) => c.trim()))
  const hash = frames[0]?.[5]
  if (
    result.code !== 0 ||
    result.error.trim() ||
    frames.length !== 2 ||
    !hash ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    !['0', '1'].every((i) => frames.some((cols) => cols[0] === i && cols[5] === hash))
  )
    return 'WEBP_PADDING_UNVERIFIED'
  return null
}

// Always inspect the same isolated bytes as FFmpeg.
async function imageBoundary(
  file: string,
  row: Stream,
  bytes: number,
  signal: AbortSignal,
  geometry: ImageGeometry
) {
  if (bytes < 12) return false
  const input = await open(file, 'r')
  try {
    if (row.codec === 'mjpeg') return await jpeg(input, bytes, signal, geometry)
    if (row.codec === 'webp') return await webp(input, row, bytes, signal, geometry.exif)
    return row.codec === 'png' && (await png(input, row, bytes, signal, geometry))
  } finally {
    await input.close()
  }
}

export async function verifyImage(
  binary: { ffmpeg: string; magick: string },
  file: string,
  row: Stream,
  report: Inspection,
  signal: AbortSignal,
  timeout: number,
  geometry: ImageGeometry
) {
  const boundary = await imageBoundary(file, row, report.byteLength!, signal, geometry)
  if (!boundary) return 'IMAGE_BOUNDARY'
  if (typeof boundary !== 'object') return null
  const { vp8, lossless } = boundary
  if (vp8) {
    const reason = await verifyVP8(binary.ffmpeg, file, vp8, row, signal, timeout)
    if (reason) return reason
  }
  if (lossless) {
    if (!report.tools.magick) return 'WEBP_DECODER_UNAVAILABLE'
    const reason = await verifyLossless(binary.magick, file, row, signal, timeout)
    if (reason) return reason
    if ((lossless.end - lossless.start) % 2) {
      const padding = await verifyPadding(binary.ffmpeg, file, lossless, signal, timeout)
      if (padding) return padding
    }
  }
  report.webpLosslessPayload = lossless?.type ?? 'NONE'
  return null
}
