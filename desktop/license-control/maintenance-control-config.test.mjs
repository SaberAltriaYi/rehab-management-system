import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {validateControlConfig,loadControlConfig,parseContainerSnapshot,assertStableSnapshot,
  requireMutationTarget,verifyAuthenticatedOwnerBuild} from './maintenance-control-config.mjs'
const project='synthetic-r41'
const keys=['staff','core','hep','motion']
const rows=Object.fromEntries(keys.map((k,i)=>[k,{id:String(i+1).repeat(64),image:'sha256:'+String(i+5).repeat(64)}]))
const output=keys.map(k=>[rows[k].id,rows[k].image,'true',project,k,k==='staff'?'none':'container:'+rows.staff.id].join('|')).join('\n')
const conf={schema:'rehab.r41.operator-config/1',project,deployment:'SYNTHETIC_R41',
  origin:'https://127.0.0.1:9444',dockerExecutable:'/synthetic/docker',
  dockerSocket:'/synthetic/docker.sock',ownerCaFile:'/synthetic/ca.crt'}
test('operator config explicit local loopback only, no passwords or unknown fields',()=>{
  assert.deepEqual(validateControlConfig(conf),conf)
  for(const bad of [{project:''},{deployment:null},{origin:'http://127.0.0.1:9444'},
    {origin:'https://host.docker.internal:9444'},{origin:'https://127.0.0.1:9444/path'},
    {dockerSocket:'relative.sock'},{password:'synthetic-unused'}])
    assert.throws(()=>validateControlConfig({...conf,...bad}))
})
test('exact running project and Staff anchor, no half cutover',()=>{
  const s=parseContainerSnapshot(output,project)
  assert.equal(s.core.image,rows.core.image)
  assertStableSnapshot(s,parseContainerSnapshot(output,project))
  assert.throws(()=>parseContainerSnapshot(output,'other'))
  assert.throws(()=>parseContainerSnapshot(output.replace('container:'+rows.staff.id,'container:'+rows.motion.id),project))
  assert.throws(()=>parseContainerSnapshot(output.replace('|true|','|false|'),project))
  assert.throws(()=>assertStableSnapshot(s,{...s,core:{...s.core,id:'9'.repeat(64)}}))
})
test('mutation target refuses incomplete release, wrong image, unsafe receipt and wrong Owner bundle',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'r41-control-test-')))
  try {
    const p=join(root,'manifest.json'),receipt=join(root,'receipts')
    mkdirSync(receipt,{mode:0o700})
    const m={schema:'rehab.r41-unified-candidate/1',candidateId:'R4.1-SYNTHETIC',
      releaseReady:false,components:{owner:{runtimeTreeSha256:'a'.repeat(64)},
        ...Object.fromEntries(keys.map(k=>[k,{imageId:rows[k].image}]))}}
    const make=()=>{
      const bytes=Buffer.from(JSON.stringify(m));writeFileSync(p,bytes)
      return {...conf,policyDirectory:join(root,'policy'),publicKeyFile:join(root,'public.pem'),
        privateKeyFile:join(root,'NOT_READ.pem'),ownerStateFile:join(root,'owner/checkpoint.json'),
        receiptDirectory:receipt,releaseManifestFile:p,releaseManifestSha256:createHash('sha256').update(bytes).digest('hex')}
    }
    const s=parseContainerSnapshot(output,project)
    assert.throws(()=>requireMutationTarget(make(),s),/NOT_READY/)
    m.releaseReady=true
    assert.throws(()=>requireMutationTarget({...make(),releaseManifestSha256:'0'.repeat(64)},s),/MANIFEST_HASH/)
    assert.throws(()=>requireMutationTarget(make(),{...s,core:{...s.core,image:'sha256:'+'0'.repeat(64)}}),/IMAGE_MISMATCH/)
    assert.deepEqual(requireMutationTarget(make(),s),m)
    const view={schema:'rehab.owner-maintenance-view/1',authenticated:true,services:[
      {service:'owner',buildObservation:{id:m.components.owner.runtimeTreeSha256}}]}
    verifyAuthenticatedOwnerBuild(view,m)
    assert.throws(()=>verifyAuthenticatedOwnerBuild({...view,authenticated:false},m))
    assert.throws(()=>verifyAuthenticatedOwnerBuild({...view,services:[]},m))
    const cfg=join(root,'config.json');writeFileSync(cfg,JSON.stringify(conf))
    assert.deepEqual(loadControlConfig(cfg),conf)
    symlinkSync(cfg,join(root,'link.json'))
    assert.throws(()=>loadControlConfig(join(root,'link.json')))
  } finally {rmSync(root,{recursive:true,force:true})}
})
