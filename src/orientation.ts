// Only IFD0 describes the original image. The thumbnail's orientation is
// independent. Never infer an exact quarter turn from a reflection or a
// malformed/ambiguous tag. Keep encoded dimensions usable in those cases.
// The container reader supplies a bare TIFF directory or null when its
// location or envelope prevents a reliable interpretation.
function readOrientation(t: Buffer | null) {
  if (!t || t.length < 8) return null
  const order = t.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return null
  const u16 = (pos: number) => (order === 'II' ? t.readUInt16LE(pos) : t.readUInt16BE(pos))
  const u32 = (pos: number) => (order === 'II' ? t.readUInt32LE(pos) : t.readUInt32BE(pos))
  const start = u32(4)
  if (u16(2) !== 42 || start < 8 || start + 2 > t.length) return null
  const end = start + 2 + 12 * u16(start)
  // The four-byte link is part of IFD0. Never follow it into the thumbnail.
  if (end + 4 > t.length) return null
  let result: number | undefined
  for (let pos = start + 2; pos < end; pos += 12) {
    if (u16(pos) !== 0x112) continue
    if (result !== undefined || u16(pos + 2) !== 3 || u32(pos + 4) !== 1) return null
    result = u16(pos + 8)
  }
  switch (result) {
    case undefined:
      return undefined
    case 1:
      return 0
    case 3:
      return 180
    case 6:
      return 270
    case 8:
      return 90
    default:
      return null
  }
}

// ffprobe may reduce 72:72 to 1:1 while framecrc keeps 72/72.
// Densities can be 32-bit values, so compare without floating-point rounding.
export function agreesWithAspect(probed: string | null, pair: [number, number] | null | undefined) {
  const ratio = /^([1-9]\d{0,9}):([1-9]\d{0,9})$/.exec(probed ?? '')
  if (!pair || !pair[0] || !pair[1] || !ratio) return false
  return BigInt(pair[0]) * BigInt(ratio[2]!) === BigInt(pair[1]) * BigInt(ratio[1]!)
}

export type ImageGeometry = ReturnType<typeof imageGeometry>

export function imageGeometry(streamAngle: number | null) {
  let density: [number, number] | null | undefined
  let angle: number | null | undefined
  let seenExif = false
  return {
    exif(tiff: Buffer | null) {
      // Readers may choose different records, including one with no tag.
      angle = seenExif ? null : readOrientation(tiff)
      seenExif = true
    },
    // Multiple density records are ambiguous even if the decoder picks
    // just one. Missing optional metadata does not invent an aspect.
    density(value: [number, number] | null) {
      density = density === undefined ? value : null
    },
    aspect(probed: string | null) {
      return density === undefined || agreesWithAspect(probed, density) ? probed : null
    },
    rotation() {
      if (angle === undefined) return streamAngle
      return streamAngle === 0 || streamAngle === angle ? angle : null
    },
  }
}
