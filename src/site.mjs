import {cpSync, mkdirSync, readFileSync, writeFileSync, renameSync, mkdtempSync, existsSync, rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {gitEnv, gitExecutable} from './git.mjs'
import {standalone} from './standalone.mjs'

const revision = execFileSync(gitExecutable(),['rev-parse','HEAD'],{encoding:'utf8',env:gitEnv()}).trim()
mkdirSync('runs',{recursive:true})
const out = mkdtempSync('runs/site-')
const state = JSON.parse(readFileSync('demo/report.json','utf8'))
state.voice.audio = 'data:audio/mpeg;base64,' + readFileSync('demo/brief.mp3').toString('base64')
const icons = '<link rel="icon" href="/favicon.ico" sizes="64x64"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">'
const withIcons = html => html.replace('</title>', '</title>\n'+icons)
const demo = standalone(state)
  .replace('https://daybreak-nightshift.pages.dev/setup/','/setup/')
  .replace('<footer class="foot">','<footer class="foot"><p>TeamX · Night Shift 2026 · <a href="https://github.com/Prince2347X/daybreak">View source on GitHub</a></p>')
writeFileSync(out+'/index.html',withIcons(demo))
mkdirSync(out+'/setup')
for(const file of ['favicon.svg','favicon.ico','apple-touch-icon.png','setup/setup.css','setup/hills.jpg','setup/workflow.mjs','setup/setup.mjs']){
  cpSync('web/'+file,out+'/'+file)
}
writeFileSync(out+'/setup/index.html',withIcons(readFileSync('web/setup/index.html','utf8')))
writeFileSync(out+'/setup/version.mjs','export const revision = '+JSON.stringify(revision)+'\n')
writeFileSync(out+'/_headers','/*\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n/setup/*.mjs\n  Content-Type: text/javascript; charset=utf-8\n')
const previous = out + '-previous'
if (existsSync('runs/pages')) renameSync('runs/pages', previous)
renameSync(out, 'runs/pages')
rmSync(previous, { recursive: true, force: true })
