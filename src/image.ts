import { jpeg } from './jpeg.js'
import { open, type FileHandle } from 'node:fs/promises'
import type { Stream } from './model.js'

// A decoder can stop after the first VP8 bitstream. Walk the RIFF chunk
// boundaries independently, without buffering compressed data or metadata.
async function webp(input: FileHandle, row: Stream, bytes: number, signal: AbortSignal) {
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
  let image = false
  for (let pos = 12; pos < bytes; ) {
    if (!(await read(pos, 8))) return false
    const type = buf.toString('latin1', 0, 4)
    const length = buf.readUInt32LE(4)
    const start = pos + 8,
      end = start + length
    if (end > bytes) return false
    if (type === 'VP8X') {
      if (pos !== 12 || length !== 10 || !(await read(start, 10))) return false
      if (
        (buf[0]! & 2) !== 0 ||
        buf.readUIntLE(4, 3) + 1 !== row.width ||
        buf.readUIntLE(7, 3) + 1 !== row.height
      )
        return false
    } else if (type === 'ANIM' || type === 'ANMF') return false
    else if (type === 'VP8 ' || type === 'VP8L') {
      if (image || length < (type === 'VP8 ' ? 10 : 5)) return false
      image = true
    }
    if (length % 2 && (!(await read(end, 1)) || buf[0] !== 0)) return false
    pos = end + (length % 2)
  }
  return image
}

// Always inspect the same isolated bytes as FFmpeg.
export async function imageBoundary(file: string, row: Stream, bytes: number, signal: AbortSignal) {
  if (bytes < 12) return false
  if (row.codec === 'mjpeg') return jpeg(file, bytes, signal)
  const input = await open(file, 'r')
  try {
    if (row.codec === 'webp') return await webp(input, row, bytes, signal)
    if (row.codec !== 'png') return false
    const block = Buffer.alloc(12)
    const { bytesRead } = await input.read(block, 0, block.length, bytes - block.length)
    return bytesRead === block.length && block.toString('hex') === '0000000049454e44ae426082'
  } finally {
    await input.close()
  }
}
