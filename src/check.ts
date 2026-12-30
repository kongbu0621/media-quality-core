import { imageDisplayVersion, imageSpec, isHash, videoDisplayVersion, videoSpec } from './model.js'
import type { Inspection } from './model.js'
import { coverage, decodeOutcome, dimension, fraction, hasContext, index, pairStreams, positive, record, seconds, text } from './evidence.js'

export interface Constraints {
  expected?: { sha256: string; byteLength: number }
  /** Optional intended use. A complete video is not a single-frame cover. */
  role?: 'VIDEO' | 'COVER'
  /** Exact indices the caller intends to deliver. Defaults to every stream. */
  indices?: number[]
  primary?: number
  requireAudio?: boolean
  maxWidth?: number
  maxHeight?: number
  geometry?: 'DISPLAY' | 'ENCODED'
  /** Inclusive upper bound, in seconds. */
  duration?: { basis: 'PRIMARY_VIDEO' | 'CONTAINER'; numerator: string; denominator: string }
}

const keys: readonly string[] = [
  'expected',
  'role',
  'indices',
  'primary',
  'requireAudio',
  'maxWidth',
  'maxHeight',
  'geometry',
  'duration',
] satisfies (keyof Constraints)[]

function webpVerified(r: Inspection) {
  const payload = r.webpLosslessPayload
  return payload === 'NONE' || ((payload === 'VP8L' || payload === 'ALPH') && text(r.tools?.magick))
}

function bindingError(r: Inspection, c: Constraints) {
  if (!record(r)) return 'report'
  if (r.schema !== 'Inspection/v1') return 'schema'
  if (!isHash(r.inputSha256)) return 'inputSha256'
  if (r.byteLength === null || !index(r.byteLength)) return 'byteLength'
  const { expected } = c
  if (expected === undefined) return null
  if (!record(expected)) return 'expected'
  if (!isHash(expected.sha256)) return 'expected.sha256'
  if (!index(expected.byteLength)) return 'expected.byteLength'
  if (r.inputSha256 !== expected.sha256) return 'inputSha256'
  return r.byteLength === expected.byteLength ? null : 'byteLength'
}

// Damage can be observed before full coverage. A failed probe has no
// inventory; a per-stream decoder failure must identify the affected row.
function damageObserved(r: Inspection) {
  if (
    !Array.isArray(r.streamInventory) || !Array.isArray(r.checkedStreams) ||
    !['PROBE', 'SAMPLE', 'FULL'].includes(r.mode) ||
    (r.mode === 'SAMPLE' ? !positive(r.sampleMs) : r.sampleMs !== null)
  ) return false
  if (r.reason === 'PROBE_ERROR')
    return r.inventoryComplete === false && !r.streamInventory.length && !r.checkedStreams.length
  if (r.mode === 'PROBE' || r.inventoryComplete !== true || !r.checkedStreams.length) return false
  // Damage may be known before every stream completes, but the row that
  // witnessed it still needs a unique source and a coherent decode record.
  const { inventory, checks, invalid, duplicate } = pairStreams(r.streamInventory, r.checkedStreams)
  if (invalid || duplicate.size) return false
  let attempted = false
  let failed = false
  for (const [i, c] of checks) {
    const stream = inventory.get(i)!
    if (c.mode !== r.mode) return false
    const outcome = decodeOutcome(stream, c, r)
    if (!outcome || (stream.geometryFrames !== undefined && stream.geometryFrames !== c.frames)) return false
    if (outcome !== 'NOT_STARTED') attempted = true
    if (outcome === 'INVALID') failed = true
  }
  // A legacy report-level DECODE still needs an attempted decode.
  return r.reason === 'DECODE' ? attempted : r.reason === 'DECODE_ERROR' && failed
}

