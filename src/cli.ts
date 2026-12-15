#!/usr/bin/env node
import { inspect } from './index.js'

const [file, mode = 'FULL', ...rest] = process.argv.slice(2)
if (!file || rest.length || (mode !== 'FULL' && mode !== 'SAMPLE' && mode !== 'PROBE')) {
  console.error('Usage: media-inspect <local-file> [FULL|SAMPLE|PROBE]')
  process.exitCode = 2
} else {
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  const report = await inspect(file, { mode }, controller.signal)
  console.log(JSON.stringify(report))
  process.exitCode = report.status === 'COMPLETE' ? 0 : report.status === 'CANCELLED' ? 130 : 1
}
