import type { FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflate } from 'node:zlib'
import type { ImageGeometry } from './orientation.js'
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

function predictor(filter: number, a: number, b: number, c: number) {
  if (filter === 0) return 0
  if (filter === 1) return a
  if (filter === 2) return b
  if (filter === 3) return (a + b) >>> 1
  const pa = Math.abs(b - c),
    pb = Math.abs(a - c),
    pc = Math.abs(a + b - c - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

// A filter byte starts every row, including each nonempty Adam7 pass.
// For indexed images with a partial palette we must undo the byte filter
// before checking the indices. Keep just one row and ignore unused low bits.
function raster(header: Buffer, palette: number) {
  const w = header.readUInt32BE(),
    h = header.readUInt32BE(4),
    depth = header[8]!,
    type = header[9]!
  const bits = depth * channels[type]!
  const checkIndex = type === 3 && palette < 2 ** depth
  const layout = (header[12] ? passes : plain).flatMap(([x, y, dx, dy]) => {
    if (x >= w || y >= h) return []
    const pixels = Math.ceil((w - x) / dx)
    return [{ pixels, bytes: Math.ceil((pixels * bits) / 8), rows: Math.ceil((h - y) / dy) }]
  })
  let line: Buffer | undefined
  let filter = -1,
    column = 0,
    upperLeft = 0
  return {
    complete: () => !layout.length,
    feed(data: Buffer) {
      for (let i = 0; i < data.length; ) {
        const pass = layout[0]
        if (!pass) return false
        if (filter === -1) {
          filter = data[i++]!
          if (filter > 4) return false
          if (checkIndex) line ??= Buffer.alloc(pass.bytes)
        }
        const count = Math.min(data.length - i, pass.bytes - column)
        if (line)
          for (let j = 0; j < count; j++) {
            const pos = column + j,
              up = line[pos]!,
              left = pos ? line[pos - 1]! : 0
            const value = (data[i + j]! + predictor(filter, left, up, upperLeft)) & 255
            line[pos] = value
            upperLeft = up
            for (let bit = 0; bit < 8 && pos * 8 + bit < pass.pixels * depth; bit += depth) {
              const index = (value >>> (8 - bit - depth)) & ((1 << depth) - 1)
              if (index >= palette) return false
            }
          }
        column += count
        i += count
        if (column === pass.bytes) {
          filter = -1
          column = upperLeft = 0
          if (--pass.rows === 0) {
            layout.shift()
            line = undefined
          }
        }
      }
      return true
    },
  }
}

// The PNG decoder can emit the full picture before the zlib trailer. Stream
// consecutive IDAT payloads through one inflater, checking both ends.
export async function png(
  input: FileHandle,
  row: Stream,
  bytes: number,
  signal: AbortSignal,
  geometry: ImageGeometry
) {
  let pixels: ReturnType<typeof raster> | undefined
  let compressed = 0,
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
      palette = 0,
      transparent = false
    let info: Buffer | undefined
    for (let pos = 8; pos + 12 <= bytes; ) {
      const header = await read(pos, 8),
        length = header.readUInt32BE()
      const name = header.toString('latin1', 4, 8),
        end = pos + 8 + length
      if (length > 0x7fffffff || end + 4 > bytes || !/^[a-zA-Z]{4}$/.test(name)) return
      if ((pos === 8) !== (name === 'IHDR')) return
      if (started && name !== 'IDAT') closed = true
      if (name === 'IHDR') {
        if (length !== 13) return
        info = await read(pos + 8, 13)
        const depth = info[8]!,
          type = info[9]!
        if (
          info.readUInt32BE() !== row.width ||
          info.readUInt32BE(4) !== row.height ||
          info[10] ||
          info[11] ||
          info[12]! > 1 ||
          !channels[type]
        )
          return
        const valid = type === 3 ? [1, 2, 4, 8] : type === 0 ? [1, 2, 4, 8, 16] : [8, 16]
        if (!valid.includes(depth)) return
      } else if (!info) return
      else if (name === 'IDAT') {
        if (closed || (info[9] === 3 && !palette)) return
        pixels ??= raster(info, palette)
        started = true
      } else if (name === 'PLTE') {
        if (
          palette ||
          transparent ||
          started ||
          !length ||
          length > 768 ||
          length % 3 ||
          info[9] === 0 ||
          info[9] === 4
        )
          return
        palette = length / 3
        if (info[9] === 3 && palette > 2 ** info[8]!) return
      } else if (name === 'tRNS') {
        if (transparent || started) return
        const type = info[9]
        if (type === 3) {
          if (!palette || length > palette) return
        } else if (type === 0 || type === 2) {
          if (length !== 2 * channels[type]!) return
          // tRNS uses 16-bit storage even for 1/2/4/8-bit samples.
          const key = await read(pos + 8, length)
          for (let i = 0; i < length; i += 2) if (key.readUInt16BE(i) >= 2 ** info[8]!) return
        } else return
        transparent = true
      } else if (name === 'IEND') {
        if (length || !compressed || end + 4 !== bytes) return
      } else if (name === 'pHYs') {
        const physical = !started && length === 9 ? await read(pos + 8, 9) : null
        geometry.density(
          physical && physical[8]! <= 1 ? [physical.readUInt32BE(0), physical.readUInt32BE(4)] : null
        )
      } else if (name === 'eXIf') {
        // eXIf contains bare TIFF. A reader may ignore a chunk after IDAT.
        geometry.exif(!started && length <= 65536 ? await read(pos + 8, length) : null)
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
          if (!pixels?.feed(chunk)) throw Error('BAD_RASTER')
        }
      },
      { signal }
    )
    return finished && pixels?.complete() === true && inflate.bytesWritten === compressed
  } catch (error) {
    if (signal.aborted) throw error
    return false
  }
}
