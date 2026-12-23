import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep
} from '@future-agi/omega-core'
import { replaceFile } from './edition.mjs'
import { inDomain, runRule } from './lab.mjs'

const format = 1
const repeats = 3
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const isResult = value => typeof value === 'boolean' || Number.isFinite(value)
const plain = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))

function store(path, key, data) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify({ key, data, checksum: hash(data) }), { flag: 'wx', mode: 0o600 })
    replaceFile(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function load(path, key) {
  let bytes
  try { bytes = readFileSync(path, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  const saved = JSON.parse(bytes)
  if (saved?.key !== key || saved.data === undefined || saved.checksum !== hash(saved.data)) {
    throw new Error(`Invalid or mismatched Daybreak state: ${path}`)
  }
  return saved.data
}

function normalizeCandidate(item, answer) {
  if (!plain(answer) || Reflect.ownKeys(answer).length !== 2) return null
  const args = Object.getOwnPropertyDescriptor(answer, 'args')?.value
  const expected = Object.getOwnPropertyDescriptor(answer, 'expected')?.value
  if (!Array.isArray(args) || args.length !== item.parameters.length || !isResult(expected)) return null
  // Read only indexed data properties; reject holes and accessors without calling them.
  const vector = item.parameters.map((_, i) => Object.getOwnPropertyDescriptor(args, i)?.value)
  return inDomain(item, vector)
    ? { args: vector.map(n => n === 0 ? 0 : n), expected: expected === 0 ? 0 : expected }
    : null
}

function probeCase(item) {
  if (!item.baseline.length) throw new Error('a case must have at least one baseline vector')
  const vectors = item.baseline.map(vector => {
    const { args, expected } = normalizeCandidate(item, vector) ?? {}
    if (!args) throw new Error('invalid baseline vector')
    return { args, expected, original: runRule(item, 'original', args), mutant: runRule(item, 'mutant', args) }
  })
  const status = vectors.some(row => row.original !== row.expected) ? 'invalid-baseline'
    : vectors.some(row => row.mutant !== row.expected) ? 'killed' : 'survived'
  return { status, vectors }
}

function verify(item, probe, candidate) {
  if (probe.status !== 'survived') return { status: 'not-needed', trials: [] }
  if (!candidate) return { status: 'invalid-candidate', trials: [] }
  const { args, expected } = candidate
  const trials = Array.from({ length: repeats }, () => ({
    original: runRule(item, 'original', args), mutant: runRule(item, 'mutant', args)
  }))
  const status = trials.some(row => row.original !== expected) ? 'original-mismatch'
    : trials.some(row => row.mutant !== trials[0].mutant) ? 'unstable'
    : trials.every(row => row.mutant !== expected) ? 'verified-kill' : 'mutant-survived'
  return { status, trials }
}

const nodes = ['input', 'probe', 'scout', 'propose', 'verify', 'editor', 'gate', 'final']
const content = id => `{{nodes.${id}.content}}`

/**
 * Run one declarative lab item with an Omega model provider (`id` and `generate`).
 * `dir` belongs exclusively to this case/model and must have only one caller at a time.
 * `writeTest(item, advice)` is async and returns only {args, expected}; it runs only for
 * survivors. `gate()` is async and returns a JSON object with a nonempty string `status`.
 * `log(event)` is an optional synchronous observer of step, handoff, checkpoint and recovery
 * events. Step events have `step`; handoffs have `from` and `to`; all events have `itemId`.
 *
 * Returns JSON {item, probe, advice, candidate, proof, brief, gate}. Advice and brief are
 * descriptive strings, not verdicts. Candidate is null if skipped or rejected. Probe status
 * is killed, survived, or invalid-baseline. Proof status is not-needed, invalid-candidate,
 * original-mismatch, unstable, verified-kill, or mutant-survived. Only verified-kill proves
 * a new regression; gate status is reported independently.
 *
 * Checkpoints resume at Omega's last successful boundary; a finished run returns its saved
 * result. A saved candidate (including null for rejection) survives a crash before the next
 * checkpoint. An integration interrupted before its result is persisted can be called again.
 */
export async function runCase({ dir, item, model, writeTest, gate, log = () => {} }) {
  item = JSON.parse(JSON.stringify(item))
  const key = hash({ format, model: model.id, item })
  mkdirSync(dir, { recursive: true })
  const checkpointPath = join(dir, 'checkpoint.json')
  const candidatePath = join(dir, 'candidate.json')
  const emit = (kind, details = {}) => log({ kind, itemId: item.id, ...details })
  const checkpoint = load(checkpointPath, key)
  if (checkpoint) {
    emit('workflow.recovered', { phase: checkpoint.phase, next: [...checkpoint.nextNodeIds] })
    if (checkpoint.phase === 'finished') return checkpoint.state.nodes.final
  }

  const tools = new ToolRegistry()
  const register = (name, description, inputSchema, execute) =>
    tools.register(tool({ name, description, inputSchema, execute }))
  register('probe', 'Run all baseline vectors on both versions.', {}, () => probeCase(item))
  register('propose', 'Request a numeric regression vector for a survivor.', { probe: 'object', advice: 'string' },
    async ({ probe, advice }) => {
      if (probe.status !== 'survived') return { candidate: null }
      const saved = load(candidatePath, key)
      if (saved !== undefined) {
        emit('candidate.recovered', { step: 'propose' })
        return { candidate: saved }
      }
      const candidate = normalizeCandidate(item, await writeTest(structuredClone(item), advice))
      store(candidatePath, key, candidate)
      return { candidate }
    })
  register('verify', 'Check original and mutant against the proposed vector three times.',
    { probe: 'object', proposal: 'object' },
    ({ probe, proposal }) => verify(item, probe, normalizeCandidate(item, proposal.candidate)))
  register('gate', 'Read independent quality gate metadata and assemble the case result.',
    { probe: 'object', advice: 'string', proposal: 'object', proof: 'object', brief: 'string' },
    async ({ probe, advice, proposal, proof, brief }) => {
      const state = await gate()
      if (!plain(state) || typeof state.status !== 'string' || !state.status.trim()) {
        throw new TypeError('gate must return a JSON object with a nonempty status')
      }
      const gateResult = JSON.parse(JSON.stringify(state))
      if (!plain(gateResult) || gateResult.status !== state.status) throw new TypeError('invalid JSON gate result')
      return { item, probe, advice, candidate: proposal.candidate, proof, brief, gate: gateResult }
    })

  const scout = {
    id: 'scout', name: 'Scout', model: model.id, tools: [],
    instructions: 'Interpret the baseline evidence and suggest an in-domain boundary if the mutant survived. Do not claim unverified kills.'
  }
  const editor = {
    id: 'editor', name: 'Editor', model: model.id, tools: [],
    instructions: 'Write a short case brief and recommend a next action using the evidence only. A verified kill supports adding a regression; an existing kill needs no new test. Do not infer the independent quality gate.'
  }
  const workflow = defineWorkflow({ id: 'daybreak-case', name: 'Daybreak case', steps: [
    inputStep(),
    toolStep('probe', 'probe', { arguments: {} }),
    agentStep('scout', scout, { input: `Rule: {{input}}\nBaseline: ${content('probe')}` }),
    toolStep('propose', 'propose', { arguments: { probe: content('probe'), advice: content('scout') } }),
    toolStep('verify', 'verify', { arguments: { probe: content('probe'), proposal: content('propose') } }),
    agentStep('editor', editor, { input: `Rule: {{input.title}}\nBaseline: ${content('probe')}\nProposal: ${content('propose')}\nProof: ${content('verify')}` }),
    toolStep('gate', 'gate', { arguments: {
      probe: content('probe'), advice: content('scout'), proposal: content('propose'), proof: content('verify'), brief: content('editor')
    } }),
    outputStep('final', { inputFrom: 'nodes.gate.content' })
  ] }).workflow
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) }),
    agents: [scout, editor],
    onEvent(event) {
      if (event.kind === 'workflow.checkpointed') {
        const saved = event.checkpoint
        // Do not advance durable state past a failed node; a new invocation can retry it.
        if (saved.state.steps.some(step => step.status !== 'succeeded' || step.toolResult?.ok === false)) return
        store(checkpointPath, key, saved)
        emit(event.kind, { phase: saved.phase, superstep: saved.superstep, next: [...saved.nextNodeIds] })
      } else if (event.kind === 'workflow.step.started' || event.kind === 'workflow.step.finished') {
        const step = event.nodeId ?? event.step?.nodeId
        const previous = nodes[nodes.indexOf(step) - 1]
        if (event.kind === 'workflow.step.started' && previous) emit('workflow.handoff', { from: previous, to: step })
        emit(event.kind, { step })
      }
    }
  })
  const result = checkpoint
    ? await runner.resume(workflow, { input: item }, { checkpoint })
    : await runner.run(workflow, { input: item })
  if (result.status !== 'succeeded' || !result.output?.gate) {
    const failed = result.steps.find(step => step.status === 'failed' || step.toolResult?.ok === false)
    throw new Error(`Daybreak workflow ${result.status}${failed ? ` at ${failed.nodeId}` : ''}`)
  }
  return result.output
}