export function check(r: Inspection, c: Constraints = {}) {
  const issues: { path: string; code: string; state: 'BLOCK' | 'UNRESOLVED' }[] = []
  function issue(path: string, code: string, block = false) {
    issues.push({ path, code, state: block ? 'BLOCK' : 'UNRESOLVED' })
  }
  if (
    !record(c) ||
    !Object.keys(c).every((k) => keys.includes(k)) ||
    (c.role !== undefined && !['VIDEO', 'COVER'].includes(c.role)) ||
    (c.geometry !== undefined && !['DISPLAY', 'ENCODED'].includes(c.geometry)) ||
    (c.requireAudio !== undefined && typeof c.requireAudio !== 'boolean')
  ) {
    issue('constraints', 'INVALID_CONSTRAINTS')
    if (!record(c)) c = {}
  }
  const indices = c.indices
  const validIndices =
    indices === undefined ||
    (Array.isArray(indices) &&
      indices.length > 0 &&
      [...indices].every(index) &&
      new Set(indices).size === indices.length)
  if (!validIndices) issue('indices', 'INVALID_INDICES')
  const streams = Array.isArray(r?.streamInventory) ? r.streamInventory : []
  const rows = Array.isArray(r?.checkedStreams) ? r.checkedStreams : []
  const { complete, extra, unknown, missing, uncovered } = coverage(r, validIndices ? indices : undefined)

  const binding = bindingError(r, c)
  if (binding) issue(binding, 'BINDING')
  // A cancelled scan or failed final read never establishes that the file
  // still matches the snapshot. Preserve its observations as diagnostics.
  const usable =
    !binding && r.status !== 'CANCELLED' && !['ABORTED', 'INPUT_CHANGED', 'READ_FAILED'].includes(r.reason)
  if (usable && r.status === 'INVALID' && !damageObserved(r)) {
    issue('reason', 'CONFLICTING_REPORT')
    return { state: 'UNRESOLVED', issues, extra, unknown, missing, uncovered } as const
  }
  if (r?.status !== 'COMPLETE' || r.mode !== 'FULL' || r.inventoryComplete !== true)
    issue(
      'status',
      r?.status === 'COMPLETE' ? 'NOT_FULL' : text(r?.reason) ? r.reason : 'INVALID_REPORT',
      usable && r.status === 'INVALID'
    )
  if (!complete) issue('streamInventory', 'STREAM_SET')
  if (
    r?.status === 'COMPLETE' &&
    r.mode === 'FULL' &&
    (!positive(r.byteLength) ||
      !hasContext(r) ||
      r.reason !== 'REQUEST_COVERED' ||
      r.sampleMs !== null)
  )
    issue('report', 'CONFLICTING_REPORT')

  if (usable) {
    const video = streams.filter((s) => s?.kind === 'video' && s.attached === false)
    const spec = imageSpec(r.format)
    const container = videoSpec(r.format)
    if (r.videoDisplayVersion !== undefined && videoDisplayVersion(r.format) === undefined)
      issue('videoDisplayVersion', 'CONFLICTING_REPORT')
    if (spec?.codec !== 'webp' && r.webpLosslessPayload !== undefined) issue('format', 'CONFLICTING_REPORT')
    if (container?.integrity !== 'AVI_RIFF' && streams.some((s) => s?.aviTimingSlots !== undefined))
      issue('streamInventory', 'CONFLICTING_REPORT')
    if (spec) {
      if (r.containerIntegrity !== undefined) issue('format', 'UNEXPECTED_MEDIA')
      const image = video[0]
      if (
        streams.length !== 1 ||
        !image ||
        image.codec !== spec.codec ||
        !positive(image.width) ||
        !positive(image.height) ||
        rows.length !== 1 ||
        rows[0]?.frames !== 1
      )
        issue('format', 'SINGLE_IMAGE_UNVERIFIED')
      else if (
        r.status === 'COMPLETE' &&
        r.mode === 'FULL' &&
        (r.imageIntegrity !== spec.integrity ||
          r.imageCheckVersion !== spec.version ||
          (spec.codec === 'webp' && !webpVerified(r)))
      )
        issue('imageIntegrity', 'IMAGE_RECHECK_REQUIRED')
      if (c.role === 'VIDEO') issue('format', 'UNEXPECTED_MEDIA')
    } else if (
      c.role === 'COVER' ||
      r.imageIntegrity !== undefined ||
      r.imageCheckVersion !== undefined ||
      r.imageAspectChecked !== undefined ||
      r.imageDisplayVersion !== undefined ||
      !container ||
      !video.length
    )
      issue('format', 'UNEXPECTED_MEDIA')
    else {
      if (streams.some((s) => s?.attached === true)) issue('streamInventory', 'ATTACHED_PICTURE')
      if (r.status === 'COMPLETE' && r.mode === 'FULL' && r.containerIntegrity !== container.integrity)
        issue('containerIntegrity', 'CONTAINER_RECHECK_REQUIRED')
    }
  }

  // Apply delivery limits only to a fully covered, current report. Once
  // admitted, measurements remain independent (e.g. width vs height).
  if (!issues.length) {
    if (c.requireAudio === true && !streams.some((s) => s.kind === 'audio'))
      issue('streamInventory', 'AUDIO_MISSING', true)
    const selected = streams.filter((s) => s?.index === c.primary)
    const primary =
      c.primary !== undefined &&
      index(c.primary) &&
      selected.length === 1 &&
      selected[0]?.kind === 'video' &&
      selected[0].attached === false
        ? selected[0]
        : undefined
    if (c.primary !== undefined && !primary) issue('primary', 'VIDEO_MISSING')
    const needsRecheck =
      primary &&
      videoSpec(r.format) &&
      primary.geometryFrames !== rows.find((row) => row.index === primary.index)?.frames
    const staleDisplay =
      primary && c.geometry === 'DISPLAY' && r.videoDisplayVersion !== videoDisplayVersion(r.format)
    if (staleDisplay && (c.maxWidth !== undefined || c.maxHeight !== undefined))
      issue('videoDisplayVersion', 'FRAME_GEOMETRY_RECHECK_REQUIRED')
    for (const [key, limit] of [
      ['Width', c.maxWidth],
      ['Height', c.maxHeight],
    ] as const) {
      if (limit === undefined || staleDisplay) continue
      if (needsRecheck) {
        issue(key, 'FRAME_GEOMETRY_RECHECK_REQUIRED')
        continue
      }
      if (primary && c.geometry === 'DISPLAY' && imageSpec(r.format)) {
        if (r.imageAspectChecked !== true) {
          issue(key, 'IMAGE_ASPECT_RECHECK_REQUIRED')
          continue
        }
        if (r.imageDisplayVersion !== imageDisplayVersion) {
          issue(key, 'IMAGE_DISPLAY_RECHECK_REQUIRED')
          continue
        }
      }
      const n = dimension(primary, key === 'Width', c.geometry)
      if (n === null || !positive(n) || !positive(limit)) issue(key, 'DIMENSION_UNKNOWN')
      else if (n > limit) issue(key, 'TOO_LARGE', true)
    }
    if (c.duration !== undefined) {
      const limit = c.duration
      const measured =
        limit?.basis === 'CONTAINER'
          ? seconds(r.containerDuration)
          : limit?.basis === 'PRIMARY_VIDEO' && primary
            ? seconds(primary.streamDuration, primary)
            : null
      if (
        !measured ||
        !fraction(limit) ||
        !Object.keys(limit).every((k) => ['basis', 'numerator', 'denominator'].includes(k))
      )
        issue('duration', 'TIME_UNKNOWN')
      else if (
        BigInt(measured.numerator) * BigInt(limit.denominator) >
        BigInt(limit.numerator) * BigInt(measured.denominator)
      )
        issue('duration', 'TOO_LONG', true)
    }
  }
  return {
    state: issues.some((i) => i.state === 'BLOCK') ? 'BLOCK' : issues.length ? 'UNRESOLVED' : 'ALLOW',
    issues,
    extra,
    unknown,
    missing,
    uncovered,
  } as const
}
