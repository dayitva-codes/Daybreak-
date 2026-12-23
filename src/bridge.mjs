import { scriptedModel } from '@future-agi/omega-core/testing'
import { runRule, inDomain } from './lab.mjs'

export function witness(item) {
  const literals = item.original.flat(Infinity).filter(Number.isFinite)
  const values = [...new Set([0,1,2,7,31,500,1000,...literals])]
  for (const x of values) for (const y of values) {
    const args = [x,y].slice(0,item.parameters.length)
    if (!inDomain(item,args)) continue
    const expected = runRule(item,'original',args)
    if (runRule(item,'mutant',args)!==expected) return {args,expected}
  }
  return item.baseline[0]
}

export function rehearsal(item) {
  return {
    model:scriptedModel({id:'rehearsal',turns:['Exercise equality and rounding boundaries.','Scripted rehearsal. Inspect the measured results below.']}),
    writeTest:async()=>witness(item),
    gate:async()=>({status:'UNKNOWN',reason:'Offline rehearsal'})
  }
}

export function formula(expr,params) {
  if (!Array.isArray(expr)) return String(expr)
  const [op,...rest] = expr
  if (op==='arg') return params[rest[0]].name
  const terms = rest.map(x=>formula(x,params))
  return /^[a-z]/.test(op) ? op+'('+terms.join(', ')+')' : '('+terms.join(' '+op+' ')+')'
}

export function summarize({item,probe,advice,candidate,proof,brief,gate}) {
  const evaluate = (version,args)=>runRule(item,version,args)
  const existing = item.baseline.find(v=>evaluate('mutant',v.args)!==v.expected)
  const test = existing || candidate
  const valid = test && inDomain(item,test.args)
  const before = valid && evaluate('original',test.args)
  const after = valid && evaluate('mutant',test.args)
  const killed = valid && before===test.expected && before!==after
  const evidence = valid ? 'Input ['+test.args.join(', ')+'] | expected '+test.expected+' | original '+before+' | mutant '+after : 'No valid test'
  const change = [item.original,item.mutant].map(x=>formula(x,item.parameters)).join(' → ')
  return {id:item.id,title:item.title,change,advice,brief,gate,candidate:existing?null:candidate,
    status:probe.status==='killed'?'caught':killed && proof.status==='verified-kill'?'protected':'review',proof:evidence,details:{probe,proof}}
}
