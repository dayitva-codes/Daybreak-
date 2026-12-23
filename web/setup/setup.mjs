import {buildWorkflow,project} from './workflow.mjs'
import {revision} from './version.mjs'
const $ = id=>document.getElementById(id)
$('form').querySelector('button').disabled=false
let blob
let base
function editor(){
  const branch=$('branch').value.trim()
  const valid=branch.split('/').every(s=>/^[a-z0-9_-][a-z0-9._-]*$/i.test(s) && !s.includes('..'))
  $('create').hidden=!valid
  $('branch').setCustomValidity(valid?'':'Enter a valid branch name')
  if (!valid) return $('branch').reportValidity()
  const link=new URL(base+'/new/'+branch)
  link.searchParams.set('filename','.github/workflows/daybreak.yml')
  link.searchParams.set('value',$('yaml').textContent)
  $('create').href=link.href
}
$('standalone-workflow').addEventListener('change', () => {
  $('external-daybreak-fields').hidden = $('standalone-workflow').checked
})
$('branch').addEventListener('input',editor)
$('form').addEventListener('input',()=>{
  $('info').hidden=false
  $('ready').hidden=true
  $('error').textContent=''
})
$('form').addEventListener('submit',event=>{
  event.preventDefault()
  try{
    const name=project($('repo').value)
    const repoShort=name.split('/')[1]
    const limit=Number($('limit').value)
    const nightly=$('daily').checked
    const source=$('source').value.trim()
    if (source && source.toLowerCase() === repoShort.toLowerCase()) {
      throw Error(`"${source}" looks like your repository name. Leave "Subfolder inside repo" blank to scan the whole repo, or enter a real subfolder like src or app.`)
    }
    const stack=$('stack').value
    const standaloneWorkflow=$('standalone-workflow').checked
    const daybreakRepo=$('daybreak-repo').value.trim() || 'Prince2347X/daybreak'
    const daybreakRef=$('daybreak-ref').value.trim()
    const privateDaybreak=!standaloneWorkflow && $('private-daybreak').checked
    const yaml=buildWorkflow({
      revision,
      source,
      limit,
      nightly,
      sonar:$('sonar').value,
      daybreakRepo,
      daybreakRef,
      privateDaybreak,
      stack,
      standaloneWorkflow
    })
    base='https://github.com/'+name
    $('name').textContent=name
    $('plan').textContent=(nightly?'Daily and manual':'Manual only')+' · Up to '+limit+' comparisons · '+stack+' · '+(source||'Entire repository')
    $('token-note').hidden=!privateDaybreak
    $('token-repo').textContent=project(daybreakRepo)
    $('actions').href=base+'/actions'
    $('yaml').textContent=yaml
    $('copy').textContent='Copy YAML'
    if (blob) URL.revokeObjectURL(blob)
    blob=URL.createObjectURL(new Blob([yaml],{type:'text/yaml'}))
    $('download').href=blob
    $('info').hidden=true
    $('ready').hidden=false
    editor()
    $('ready').focus({preventScroll:true})
    $('ready').scrollIntoView({block:'nearest'})
  }catch(error){$('error').textContent=error.message}
})
$('copy').onclick=async()=>{
  try{await navigator.clipboard.writeText($('yaml').textContent);$('copy').textContent='Copied'}
  catch{$('copy').textContent='Use Download file'}
}
