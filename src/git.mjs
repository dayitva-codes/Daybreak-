import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

let cachedGit

/** Resolve the git executable path across POSIX and Windows without relying on an untrusted PATH lookup. */
export function gitExecutable() {
  if (cachedGit) return cachedGit
  if (process.platform !== 'win32') {
    cachedGit = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(existsSync) ?? '/usr/bin/git'
    return cachedGit
  }
  const candidates = [
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'cmd', 'git.exe'),
    ...(process.env.LocalAppData ? [join(process.env.LocalAppData, 'Programs', 'Git', 'cmd', 'git.exe')] : [])
  ]
  const located = candidates.find(existsSync) ?? execFileSync(
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'),
    ['git'],
    { encoding: 'utf8' }
  ).split(/\r?\n/).find(Boolean)?.trim()
  if (!located) throw new Error('git executable not found')
  cachedGit = located
  return cachedGit
}

/** Return a minimal safe environment for invoking git. */
export function gitEnv() {
  return process.platform === 'win32'
    ? { SystemRoot: process.env.SystemRoot || 'C:\\Windows' }
    : { PATH: '/usr/bin:/bin' }
}
