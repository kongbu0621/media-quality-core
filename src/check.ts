import { isHash } from './model.js'
import type { Inspection } from './model.js'

export interface Constraints {
  expected?: { sha256: string; byteLength: number }
  /** Exact indices the caller intends to deliver. Defaults to every stream. */
  indices?: number[]
  primary?: number
  requireAudio?: boolean
  maxWidth?: number
  maxHeight?: number
  geometry?: 'DISPLAY' | 'ENCODED'
  duration?: { basis: 'PRIMARY_VIDEO' | 'CONTAINER'; numerator: string; denominator: string }
}

export function check(r: Inspection, c: Constraints = {}) {
  const issues: { path: string; code: string; state: 'BLOCK' | 'UNRESOLVED' }[] = []
  function issue(path: string, code: string, block = false) {
    issues.push({ path, code, state: block ? 'BLOCK' : 'UNRESOLVED' })
  }
  if (
    !isHash(r.inputSha256) ||
    !Number.isSafeInteger(r.byteLength) ||
    (r.byteLength ?? 0) <= 0 ||
    (c.expected && (r.inputSha256 !== c.expected.sha256 || r.byteLength !== c.expected.byteLength))
  )
    issue('inputSha256', 'BINDING')
  if (r.schema !== 'Inspection/v1' || r.status !== 'COMPLETE' || r.mode !== 'FULL' || !r.inventoryComplete)
    issue('status', r.status === 'COMPLETE' ? 'NOT_FULL' : r.reason, r.status === 'INVALID')
  const actual = r.streamInventory.map((s) => s.index)
  const wanted = c.indices ?? actual
  const extra = actual.filter((i) => !wanted.includes(i))
  const unknown = r.streamInventory.filter((s) => s.kind === 'unknown').map((s) => s.index)
  const missing = wanted.filter((i) => !actual.includes(i))
  const uncovered = actual.filter(
    (i) =>
      !r.checkedStreams.some(
        (s) =>
          s.index === i &&
          s.status === 'COMPLETE' &&
          s.mode === 'FULL' &&
          s.reason === 'EOF' &&
          s.frames > 0 &&
          s.exitCode === 0
      )
  )
  if (
    !actual.length ||
    extra.length ||
    missing.length ||
    unknown.length ||
    uncovered.length ||
    new Set(actual).size !== actual.length ||
    new Set(wanted).size !== wanted.length
  )
    issue('streamInventory', 'STREAM_SET')
  if (c.requireAudio && !r.streamInventory.some((s) => s.kind === 'audio'))
    issue('streamInventory', 'AUDIO_MISSING', r.inventoryComplete)
  const primary = r.streamInventory.find((s) => s.index === c.primary && s.kind === 'video' && !s.attached)
  if (c.primary !== undefined && !primary) issue('primary', 'VIDEO_MISSING')
  for (const [key, limit] of [
    ['Width', c.maxWidth],
    ['Height', c.maxHeight],
  ] as const) {
    if (limit === undefined) continue
    const n =
      c.geometry === 'DISPLAY'
        ? primary?.[('display' + key) as 'displayWidth' | 'displayHeight']
        : c.geometry === 'ENCODED'
          ? key === 'Width'
            ? primary?.width
            : primary?.height
          : null
    if (!n || !Number.isSafeInteger(limit) || limit < 0) issue(key, 'DIMENSION_UNKNOWN')
    else if (n > limit) issue(key, 'TOO_LARGE', true)
  }
  if (c.duration) {
    const limit = c.duration
    const measured =
      limit.basis === 'CONTAINER'
        ? r.containerDuration
        : limit.basis === 'PRIMARY_VIDEO'
          ? primary?.streamDuration
          : null
    if (
      !measured ||
      measured.unit !== 's' ||
      ![limit, measured].every((t) => /^\d{1,64}$/.test(t.numerator) && /^[1-9]\d{0,63}$/.test(t.denominator))
    )
      issue('duration', 'TIME_UNKNOWN')
    else if (
      BigInt(measured.numerator) * BigInt(limit.denominator) >
      BigInt(limit.numerator) * BigInt(measured.denominator)
    )
      issue('duration', 'TOO_LONG', true)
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
