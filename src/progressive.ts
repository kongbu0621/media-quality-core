// Progressive JPEG transmits each coefficient band in one or more scans.
// Keep only the refinement level and the positions of non-zero coefficients.
// No sample values, pixel planes or whole compressed scans are retained.
type Table = Map<number, number>
type Reader<T> = Generator<number, T, number>
interface Component {
  h: number
  v: number
  levels: Int8Array
  masks: Map<number, Uint32Array>
}

function* symbol(table: Table): Reader<number> {
  let code = 1
  for (let i = 0; i < 16; i++) {
    code = 2 * code + (yield 1)
    const value = table.get(code)
    if (value !== undefined) return value
  }
  return -1
}

function* dcScan(count: number, blocks: Table[], refine: boolean): Reader<boolean> {
  for (let i = 0; i < count; i++)
    for (const table of blocks) {
      const size = refine ? 1 : yield* symbol(table)
      if (size < 0 || size > 11) return false
      if (size) yield size
    }
  return true
}

// Each AC scan covers a single component. An end-of-band run never crosses
// a restart boundary. Refinement still consumes bits for non-zero entries.
function* acScan(
  part: Component,
  table: Table,
  base: number,
  count: number,
  start: number,
  end: number,
  refine: boolean
): Reader<boolean> {
  let run = 0
  for (let block = base; block < base + count; block++) {
    const page = block >>> 10
    let mask = part.masks.get(page)
    const pos = (block & 1023) * 2
    let k = start
    while (!run && k <= end) {
      const rs = yield* symbol(table)
      if (rs < 0) return false
      let zeros = rs >> 4
      const bits = rs & 15
      if (!bits && zeros < 15) {
        run = (1 << zeros) + (zeros ? yield zeros : 0)
        if (run > base + count - block) return false
        break
      }
      if (bits > (refine ? 1 : 10)) return false
      if (bits) yield bits
      // Count only zero entries. F0 skips 16 zeros and creates no entry.
      for (; ; k++) {
        if (k > end) return false
        const word = pos + (k >>> 5),
          flag = 1 << (k & 31)
        if (refine && mask && mask[word]! & flag) {
          yield 1
          continue
        }
        if (zeros--) continue
        if (bits) {
          if (!mask) {
            mask = new Uint32Array(2048)
            part.masks.set(page, mask)
          }
          mask[word] = mask[word]! | flag
        }
        k++
        break
      }
    }
    if (run) {
      if (refine && mask) for (; k <= end; k++) if (mask[pos + (k >>> 5)]! & (1 << (k & 31))) yield 1
      run--
    }
  }
  return run === 0
}

// Drive the reader with unescaped entropy bytes. It may request bits across
// byte boundaries. A marker cannot supply bits to finish an incomplete scan.
function intervals(total: number, interval: number, read: (base: number, count: number) => Reader<boolean>) {
  const stride = interval || total
  let base = 0,
    number = 0,
    pending = 0,
    available = 0
  let reader = read(0, Math.min(stride, total)),
    next = reader.next()
  const complete = () => next.done === true && next.value === true
  return {
    complete: () => complete() && base + stride >= total,
    restart(marker: number) {
      if (!complete() || base + stride >= total || marker !== 0xd0 + (number++ % 8)) return false
      base += stride
      pending = available = 0
      reader = read(base, Math.min(stride, total - base))
      next = reader.next()
      return true
    },
    feed(byte: number) {
      if (next.done) return false
      pending = (pending << 8) | byte
      available += 8
      while (!next.done && available >= next.value) {
        available -= next.value
        next = reader.next(pending >>> available)
        pending &= (1 << available) - 1
      }
      return !next.done || next.value
    },
  }
}

export function progressive(frame: Buffer) {
  if (frame.length !== 6 + 3 * frame[5]! || frame[0] !== 8) return null
  const width = frame.readUInt16BE(3),
    height = frame.readUInt16BE(1)
  const parts = new Map<number, Component>()
  let maxH = 0,
    maxV = 0
  for (let i = 6; i < frame.length; i += 3) {
    const id = frame[i]!,
      h = frame[i + 1]! >> 4,
      v = frame[i + 1]! & 15
    if (parts.has(id) || !h || !v || h > 4 || v > 4) return null
    maxH = Math.max(maxH, h)
    maxV = Math.max(maxV, v)
    parts.set(id, { h, v, levels: new Int8Array(64).fill(-1), masks: new Map() })
  }
  if (!width || !height || !parts.size) return null
  return {
    complete: () => [...parts.values()].every((p) => p.levels.every((x) => x === 0)),
    scan(header: Buffer, tables: Map<number, Table>, interval: number) {
      const n = header[0]!
      if (!n || n > 4 || header.length !== 4 + 2 * n) return null
      const first = header[header.length - 3]!,
        last = header[header.length - 2]!
      const high = header[header.length - 1]! >> 4,
        low = header[header.length - 1]! & 15
      if (
        first > last ||
        last > 63 ||
        (first === 0 ? last !== 0 : n !== 1) ||
        low > 13 ||
        (high !== 0 && high !== low + 1)
      )
        return null
      const dc: Table[] = []
      for (let i = 0; i < n; i++) {
        const part = parts.get(header[1 + 2 * i]!),
          id = header[2 + 2 * i]!
        if (!part || (first > 0 && part.levels[0] === -1)) return null
        for (let k = first; k <= last; k++) {
          if (part.levels[k] !== (high === 0 ? -1 : high)) return null
          part.levels[k] = low
        }
        const table = tables.get(first === 0 ? id >> 4 : 16 + (id & 15))
        if (!table && (first !== 0 || !high)) return null
        const blocks = Math.ceil((width * part.h) / (8 * maxH)) * Math.ceil((height * part.v) / (8 * maxV))
        if (first)
          return intervals(blocks, interval, (base, count) =>
            acScan(part, table!, base, count, first, last, !!high)
          )
        if (n === 1) return intervals(blocks, interval, (_, count) => dcScan(count, [table!], !!high))
        for (let z = 0; z < part.h * part.v; z++) dc.push(table!)
      }
      const total = Math.ceil(width / (8 * maxH)) * Math.ceil(height / (8 * maxV))
      return intervals(total, interval, (_, count) => dcScan(count, dc, !!high))
    },
  }
}
