import { formula } from './bridge.mjs'
import { inDomain, runRule } from './lab.mjs'
import { findBoundaryWitness, gate, makeModel, redact, validateAnswer } from './services.mjs'

function extractJsonObject(text) {
  let body = String(text || '').trim()
  if (body.startsWith('```')) {
    body = body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  }
  try {
    return JSON.parse(body)
  } catch {
    const start = body.indexOf('{')
    const end = body.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try { return JSON.parse(body.slice(start, end + 1)) } catch {}
    }
    return null
  }
}

function probeFast(item) {
  const vectors = item.baseline.map(vector => ({
    args: vector.args,
    expected: vector.expected,
    original: runRule(item, 'original', vector.args),
    mutant: runRule(item, 'mutant', vector.args)
  }))
  const status = vectors.some(v => v.original !== v.expected) ? 'invalid-baseline'
    : vectors.some(v => v.mutant !== v.expected) ? 'killed' : 'survived'
  return { status, vectors }
}

function verifyFast(item, probe, candidate) {
  if (probe.status !== 'survived') return { status: 'not-needed', trials: [] }
  if (!candidate || !inDomain(item, candidate.args)) return { status: 'invalid-candidate', trials: [] }
  const trials = Array.from({ length: 3 }, () => ({
    original: runRule(item, 'original', candidate.args),
    mutant: runRule(item, 'mutant', candidate.args)
  }))
  const status = trials.some(t => t.original !== candidate.expected) ? 'original-mismatch'
    : trials.some(t => t.mutant !== trials[0].mutant) ? 'unstable'
    : trials.every(t => t.mutant !== candidate.expected) ? 'verified-kill' : 'mutant-survived'
  return { status, trials }
}

async function proposeWithModel(item, probe, model, env) {
  const origExpr = formula(item.original, item.parameters)
  const mutExpr = formula(item.mutant, item.parameters)
  const prompt = redact([
    'A mutation was applied to one SaaS billing rule, and the existing baseline tests missed it.',
    `Rule: ${item.title} (${item.id})`,
    `Parameters: ${JSON.stringify(item.parameters)}`,
    `Original rule: ${origExpr}`,
    `Mutant rule: ${mutExpr}`,
    `Baseline tests (both versions agreed on these): ${JSON.stringify(probe.vectors.map(v => ({ args: v.args, expected: v.expected })))}`,
    'Reply with ONLY a JSON object with keys:',
    '{"args": number[], "expected": number|boolean, "advice": string, "brief": string}',
    '- args: one integer input vector inside parameter bounds where Original != Mutant.',
    '- expected: exact return value of the ORIGINAL rule for args.',
    '- advice: 1 short sentence explaining why the baseline missed this boundary.',
    '- brief: 1 short sentence recommending the regression test.'
  ].join('\n'), env)

  const response = await model.generate({
    agent: {},
    messages: [
      { role: 'system', content: 'You are a precise mutation-testing assistant. Output valid JSON only.' },
      { role: 'user', content: prompt }
    ],
    tools: [],
    modalities: ['text'],
    temperature: 0,
    maxOutputTokens: 320
  })

  const parsed = extractJsonObject(response?.content)
  if (!parsed || typeof parsed !== 'object') return null
  try {
    const validated = validateAnswer({ args: parsed.args, expected: parsed.expected })
    if (!inDomain(item, validated.args)) return null
    const original = runRule(item, 'original', validated.args)
    const mutant = runRule(item, 'mutant', validated.args)
    if (original !== validated.expected || mutant === original) return null
    return {
      candidate: validated,
      advice: typeof parsed.advice === 'string' && parsed.advice.trim() ? parsed.advice.trim() : '',
      brief: typeof parsed.brief === 'string' && parsed.brief.trim() ? parsed.brief.trim() : '',
      source: 'ai'
    }
  } catch {
    return null
  }
}

