import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readExpectedRelease,readOwnerRuntime,unifiedExpectedVersions} from './unified-release-readback.mjs'
const hash=b=>createHash('sha256').update(b).digest('hex')
test('detached manifest pin binds all five expectations, not runtime observations',()=>{
  const bytes=Buffer.from(JSON.stringify({schema:'rehab.r41-unified-candidate/1',candidateId:'R4.1-TEST',
    components:{owner:{runtimeTreeSha256:'1'.repeat(64)},...Object.fromEntries(['core','staff','hep','motion'].map(s=>[s,{imageId:'sha256:'+'2'.repeat(64)}]))}}))
  assert.equal(readExpectedRelease(bytes,hash(bytes)).candidateId,'R4.1-TEST')
  assert.throws(()=>readExpectedRelease(bytes,'0'.repeat(64)),/HASH/)
  assert.equal(unifiedExpectedVersions({}),null)
  assert.equal(unifiedExpectedVersions({REHAB_R41_RELEASE_MANIFEST_FILE:'/nonexistent',REHAB_R41_RELEASE_MANIFEST_SHA256:hash(bytes)}).core,'统一候选版本待核实')
})
test('independent complete owner runtime inventory rejects modified or extra files',()=>{
  const t=mkdtempSync(join(tmpdir(),'r41-owner-tree-'))
  try{
    const root=join(t,'owner'),inventory=join(t,'inventory')
    mkdirSync(join(root,'owner','console'),{recursive:true})
    mkdirSync(join(root,'scripts'))
    const names=['owner/cli.mjs','owner/http.mjs','owner/console/index.html',
      'scripts/tenant-license-owner-core.mjs','scripts/tenant-license-lease.mjs'].sort()
    for(const name of names)writeFileSync(join(root,name),name)
    const bytes=names.map(n=>hash(n)+'  '+n+'\n').join('')
    writeFileSync(inventory,bytes)
    assert.equal(readOwnerRuntime(root,inventory).id,hash(bytes))
    writeFileSync(join(root,'owner/http.mjs'),'changed')
    assert.throws(()=>readOwnerRuntime(root,inventory),/MISMATCH/)
    writeFileSync(join(root,'owner/http.mjs'),'owner/http.mjs')
    writeFileSync(join(root,'scripts/tenant-license-lease.mjs'),'changed')
    assert.throws(()=>readOwnerRuntime(root,inventory),/MISMATCH/)
    writeFileSync(join(root,'scripts/tenant-license-lease.mjs'),'scripts/tenant-license-lease.mjs')
    writeFileSync(join(root,'extra'),'extra')
    assert.throws(()=>readOwnerRuntime(root,inventory),/MISMATCH/)
  }finally{rmSync(t,{recursive:true,force:true})}
})
