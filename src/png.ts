import type { FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflate } from 'node:zlib'
import type { Stream } from './model.js'

// Start coordinates and strides in the seven Adam7 passes.
const passes = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const
const plain = [[0, 0, 1, 1]] as const
const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

function rasterSize(header: Buffer, row: Stream) {
  const w = header.readUInt32BE(),
    h = header.readUInt32BE(4)
  if (w !== row.width || h !== row.height || header[10] || header[11] || header[12]! > 1) return 0
  const bits = header[8]! * (channels[header[9]!] ?? 0)
  if (!bits) return 0
  let size = 0
  for (const [x, y, dx, dy] of header[12] ? passes : plain) {
    if (x < w && y < h)
      size += Math.ceil((h - y) / dy) * (1 + Math.ceil((Math.ceil((w - x) / dx) * bits) / 8))
  }
  return Number.isSafeInteger(size) ? size : 0
}

// The PNG decoder can emit the full picture before the zlib trailer. Stream
// consecutive IDAT payloads through one inflater, checking both ends.
export async function png(
  input: FileHandle,
  row: Stream,
  bytes: number,
  signal: AbortSignal,
  exif: (data: Buffer | null) => void
) {
  let expected = 0,
    compressed = 0,
    actual = 0,
    finished = false
  async function read(pos: number, n: number) {
    signal.throwIfAborted()
    const buf = Buffer.alloc(n)
    if ((await input.read(buf, 0, n, pos)).bytesRead !== n) throw Error('SHORT_CHUNK')
    return buf
  }
  async function* data() {
    if ((await read(0, 8)).toString('hex') !== '89504e470d0a1a0a') return
    let started = false,
      closed = false,
      palette = false,
      indexed = false
    for (let pos = 8; pos + 12 <= bytes; ) {
      const header = await read(pos, 8),
        length = header.readUInt32BE()
      const name = header.toString('latin1', 4, 8),
        end = pos + 8 + length
      if (end + 4 > bytes || !/^[a-zA-Z]{4}$/.test(name)) return
      if ((pos === 8) !== (name === 'IHDR')) return
      if (started && name !== 'IDAT') closed = true
      if (name === 'IHDR') {
        if (length !== 13) return
        const info = await read(pos + 8, 13)
        expected = rasterSize(info, row)
        if (!expected) return
        indexed = info[9] === 3
      } else if (name === 'IDAT') {
        if (closed || (indexed && !palette)) return
        started = true
      } else if (name === 'PLTE') {
        if (palette || started || !length || length > 768 || length % 3) return
        palette = true
      } else if (name === 'IEND') {
        if (length || !compressed || end + 4 !== bytes) return
      } else if (name === 'eXIf') {
        exif(length <= 65536 ? await read(pos + 8, length) : null)
      } else if (['acTL', 'fcTL', 'fdAT'].includes(name) || /^[A-Z]/.test(name)) return
      let crc = crc32(header.subarray(4))
      for (let p = pos + 8; p < end; ) {
        const chunk = await read(p, Math.min(65536, end - p))
        p += chunk.length
        crc = crc32(chunk, crc)
        if (name === 'IDAT') {
          compressed += chunk.length
          yield chunk
        }
      }
      if (crc !== (await read(end, 4)).readUInt32BE()) return
      pos = end + 4
      if (name === 'IEND') {
        finished = true
        return
      }
    }
  }
  const inflate = createInflate()
  try {
    await pipeline(
      data(),
      inflate,
      async (output) => {
        for await (const chunk of output) {
          actual += chunk.length
          if (actual > expected) throw Error('EXTRA_ROWS')
        }
      },
      { signal }
    )
    return finished && actual === expected && inflate.bytesWritten === compressed
  } catch (error) {
    if (signal.aborted) throw error
    return false
  }
}
