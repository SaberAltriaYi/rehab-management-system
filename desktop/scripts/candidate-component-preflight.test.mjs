import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { preflightFromManifest, validateCandidateManifest } from './candidate-component-preflight.mjs'

const cli=fileURLToPath(new URL('./check-runtime.mjs',import.meta.url))
const hash=s=>createHash('sha256').update(s).digest('hex')
const fixture=()=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'r41-component-sample-'))
  const artifacts=join(root,'artifacts'), owner=join(root,'owner')
  mkdirSync(artifacts);mkdirSync(owner)
  // Independently selected fixed sample expectations, NOT calculated from
  // the scanned candidate file. No real data, binaries or credentials.
  const entry=(name,text)=>({name,sha256:hash(text)})
  const manifest={schema:'rehab.r41-candidate-components/1',candidate:'SYNTHETIC-ONLY',
    source:{receipt:'synthetic-build-receipt',sha256:hash('synthetic receipt')},
    components:{
      core:{coverage:'candidate-jar',files:[entry('core-registration-v2.jar','core expected')]},
      hep:{coverage:'candidate-jar',files:[entry('hep-v2.jar','hep expected')]},
      motion:{coverage:'overlay-only',files:[entry('app.py','motion app expected'),entry('maintenance.py','motion policy expected')]},
      owner:{coverage:'startup-source-only',files:[entry('http.mjs','owner expected')]},
      staff:{coverage:'not-provided',files:[]}
    }}
  const path=join(root,'selected.json'), text=JSON.stringify(manifest)
  writeFileSync(path,text)
  writeFileSync(join(owner,'candidate-component-manifest.json'),text)
  writeFileSync(join(artifacts,'core-registration-v2.jar'),'core expected')
  writeFileSync(join(artifacts,'hep-v2.jar'),'hep expected')
  writeFileSync(join(artifacts,'app.py'),'motion app expected')
  writeFileSync(join(artifacts,'maintenance.py'),'motion policy expected')
  writeFileSync(join(owner,'http.mjs'),'owner expected')
  const check=()=>preflightFromManifest(path,artifacts,owner)
  const run=()=>{const p=spawnSync(process.execPath,[cli,'--candidate-components',path,artifacts,owner],{encoding:'utf8'});return {exit:p.status,result:JSON.parse(p.stdout)}}
  return {root,artifacts,owner,path,manifest,check,run,cleanup:()=>rmSync(root,{recursive:true,force:true})}
}
test('all selected sample files match, partial Owner and absent Staff still block completeness',()=>{
  const f=fixture()
  try{
    const {exit,result}=f.run()
    assert.equal(exit,2);assert.equal(result.exitCode,2)
    assert.equal(result.selectedFilesMatch,true)
    assert.equal(result.fullPackageReady,false);assert.equal(result.releaseAllowed,false)
    assert.deepEqual(result.components.map(c=>c.status),['MATCH','MATCH','OVERLAY_MATCH','PARTIAL_SOURCE_MATCH','R4.1 组件待提供'])
    assert.equal(result.ownerManifest.status,'MATCH')
    assert.equal(result.sourceVerification.status,'UNVERIFIED')
    assert.equal(result.sourceVerification.message,'来源未独立核验')
    assert.equal(result.sourceVerification.actualSha256,null)
  }finally{f.cleanup()}
})
test('wrong version identifies HEP independently and exits 1',()=>{
  const f=fixture()
  try{
    writeFileSync(join(f.artifacts,'hep-v2.jar'),'another build')
    const {exit,result}=f.run()
    const row=result.components.find(c=>c.component==='hep')
    assert.equal(exit,1);assert.equal(row.status,'FAILED')
    assert.equal(row.files[0].status,'MISMATCH')
    assert.equal(row.files[0].expectedSha256,hash('hep expected'))
    assert.equal(row.files[0].actualSha256,hash('another build'))
    assert.equal(result.selectedFilesMatch,false);assert.equal(result.fullPackageReady,false)
  }finally{f.cleanup()}
})
test('missing one Motion constituent is named and fails despite the other matching',()=>{
  const f=fixture()
  try{
    rmSync(join(f.artifacts,'maintenance.py'))
    const {exit,result}=f.run(),row=result.components.find(c=>c.component==='motion')
    assert.equal(exit,1);assert.equal(row.status,'MISSING')
    assert.deepEqual(row.files.map(x=>[x.file,x.status]),[['app.py','MATCH'],['maintenance.py','MISSING']])
  }finally{f.cleanup()}
})
test('missing Owner source and manifest never counts as package evidence',()=>{
  const f=fixture()
  try{
    rmSync(join(f.owner,'http.mjs'));rmSync(join(f.owner,'candidate-component-manifest.json'))
    const {exit,result}=f.run()
    assert.equal(exit,2);assert.equal(result.selectedFilesMatch,true)
    assert.equal(result.components.find(c=>c.component==='owner').status,'PARTIAL_SOURCE_UNVERIFIED')
    assert.equal(result.ownerManifest.status,'MISSING');assert.equal(result.fullPackageReady,false)
  }finally{f.cleanup()}
})
test('separate Owner staging manifest drift fails, even when business file bytes match',()=>{
  const f=fixture()
  try{
    const changed={...f.manifest,candidate:'OTHER-CANDIDATE'}
    writeFileSync(join(f.owner,'candidate-component-manifest.json'),JSON.stringify(changed))
    const {exit,result}=f.run()
    assert.equal(exit,1);assert.equal(result.selectedFilesMatch,true)
    assert.equal(result.ownerManifest.status,'MISMATCH');assert.equal(result.fullPackageReady,false)
  }finally{f.cleanup()}
})
test('malformed incomplete manifest and symlink substituted files fail closed',()=>{
  const f=fixture()
  try{
    const bad=structuredClone(f.manifest);bad.components.motion.files.pop()
    assert.throws(()=>validateCandidateManifest(bad),/motion/)
    rmSync(join(f.artifacts,'hep-v2.jar'))
    symlinkSync(join(f.artifacts,'core-registration-v2.jar'),join(f.artifacts,'hep-v2.jar'))
    assert.equal(f.check().components.find(c=>c.component==='hep').files[0].status,'INVALID_PATH')
    assert.equal(f.run().exit,1)
    writeFileSync(f.path,JSON.stringify(bad))
    assert.equal(f.run().exit,1)
  }finally{f.cleanup()}
})

