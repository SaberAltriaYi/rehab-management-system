import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'
import { SecretVault } from './security.mjs'
import { createOwnerControlServer } from './http.mjs'
import { V6MaintenancePolicy } from './v6-maintenance.mjs'

test('real Owner HTTP receivers deny FULL/TEST and recheck after revocation', async () => {
  const temp=mkdtempSync(join(tmpdir(),'rehab-owner-v6-real-http-'))
  const pair=generateKeyPairSync('ed25519')
  const config=new V6MaintenancePolicy(temp,pair.publicKey.export({type:'spki',format:'pem'}))
  let store,server
  function policy(mode){
    const bytes=Buffer.from(JSON.stringify({
      schema:'rehab.v6.maintenance/1',window:'V6QA_20261123',
      revision:Date.now(),mode,expires_epoch:Math.floor(Date.now()/1000)+300,
      tenant_id:'162',subjects:{
        CORE_ADMIN:['111'],CORE_MEMBER:[],HEP_PATIENT:[],
        HEP_THERAPIST:[],HEP_ADMIN:[],MOTION:[]
      },events:[]
    }))
    writeFileSync(join(temp,'policy.json'),bytes)
    writeFileSync(join(temp,'policy.sig'),sign(null,bytes,pair.privateKey).toString('base64'))
  }
  async function create(){
    return fetch('http://127.0.0.1:'+server.address().port+'/public/v1/applications',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({organization:'QA_Only_NotReal',contactName:'QA',
        contactEmail:'synthetic@example.invalid'})
    }).then(async r=>({status:r.status,body:await r.json()}))
  }
  try{
    store=new OwnerLicenseStore(join(temp,'qa-owner.sqlite'))
    const service=new OwnerLicensingService(store,new SecretVault(randomBytes(32)))
    server=createOwnerControlServer(service,{allowInsecureLoopbackForTests:true,maintenanceGate:config})
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    policy('FROZEN')
    const frozenStatus=await fetch('http://127.0.0.1:'+server.address().port+
      '/internal/v6/maintenance/status').then(r=>r.json())
    assert.equal(frozenStatus.mode,'FROZEN')
    assert.equal(frozenStatus.active_business_writes,0)
    assert.equal((await create()).status,503)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM applications').get().n,0)
    policy('TEST')
    assert.equal((await create()).status,503)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM applications').get().n,0)
    policy('NORMAL')
    assert.equal((await create()).status,201)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM applications').get().n,1)
    const normalStatus=await fetch('http://127.0.0.1:'+server.address().port+
      '/internal/v6/maintenance/status').then(r=>r.json())
    assert.equal(normalStatus.mode,'NORMAL')
    assert.equal(normalStatus.active_business_writes,0)
    policy('FROZEN')
    assert.equal((await create()).status,503)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM applications').get().n,1)
    assert.equal(server.v6ActiveBusinessWrites,0)
  }finally{
    if(server?.listening)await new Promise(resolve=>server.close(resolve))
    store?.close()
    rmSync(temp,{recursive:true,force:true})
  }
})
