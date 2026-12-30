import { types } from 'node:util'
import { check } from './check.js'
import {
  decodeOutcome, dimension, hasContext, imagePixelAspect, index, pairStreams, positive, record, seconds, text
} from './evidence.js'
import { hash, imageDisplayVersion, inspector, isHash, streamClock, toolBinding, videoDisplayVersion, type Inspection, type Stream } from './model.js'

export { imagePixelAspect }
export const evidenceContract = 'MediaEvidence/v1'

export interface EvidenceRequest {
  role: 'VIDEO' | 'COVER'
  primary: number
  /** The selected file identity. Pin the original context as well when reusing a cached report. */
  expected: { sha256: string; byteLength: number; configDigest?: string; toolchainDigest?: string }
}

export interface EvidenceResult {
  state: 'ALLOW' | 'BLOCK' | 'UNRESOLVED'
  issues: { code: string; path: string; state?: 'BLOCK' | 'UNRESOLVED' }[]
}

function unresolved(path: string, code: string): EvidenceResult {
  return { state: 'UNRESOLVED', issues: [{ path, code, state: 'UNRESOLVED' }] }
}

// The wire format is ordinary JSON. Never invoke getters while checking a
// candidate. Keep a depth bound, since even a complete report is shallow.
function data(v: unknown, depth = 0, missing?: (field: string) => void): boolean {
  if (v === null || typeof v === 'boolean' || Number.isSafeInteger(v)) return true
  if (typeof v === 'string') return v.isWellFormed()
  if (typeof v !== 'object' || depth > 5 || types.isProxy(v)) return false
  const proto = Object.getPrototypeOf(v)
  if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false
  const keys = Reflect.ownKeys(v)
  if (Array.isArray(v) && keys.length !== v.length + 1) return false
  return keys.every((key, i) => {
    if (typeof key !== 'string' || !key.isWellFormed()) return false
    if (Array.isArray(v)) {
      if (key === 'length') return i === v.length
      if (key !== String(i)) return false
    }
    const d = Object.getOwnPropertyDescriptor(v, key)
    if (!d?.enumerable || !('value' in d)) return false
    if (d.value === undefined && missing) {
      missing(key)
      return false
    }
    return data(d.value, depth + 1, missing)
  })
}

function only(obj: unknown, keys: string) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const names = keys.split(' ')
  return Object.keys(obj).every((name) => names.includes(name))
}

// Check the closed shape separately from current algorithm compatibility.
// The optional diagnostics map is the sole open namespace in this contract.
function known(r: Inspection) {
  const duration = (v: unknown) => v == null || only(v, 'numerator denominator unit source')
  return (
    only(r,
      'schema inspector status reason inputSha256 byteLength configDigest toolchainDigest tools mode ' +
      'sampleMs inventoryComplete streamInventory checkedStreams containerDuration format imageIntegrity ' +
      'imageCheckVersion imageAspectChecked imageDisplayVersion videoDisplayVersion webpLosslessPayload containerIntegrity ' +
      'audioSignal diagnostics'
    ) &&
    (r.tools === undefined || only(r.tools, 'ffprobe ffmpeg magick binding')) &&
    duration(r.containerDuration) &&
    (r.diagnostics === undefined ||
      (record(r.diagnostics) && Object.values(r.diagnostics).every((v) => typeof v === 'string'))) &&
    Array.isArray(r.streamInventory) &&
    r.streamInventory.every((s) =>
      only(s,
        'index kind attached default codec language width height displayWidth displayHeight displayTransformVerified ' +
        'geometryFrames rotation pixelAspect timeBase startPts streamDuration declaredFrames aviTimingSlots'
      ) &&
      duration(s.streamDuration)
    ) &&
    Array.isArray(r.checkedStreams) &&
    r.checkedStreams.every((c) =>
      only(c, 'index mode status frames reason exitCode range') &&
      (c.range == null || only(c.range, 'start end timeBase'))
    )
  )
}

/** Closed wire fields only. Historical reads may lack current delivery facts. */
export function isEvidenceEnvelope(report: unknown): boolean {
  return data(report) && known(report as Inspection)
}

function metadata(s: Stream) {
  return (
    typeof s.default === 'boolean' &&
    (s.codec === null || text(s.codec)) &&
    (s.language === null || text(s.language)) &&
    (s.timeBase === null || !!streamClock(s.timeBase)) &&
    (s.startPts === null || (typeof s.startPts === 'string' && /^-?\d{1,30}$/.test(s.startPts))) &&
    (s.streamDuration === null || !!seconds(s.streamDuration, s)) &&
    (s.pixelAspect === null || (text(s.pixelAspect) && /^\d+:\d+$/.test(s.pixelAspect))) &&
    (s.width === null || positive(s.width)) &&
    (s.height === null || positive(s.height))
  )
}

// Verified but unknown axes remain unknown. Only check measurements that
// the producer actually claims. No inference from encoded size alone.
function display(s: Stream) {
  if (s.displayTransformVerified !== undefined && s.displayTransformVerified !== true) return false
  if (s.rotation === null) return s.displayWidth === null && s.displayHeight === null
  return (
    s.displayTransformVerified === true &&
    [0, 90, 180, 270].includes(s.rotation) &&
    (s.displayWidth === null || (positive(s.displayWidth) && dimension(s, true, 'DISPLAY') === s.displayWidth)) &&
    (s.displayHeight === null || (positive(s.displayHeight) && dimension(s, false, 'DISPLAY') === s.displayHeight))
  )
}

