import type { FileHandle } from 'node:fs/promises'
import { imageGeometry } from './orientation.js'
import { progressive } from './progressive.js'

type Table = Map<number, number>
type Tables = Map<number, Table>
const parsedMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd, 0xe0, 0xe1])

// A standalone JPEG cannot borrow quantization tables from an earlier
// frame. Tables can be grouped, or defined between component scans.
function readQuantizers(data: Buffer, defined: Set<number>) {
  for (let p = 0; p < data.length; ) {
    const spec = data[p++]!
    const id = spec & 15,
      width = 1 + (spec >> 4)
    if (id > 3 || width > 2 || p + 64 * width > data.length) return false
    for (let k = 0; k < 64; k++, p += width) if (data.readUIntBE(p, width) === 0) return false
    defined.add(id)
  }
  return true
}

// DHT lists symbol counts by code length, then symbols in canonical order.
// Prefix each code with a sentinel bit so leading zeroes remain significant.
function readTables(data: Buffer, tables: Tables) {
  for (let p = 0; p < data.length; ) {
    if (p + 17 > data.length) return false
    const id = data[p++]!
    if ((id & 0xec) !== 0) return false // DC or AC, table 0 to 3.
    const table: Table = new Map()
    let code = 1,
      value = p + 16
    for (let bits = 1; bits <= 16; bits++) {
      code *= 2
      const count = data[p++]!
      // A JPEG code cannot consist entirely of ones (alignment padding).
      if (code + count >= 2 ** (bits + 1) || value + count > data.length) return false
      for (let n = 0; n < count; n++) {
        // Both supported scan types use 8-bit samples. Validate the whole
        // definition, including symbols that this picture never selects.
        const symbol = data[value++]!
        if (id < 16 ? symbol > 11 : (symbol & 15) > 10) return false
        table.set(code++, symbol)
      }
    }
    if (!table.size || table.size > 256) return false
    tables.set(id, table)
    p = value
  }
  return true
}

// Baseline JPEG decoders can recover the last pixels using bits beyond
// the end of the scan. Count blocks without reconstructing any pixels.
function baseline(frame: Buffer, scan: Buffer, tables: Tables, interval: number, seen: Set<number>) {
  const parts = new Map<number, { h: number; v: number }>()
  if (frame.length !== 6 + 3 * frame[5]! || scan.length !== 4 + 2 * scan[0]!) return null
  if (frame[0] !== 8 || scan[0]! < 1 || scan[0]! > 4 || scan.readUIntBE(scan.length - 3, 3) !== 0x003f00)
    return null
  const width = frame.readUInt16BE(3),
    height = frame.readUInt16BE(1)
  let maxH = 0,
    maxV = 0
  for (let i = 6; i < frame.length; i += 3) {
    const h = frame[i + 1]! >> 4,
      v = frame[i + 1]! & 15
    if (!h || !v || h > 4 || v > 4) return null
    parts.set(frame[i]!, { h, v })
    maxH = Math.max(maxH, h)
    maxV = Math.max(maxV, v)
  }
  // In a non-interleaved scan each MCU contains just one block.
  const single = scan[0] === 1
  const blocks: { dc: Table; ac: Table }[] = []
  let columns = width,
    rows = height
  for (let i = 1; i < scan.length - 3; i += 2) {
    const part = parts.get(scan[i]!),
      id = scan[i + 1]!
    const dc = tables.get(id >> 4),
      ac = tables.get(16 + (id & 15))
    if (!part || !dc || !ac || seen.has(scan[i]!)) return null
    seen.add(scan[i]!)
    if (single) {
      columns *= part.h
      rows *= part.v
    }
    for (let n = single ? 1 : part.h * part.v; n > 0; n--) blocks.push({ dc, ac })
  }
  if (!blocks.length || !width || !height) return null
  const total = Math.ceil(columns / (8 * maxH)) * Math.ceil(rows / (8 * maxV)) * blocks.length
  const perRestart = interval * blocks.length
  let stop = perRestart ? Math.min(total, perRestart) : total
  let block = 0,
    coefficient = 0,
    code = 1,
    amplitudeBits = 0,
    restart = 0
  const atStop = () => block === stop && amplitudeBits === 0
  return {
    complete: () => atStop() && stop === total,
    restart(marker: number) {
      if (!atStop() || stop === total || marker !== 0xd0 + (restart % 8)) return false
      restart++
      stop = Math.min(stop + perRestart, total)
      return true
    },
    feed(byte: number) {
      if (atStop()) return false
      for (let bit = 7; bit >= 0; bit--) {
        if (atStop()) break // alignment bits before a marker
        if (amplitudeBits) {
          amplitudeBits--
          continue
        }
        const pair = blocks[block % blocks.length]!
        code = 2 * code + ((byte >> bit) & 1)
        const value = (coefficient ? pair.ac : pair.dc).get(code)
        if (value === undefined) {
          if (code >= 65536) return false
          continue
        }
        code = 1
        if (coefficient === 0) {
          if (value > 11) return false
          amplitudeBits = value
          coefficient = 1
        } else if (value === 0) {
          coefficient = 64 // end of block
        } else {
          amplitudeBits = value & 15
          if (amplitudeBits > 10 || (!amplitudeBits && value !== 0xf0)) return false
          coefficient += (value >> 4) + 1
        }
        if (coefficient > 64) return false
        if (coefficient === 64) {
          block++
          coefficient = 0
        }
      }
      return true
    },
  }
}