/**
 * Evaluate one billing rule fast and safely:
 * - Baseline kills complete immediately with zero LLM round-trips.
 * - Survivors ask the direct LLM API once and automatically fall back to deterministic
 *   boundary witness search if the LLM rate-limits, times out, or misses the boundary.
 * - Every candidate is verified 3x through the deterministic allow-listed interpreter.
 */
export async function evaluateCaseFast({ item, model, gateResult, env = process.env }) {
  const probe = probeFast(item)
  const change = [item.original, item.mutant].map(expr => formula(expr, item.parameters)).join(' → ')

  if (probe.status === 'killed') {
    const existing = probe.vectors.find(v => v.mutant !== v.expected)
    const evidence = existing
      ? `Input [${existing.args.join(', ')}] | expected ${existing.expected} | original ${existing.original} | mutant ${existing.mutant}`
      : 'Existing baseline caught mutant'
    return {
      id: item.id,
      title: item.title,
      change,
      advice: 'Existing baseline coverage already distinguishes the original rule from the mutant.',
      brief: 'Already covered by baseline tests. No additional regression test needed.',
      gate: gateResult,
      candidate: null,
      status: 'caught',
      proof: evidence,
      details: { probe, proof: { status: 'not-needed', trials: [] } },
      source: 'baseline'
    }
  }

  let proposal = null
  if (model) {
    try {
      proposal = await proposeWithModel(item, probe, model, env)
    } catch {
      proposal = null
    }
  }

  if (!proposal) {
    const witness = findBoundaryWitness(item)
    if (witness) {
      proposal = {
        candidate: witness,
        advice: `Baseline inputs (${probe.vectors.map(v => `[${v.args.join(', ')}]`).join(', ')}) missed the boundary. Deterministic witness search located [${witness.args.join(', ')}].`,
        brief: `Add a regression test for input [${witness.args.join(', ')}] expecting ${witness.expected}.`,
        source: 'boundary-fallback'
      }
    }
  }

  const candidate = proposal?.candidate ?? null
  const proof = verifyFast(item, probe, candidate)
  const valid = candidate && inDomain(item, candidate.args)
  const before = valid ? runRule(item, 'original', candidate.args) : null
  const after = valid ? runRule(item, 'mutant', candidate.args) : null
  const killed = valid && proof.status === 'verified-kill'

  const evidence = valid
    ? `Input [${candidate.args.join(', ')}] | expected ${candidate.expected} | original ${before} | mutant ${after}`
    : 'No valid test'

  return {
    id: item.id,
    title: item.title,
    change,
    advice: proposal?.advice || 'Review the boundary conditions for this rule.',
    brief: proposal?.brief || (killed ? `Verified regression test at [${candidate.args.join(', ')}].` : 'Boundary remains unproven.'),
    gate: gateResult,
    candidate,
    status: killed ? 'protected' : 'review',
    proof: evidence,
    details: { probe, proof },
    source: proposal?.source || 'none'
  }
}

/**
 * Run a batch of lab items concurrently with zero subprocess spawns, clean progress callbacks,
 * and deterministic queue ordering for hash-chained event persistence.
 */
export async function runFastShift({
  queue,
  startIndex = 0,
  concurrency = 4,
  env = process.env,
  model = makeModel({ env, timeoutMs: 20_000, retries: 2 }),
  gateFn = () => gate({ env }),
  onStep = () => {},
  onRow = () => {}
}) {
  const gateResult = await gateFn()
  const batchSize = Math.max(1, Math.min(8, concurrency))

  for (let offset = startIndex; offset < queue.length; offset += batchSize) {
    const slice = queue.slice(offset, offset + batchSize)
    for (const item of slice) onStep(item.id, 'workflow.step.started probe')

    const results = await Promise.all(slice.map(async item => {
      onStep(item.id, 'workflow.step.started propose')
      const res = await evaluateCaseFast({ item, model, gateResult, env })
      onStep(item.id, 'workflow.step.started verify')
      return res
    }))

    for (const result of results) {
      const { source: _source, ...row } = result
      row.time = new Date().toISOString()
      onStep(row.id, 'workflow.step.started gate')
      onRow(row)
    }
  }
}
