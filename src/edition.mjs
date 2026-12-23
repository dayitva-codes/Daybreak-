import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'

const pause = new Int32Array(new SharedArrayBuffer(4))

/** Atomically move a temp file into place, retrying brief Windows file locks (e.g. AV/OneDrive). */
export function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        throw error
      }
      Atomics.wait(pause, 0, 0, 10 * (attempt + 1))
    }
  }
}

export function save(path, value) {
  writeFileSync(path + '.tmp', value)
  replaceFile(path + '.tmp', path)
}

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const now = () => new Date().toISOString()

export function verify(events) {
  let previous = '0'
  for (const {hash, ...event} of events) {
    if (previous !== event.previous || digest(event) !== hash) return false
    previous = hash
  }
  return true
}

export function edition(root, settings) {
  const folder = join(root, 'report')
  mkdirSync(folder, {recursive:true})
  const file = join(root, 'shift.json')
  const state = existsSync(file) ? JSON.parse(readFileSync(file)) :
    {...settings, started:now(), rows:[], events:[], finished:false}
  if (settings.signature !== state.signature || !verify(state.events)) {
    throw new Error('Run inputs or event chain changed. Choose a new SHIFT_ID.')
  }
  for (const name of ['index.html','style.css','queue.js','alerts.js','voice.js','report.js']) {
    copyFileSync(join('web',name),join(folder,name))
  }
  function publish() {
    state.updated = now()
    save(file, JSON.stringify(state,null,2))
    save(join(root,'events.jsonl'),state.events.map(e=>JSON.stringify(e)).join('\n')+'\n')
    save(join(folder,'data.js'),'window.SHIFT = '+JSON.stringify(state).replaceAll('<','\\u003c')+';\n')
  }
  function record(label, evidence = '') {
    const event = {time:now(), label, evidence, previous:state.events.at(-1)?.hash ?? '0'}
    state.events.push({...event,hash:digest(event)})
    console.log(event.time,label)
    publish()
  }
  return {state,record,publish}
}