// Track segment lengths so a thumbnail inside APP1 is not mistaken for
// a second image. Validate all scans before accepting the first true EOI.
export async function jpeg(
  input: FileHandle,
  bytes: number,
  signal: AbortSignal,
  geometry = imageGeometry(null)
) {
  const tables: Tables = new Map()
  const defined = new Set<number>()
  const quantizers = new Map<number, number>()
  const seen = new Set<number>()
  let progression: ReturnType<typeof progressive> = null
  let frame: Buffer | undefined,
    counter: ReturnType<typeof baseline> = null
  let interval = 0,
    scanning = false,
    sawScan = false
  let position = 0,
    marker = 0,
    length = 0,
    remaining = 0
  let segment: Buffer | undefined
  let state: 'start' | 'soi' | 'body' | 'marker' | 'high' | 'low' = 'start'
  // The parser returns at EOI, before a stream would reach EOF. Keep the
  // handle with imageBoundary so it can await close on every return path.
  const chunk = Buffer.alloc(65536)
  while (position < bytes) {
    signal.throwIfAborted()
    const { bytesRead } = await input.read(chunk, 0, Math.min(chunk.length, bytes - position), position)
    if (!bytesRead) return false
    for (const byte of chunk.subarray(0, bytesRead)) {
      position++
      if (remaining) {
        if (segment) segment[segment.length - remaining] = byte
        if (--remaining || !segment) continue
        if (marker === 0xe0 && segment.toString('latin1', 0, 5) === 'JFIF\0') {
          geometry.density(
            !sawScan && segment.length >= 14 && segment[7]! <= 2
              ? [segment.readUInt16BE(8), segment.readUInt16BE(10)]
              : null
          )
        }
        if (marker === 0xe1 && segment.toString('latin1', 0, 4) === 'Exif') {
          // A reader may already have chosen the orientation at the first scan.
          geometry.exif(!sawScan && segment[4] === 0 && segment[5] === 0 ? segment.subarray(6) : null)
        }
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          if (frame || sawScan || progression) return false
          if (segment.length !== 6 + 3 * segment[5]!) return false
          for (let p = 6; p < segment.length; p += 3) {
            if (quantizers.has(segment[p]!)) return false
            quantizers.set(segment[p]!, segment[p + 2]!)
          }
          if (marker !== 0xc2) frame = segment
          else {
            progression = progressive(segment)
            if (!progression) return false
          }
        }
        if (marker === 0xc4 && !readTables(segment, tables)) return false
        if (marker === 0xdb && !readQuantizers(segment, defined)) return false
        if (marker === 0xdd) {
          if (segment.length !== 2) return false
          interval = segment.readUInt16BE()
        }
        if (marker === 0xda) {
          if (segment.length !== 4 + 2 * segment[0]!) return false
          for (let i = 1; i < segment.length - 3; i += 2) {
            const id = quantizers.get(segment[i]!)
            if (id === undefined || !defined.has(id)) return false
          }
          if (frame) {
            counter = baseline(frame, segment, tables, interval, seen)
          } else if (progression) counter = progression.scan(segment, tables, interval)
          if (!counter) return false
          scanning = sawScan = true
        }
        continue
      }
      switch (state) {
        case 'start':
          if (byte !== 0xff) return false
          state = 'soi'
          break
        case 'soi':
          if (byte !== 0xd8) return false
          state = 'body'
          break
        case 'body':
          if (byte === 0xff) state = 'marker'
          else if (!scanning || (counter && !counter.feed(byte))) return false
          break
        case 'marker':
          if (byte === 0xff) break
          if (byte === 0 || (byte >= 0xd0 && byte <= 0xd7)) {
            if (!scanning) return false
            if (counter && !(byte === 0 ? counter.feed(0xff) : counter.restart(byte))) return false
            state = 'body'
            break
          }
          if (counter && !counter.complete()) return false
          counter = null
          scanning = false
          if (byte === 0xd9)
            return (
              sawScan &&
              position === bytes &&
              (frame ? seen.size === frame[5] : progression?.complete() === true)
            )
          // Only APPn and COM may be skipped without interpreting the
          // segment. Don't treat unknown coding markers as metadata.
          if (!(byte >= 0xe0 && byte <= 0xef) && byte !== 0xfe && !parsedMarkers.has(byte)) return false
          marker = byte
          state = 'high'
          break
        case 'high':
          length = byte * 256
          state = 'low'
          break
        case 'low':
          remaining = length + byte - 2
          if (remaining < 0 || position + remaining > bytes) return false
          segment = parsedMarkers.has(marker) ? Buffer.alloc(remaining) : undefined
          if (segment && !remaining && marker !== 0xe0) return false
          state = 'body'
          break
      }
    }
  }
  return false
}
