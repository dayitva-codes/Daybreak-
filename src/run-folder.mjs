import { readdirSync } from 'node:fs'
import { join } from 'node:path'

export function runFolder(request) {
  const normalized = String(request ?? '').replaceAll('\\', '/')
  const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  const match = readdirSync('runs', { withFileTypes: true }).find(entry =>
    entry.isDirectory() && /^[a-z0-9_-]{1,64}$/i.test(entry.name) &&
    trimmed === 'runs/' + entry.name)
  if (!match) throw new Error('Expected a run folder under runs/')
  return join('runs', match.name)
}
