import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve, delimiter } from 'node:path'
import { homedir } from 'node:os'
import { baseUrl, resolveModelConfig } from './services.mjs'

export function configure() {
  const env = process.env
  const resolved = resolveModelConfig(env)
  if (resolved.key && resolved.model) {
    env.OPENAI_API_KEY ||= resolved.key
    env.OPENAI_MODEL ||= resolved.model
  }
  const normalizedUrl = baseUrl(resolved.base || env.OPENAI_BASE_URL)
  env.OPENAI_BASE_URL = normalizedUrl
  env.PATH += delimiter + join(homedir(), '.local', 'bin')
  env.SONAR_PROJECT_KEY ||= 'Prince2347X_daybreak'
  env.TIRION_HOME = resolve('runs', 'tirion')
  const dir = join(env.TIRION_HOME, 'config')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'user-settings.toml'), `[provider_profiles.openai_compatible]
base_url = ${JSON.stringify(normalizedUrl)}
[provider_profiles.openai_compatible.authentication.primary]
source = "environment"
name = "OPENAI_API_KEY"
[model_profiles.daybreak]
provider_profile = "openai_compatible"
base_model = ${JSON.stringify(env.OPENAI_MODEL || '')}
[roles]
build = "daybreak"
`, { mode: 0o600 })
}