const noTools = hash(null)
const recheck = new Map([
  ['imageCheckVersion', 'IMAGE_RECHECK_REQUIRED'],
  ['imageIntegrity', 'IMAGE_RECHECK_REQUIRED'],
  ['imageAspectChecked', 'IMAGE_ASPECT_RECHECK_REQUIRED'],
  ['imageDisplayVersion', 'IMAGE_DISPLAY_RECHECK_REQUIRED'],
  ['videoDisplayVersion', 'FRAME_GEOMETRY_RECHECK_REQUIRED'],
  ['geometryFrames', 'FRAME_GEOMETRY_RECHECK_REQUIRED'],
  ['displayTransformVerified', 'DISPLAY_CONFLICT'],
])

// Damage can be observed before full coverage. A failed probe has no
// inventory; a per-stream decoder failure must identify the affected row.
function damageObserved(r: Inspection) {
  if (
    r.status !== 'INVALID' || !['PROBE', 'SAMPLE', 'FULL'].includes(r.mode) ||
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

/**
 * Check an independently bound, trusted Inspection/v1 before consuming
 * delivery facts. Pure and synchronous. No file access or decoder invocation.
 * This cannot authenticate the producer or observe changes to the file.
 */
export function validateEvidence(report: unknown, opts: EvidenceRequest): EvidenceResult {
  if (!data(opts) || !only(opts, 'role primary expected')) return unresolved('expected', 'BINDING')
  const { role, primary, expected } = opts
  if (!['VIDEO', 'COVER'].includes(role)) return unresolved('role', 'BINDING')
  if (!index(primary)) return unresolved('primary', 'BINDING')
  if (!only(expected, 'sha256 byteLength configDigest toolchainDigest')) return unresolved('expected', 'BINDING')
  if (!isHash(expected.sha256)) return unresolved('expected.sha256', 'BINDING')
  if (!positive(expected.byteLength)) return unresolved('expected.byteLength', 'BINDING')

  let field = 'report'
  if (!data(report, 0, (name) => { field = name }))
    return unresolved(field, recheck.get(field) ?? 'INVALID_REPORT')
  const r = report as Inspection
  if (!known(r)) return unresolved('report', 'UNKNOWN_FIELD')
  const result = check(r, { role, primary, expected })
  if (result.state === 'UNRESOLVED') return { state: result.state, issues: result.issues }
  if (r.inspector !== inspector) return unresolved('inspector', 'INSPECTOR_RECHECK_REQUIRED')
  if (r.audioSignal !== 'UNKNOWN' || (r.containerDuration !== null && !seconds(r.containerDuration)))
    return unresolved('report', 'CONFLICTING_REPORT')
  if (!hasContext(r)) return unresolved('report', 'CONTEXT_MISMATCH')
  for (const key of ['configDigest', 'toolchainDigest'] as const) {
    if (r[key] === noTools || (expected[key] !== undefined && expected[key] !== r[key]))
      return unresolved(key, 'CONTEXT_MISMATCH')
  }
  if (r.tools.binding !== toolBinding(r)) return unresolved('tools.binding', 'CONTEXT_MISMATCH')
  if (result.state === 'BLOCK') {
    if (!damageObserved(r)) return unresolved('reason', 'CONFLICTING_REPORT')
    return { state: result.state, issues: result.issues }
  }

  if (role === 'VIDEO' && r.videoDisplayVersion !== videoDisplayVersion(r.format))
    return unresolved('videoDisplayVersion', 'FRAME_GEOMETRY_RECHECK_REQUIRED')
  if (role === 'COVER') {
    if (r.imageAspectChecked !== true) return unresolved('imageAspectChecked', 'IMAGE_ASPECT_RECHECK_REQUIRED')
    if (r.imageDisplayVersion !== imageDisplayVersion)
      return unresolved('imageDisplayVersion', 'IMAGE_DISPLAY_RECHECK_REQUIRED')
  }
  const frames = new Map(r.checkedStreams.map((c) => [c.index, c.frames]))
  for (const [i, s] of r.streamInventory.entries()) {
    const path = 'streamInventory[' + i + ']'
    if (!metadata(s)) return unresolved(path, 'CONFLICTING_REPORT')
    if (role === 'COVER' && s.pixelAspect !== null && imagePixelAspect(s.pixelAspect) === null)
      return unresolved(path + '.pixelAspect', 'CONFLICTING_REPORT')
    if (!display(s)) return unresolved(path, 'DISPLAY_CONFLICT')
    if (role === 'VIDEO' && s.kind === 'video') {
      if (s.geometryFrames !== frames.get(s.index))
        return unresolved(path + '.geometryFrames', 'FRAME_GEOMETRY_RECHECK_REQUIRED')
    } else if (s.geometryFrames !== undefined) return unresolved(path + '.geometryFrames', 'CONFLICTING_REPORT')
  }
  return { state: 'ALLOW', issues: [] }
}
