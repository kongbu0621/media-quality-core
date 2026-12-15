import { png } from './png.js'
import { jpeg } from './jpeg.js'
import { open, type FileHandle } from 'node:fs/promises'
import type { Stream } from './model.js'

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
    flags = 0
  for (let pos = 12; pos < bytes; ) {
    if (!(await read(pos, 8))) return false
    const type = buf.toString('latin1', 0, 4)
    const length = buf.readUInt32LE(4)
    const start = pos + 8,
      end = start + length
    if (end > bytes) return false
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
      if (compression > 1 || (compression === 0 && length !== 1 + row.width! * row.height!)) return false
      alpha = true
    } else if (type === 'EXIF') {
      if (length > 65536) exif(null)
      else {
        const data = Buffer.alloc(length)
        if ((await input.read(data, 0, length, start)).bytesRead !== length) return false
        exif(data)
      }
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (type === 'VP8 ' ? alpha !== Boolean(flags & 16) : alpha) return false
      if (image || length < (type === 'VP8 ' ? 10 : 5)) return false
      image = true
    }
    if (length % 2 && (!(await read(end, 1)) || buf[0] !== 0)) return false
    pos = end + (length % 2)
  }
  return image
}

// Always inspect the same isolated bytes as FFmpeg.
export async function imageBoundary(
  file: string,
  row: Stream,
  bytes: number,
  signal: AbortSignal,
  exif: (data: Buffer | null) => void
) {
  if (bytes < 12) return false
  if (row.codec === 'mjpeg') return jpeg(file, bytes, signal, exif)
  const input = await open(file, 'r')
  try {
    if (row.codec === 'webp') return await webp(input, row, bytes, signal, exif)
    return row.codec === 'png' && (await png(input, row, bytes, signal, exif))
  } finally {
    await input.close()
  }
}
