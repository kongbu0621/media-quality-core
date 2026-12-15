import { open, type FileHandle } from 'node:fs/promises'
import type { Inspection, Stream } from './model.js'

// Some AVI remuxers insert zero-length samples to represent presentation
// times. Only use a complete, contiguous idx1 for a single movi list.
// Unknown layouts keep the original frame requirement.
async function aviCounts(input: FileHandle, bytes: number, streams: Stream[], signal: AbortSignal) {
  const buf = Buffer.alloc(65536)
  let movie = 0,
    end = 0
  for (let pos = 12; pos + 8 <= bytes; ) {
    signal.throwIfAborted()
    const { bytesRead: n } = await input.read(buf, 0, 12, pos)
    if (n < 8) return
    const kind = buf.toString('latin1', 0, 4),
      size = buf.readUInt32LE(4)
    const start = pos + 8
    pos = start + size + (size & 1)
    if (pos > bytes) return
    if (kind === 'LIST' && size >= 4 && n === 12 && buf.toString('latin1', 8, 12) === 'movi') {
      if (movie) return
      movie = start
      end = start + size
    }
    if (kind !== 'idx1') continue
    if (!movie || pos !== bytes || size % 16) return
    const counts = new Map<number, { slots: number; frames: number }>()
    let next = movie + 4
    for (let p = start; p < pos; ) {
      signal.throwIfAborted()
      const length = Math.min(buf.length, pos - p)
      if ((await input.read(buf, 0, length, p)).bytesRead !== length) return
      p += length
      for (let i = 0; i < length; i += 16) {
        if (movie + buf.readUInt32LE(i + 8) !== next) return
        const payload = buf.readUInt32LE(i + 12)
        next += 8 + payload + (payload & 1)
        const match = /^(\d\d)d[bc]$/.exec(buf.toString('latin1', i, i + 4))
        if (!match) continue
        const index = Number(match[1])
        const count = counts.get(index) ?? { slots: 0, frames: 0 }
        count.slots++
        if (payload) count.frames++
        counts.set(index, count)
      }
    }
    if (next !== end) return
    for (const stream of streams) {
      const count = counts.get(stream.index)
      if (
        stream.kind === 'video' &&
        count &&
        count.frames > 0 &&
        count.frames < count.slots &&
        stream.declaredFrames === String(count.slots)
      ) {
        stream.aviTimingSlots = stream.declaredFrames
        stream.declaredFrames = String(count.frames)
      }
    }
  }
}

// Frame counts cannot expose a cut made after the last media packet.
// Walk only the outer boxes/chunks, seeking over the payloads.
export async function containerBoundary(
  path: string,
  bytes: number,
  kind: NonNullable<Inspection['containerIntegrity']>,
  streams: Stream[],
  signal: AbortSignal
) {
  const input = await open(path, 'r')
  const header = Buffer.alloc(16)
  try {
    for (let pos = 0; pos < bytes; ) {
      signal.throwIfAborted()
      const { bytesRead: n } = await input.read(header, 0, header.length, pos)
      if (n < 8) return false
      if (kind === 'AVI_RIFF') {
        // OpenDML may continue in additional RIFF/AVIX chunks.
        if (pos === 0 && header.toString('latin1', 0, 4) !== 'RIFF') return false
        const length = header.readUInt32LE(4)
        if (header.toString('latin1', 0, 4) === 'RIFF' && length < 4) return false
        if (pos === 0 && length + 8 === bytes) await aviCounts(input, bytes, streams, signal)
        pos += 8 + length + (length & 1)
      } else {
        const size = header.readUInt32BE()
        if (size === 0) return true // Last box extends to EOF.
        if (size === 1 && n < 16) return false
        const length = size === 1 ? Number(header.readBigUInt64BE(8)) : size
        if (!Number.isSafeInteger(length) || length < (size === 1 ? 16 : 8)) return false
        pos += length
      }
      if (pos > bytes) return false
    }
    return bytes > 0
  } finally {
    await input.close()
  }
}