// The receipt is a separate selected input, with independently fixed
// expectations. All bytes and paths here are private, non-clinical samples.
function receiptFixture(){
  const f=fixture()
  const historicalImage='sha256:'+hash('historical staff image')
  f.manifest.components.staff.historicalImage=historicalImage
  const receipt={
    businessArtifacts:[
      {path:'/synthetic/candidate-artifacts/maintenance.py',sha256:hash('motion policy expected')},
      {path:'/synthetic/candidate-artifacts/hep-v2.jar',sha256:hash('hep expected')},
      {path:'/synthetic/candidate-artifacts/app.py',sha256:hash('motion app expected')},
      {path:'/synthetic/candidate-artifacts/core-registration-v2.jar',sha256:hash('core expected')}
    ],
    sources:[
      {path:'/synthetic/other/http.mjs',sha256:hash('unrelated http')},
      {path:'/synthetic/desktop/license-control/http.mjs',sha256:hash('owner expected')}
    ],
    images:['RUNNING_IMAGE core sha256:'+hash('other image'),'RUNNING_IMAGE staff '+historicalImage]
  }
  const receiptPath=join(f.root,'independent-receipt.json')
  function select(value=receipt){
    const bytes=JSON.stringify(value)
    writeFileSync(receiptPath,bytes)
    f.manifest.source.sha256=hash(bytes)
    const selected=JSON.stringify(f.manifest)
    writeFileSync(f.path,selected)
    writeFileSync(join(f.owner,'candidate-component-manifest.json'),selected)
  }
  select()
  function runSource({owner=true,receipt=receiptPath}={}){
    const p=spawnSync(process.execPath,[cli,'--candidate-components',f.path,f.artifacts,
      ...(owner?[f.owner]:[]),'--receipt',receipt],{encoding:'utf8'})
    return {exit:p.status,result:JSON.parse(p.stdout)}
  }
  return {...f,receipt,receiptPath,select,runSource}
}
test('explicit independent receipt maps by typed collection and filename, not array position; still exit 2',()=>{
  const f=receiptFixture()
  try{
    const {exit,result}=f.runSource()
    const s=result.sourceVerification
    assert.equal(exit,2);assert.equal(s.status,'MATCH');assert.equal(s.digestMatches,true)
    assert.equal(s.expectedSha256,s.actualSha256);assert.equal(s.publisherSignatureVerified,false)
    assert.equal(result.selectedFilesMatch,true);assert.equal(result.fullPackageReady,false)
    assert.equal(result.releaseAllowed,false)
    assert.equal(s.mappings.length,6)
    assert.ok(s.mappings.filter(m=>m.component!=='staff').every(m=>m.status==='MATCH'))
    assert.equal(s.mappings.find(m=>m.component==='owner').collection,'sources')
    assert.equal(s.mappings.find(m=>m.component==='staff').countsAsPackage,false)
    assert.equal(s.mappings.find(m=>m.component==='staff').status,'HISTORICAL_MATCH')
  }finally{f.cleanup()}
})
test('unselected receipt bytes fail digest check despite matching candidate files',()=>{
  const f=receiptFixture()
  try{
    writeFileSync(f.receiptPath,JSON.stringify(f.receipt)+'\n')
    const {exit,result}=f.runSource()
    assert.equal(exit,1);assert.equal(result.selectedFilesMatch,true)
    assert.equal(result.sourceVerification.digestMatches,false)
    assert.equal(result.sourceVerification.status,'FAILED')
    assert.equal(result.sourceVerification.issues[0].reason,'RECEIPT_DIGEST_MISMATCH')
    assert.deepEqual(result.sourceVerification.mappings,[])
  }finally{f.cleanup()}
})
test('receipt byte digest matches but swapped Core and HEP component hashes fail separately',()=>{
  const f=receiptFixture()
  try{
    const core=f.receipt.businessArtifacts.find(r=>r.path.endsWith('/core-registration-v2.jar'))
    const hep=f.receipt.businessArtifacts.find(r=>r.path.endsWith('/hep-v2.jar'))
    ;[core.sha256,hep.sha256]=[hep.sha256,core.sha256]
    f.select()
    const {exit,result}=f.runSource()
    assert.equal(exit,1);assert.equal(result.selectedFilesMatch,true)
    assert.equal(result.sourceVerification.digestMatches,true)
    assert.equal(result.sourceVerification.status,'FAILED')
    assert.deepEqual(result.sourceVerification.issues.map(i=>[i.component,i.reason]),
      [['core','RECEIPT_COMPONENT_HASH_MISMATCH'],['hep','RECEIPT_COMPONENT_HASH_MISMATCH']])
  }finally{f.cleanup()}
})
test('same digest with required Motion file in wrong collection or Owner startup source absent fails',()=>{
  const f=receiptFixture()
  try{
    const i=f.receipt.businessArtifacts.findIndex(r=>r.path.endsWith('/maintenance.py'))
    f.receipt.sources.push(f.receipt.businessArtifacts.splice(i,1)[0])
    f.receipt.sources=f.receipt.sources.filter(r=>!r.path.endsWith('/license-control/http.mjs'))
    f.receipt.sources.find(r=>r.path.endsWith('/other/http.mjs')).sha256=hash('owner expected')
    f.select()
    const {exit,result}=f.runSource()
    assert.equal(exit,1);assert.equal(result.sourceVerification.digestMatches,true)
    assert.deepEqual(result.sourceVerification.issues.map(i=>[i.component,i.file,i.reason]),[
      ['motion','maintenance.py','RECEIPT_MAPPING_MISSING'],['owner','http.mjs','RECEIPT_MAPPING_MISSING']])
  }finally{f.cleanup()}
})
test('same digest with duplicate business identity, wrong coverage and ambiguous Staff image fails',()=>{
  const f=receiptFixture()
  try{
    const core=f.receipt.businessArtifacts.find(r=>r.path.endsWith('/core-registration-v2.jar'))
    f.receipt.businessArtifacts.push({...core,path:'/synthetic/other/core-registration-v2.jar'})
    f.receipt.businessArtifacts.find(r=>r.path.endsWith('/hep-v2.jar')).coverage='overlay-only'
    f.receipt.images.push(f.receipt.images.find(r=>r.startsWith('RUNNING_IMAGE staff ')))
    f.select()
    const {exit,result}=f.runSource()
    assert.equal(exit,1);assert.equal(result.sourceVerification.digestMatches,true)
    assert.deepEqual(result.sourceVerification.issues.map(i=>[i.component,i.reason]),[
      ['core','RECEIPT_MAPPING_AMBIGUOUS'],['hep','RECEIPT_MAPPING_IDENTITY_OR_COVERAGE_MISMATCH'],
      ['staff','RECEIPT_MAPPING_AMBIGUOUS']])
  }finally{f.cleanup()}
})
test('source match independent of actual file mismatch; optional Owner absence remains distinct',()=>{
  const f=receiptFixture()
  try{
    const absent=f.runSource({owner:false})
    assert.equal(absent.exit,2)
    assert.equal(absent.result.sourceVerification.status,'MATCH')
    assert.equal(absent.result.components.find(c=>c.component==='owner').status,'PARTIAL_SOURCE_UNVERIFIED')
    rmSync(join(f.artifacts,'hep-v2.jar'))
    const missing=f.runSource({owner:false})
    assert.equal(missing.exit,1);assert.equal(missing.result.sourceVerification.status,'MATCH')
    assert.equal(missing.result.selectedFilesMatch,false)
    assert.equal(missing.result.components.find(c=>c.component==='hep').status,'MISSING')
  }finally{f.cleanup()}
})
test('explicit missing receipt is failure; old call without receipt remains compatible and unverified',()=>{
  const f=receiptFixture()
  try{
    const missing=f.runSource({receipt:join(f.root,'absent.json')})
    assert.equal(missing.exit,1);assert.equal(missing.result.sourceVerification.issues[0].reason,'RECEIPT_MISSING')
    const old=f.run()
    assert.equal(old.exit,2);assert.equal(old.result.sourceVerification.status,'UNVERIFIED')
    assert.equal(old.result.selectedFilesMatch,true);assert.equal(old.result.fullPackageReady,false)
    const p=spawnSync(process.execPath,[cli,'--candidate-components',f.path,f.artifacts,'--receipt'],{encoding:'utf8'})
    assert.equal(p.status,1)
  }finally{f.cleanup()}
})
