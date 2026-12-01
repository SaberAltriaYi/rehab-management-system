import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MaintenanceV2Policy, SERVICES } from './maintenance-v2-policy.mjs'
import { MaintenanceV2Coordinator } from './maintenance-v2-coordinator.mjs'
import { matchesReleaseAudit } from './maintenance-release-audit.mjs'

function fixture(cluster=false) {
  const keys=generateKeyPairSync('ed25519')
  const root=mkdtempSync(join(tmpdir(),'r41-v2-coordinator-'))
  const directory=join(root,'shared')
  mkdirSync(directory,{recursive:true})
  mkdirSync(join(root,'shared-authority'))
  const publicKeyFile=join(root,'maintenance-public.pem')
  writeFileSync(publicKeyFile,keys.publicKey.export({type:'spki',format:'pem'}))
  const deployment='R41_LOCAL_TEST'
  let now=1800000000, operation=0
  const counters=Object.fromEntries(SERVICES.map(service=>[service,{
    activeMutations:0,activeJobs:0,activeDeliveries:0
  }]))
  const policies=Object.fromEntries(SERVICES.map(service=>{
    const parent=join(root,cluster?'shared-peers':'state',service)
    const stateFile=join(parent,'checkpoint.json')
    mkdirSync(parent,{recursive:true})
    return [service,new MaintenanceV2Policy({directory,publicKeyFile,stateFile,deployment,cluster,now:()=>now})]
  }))
  let offline=new Set()
  const last=new Map()
  const readStatuses=()=>{
    if(offline.size)throw new Error('SYNTHETIC_SERVICE_OFFLINE')
    const rows=SERVICES.map(service=>{
      const state=policies[service].current()
      const row={service,schema:state.schema,deployment:state.deployment,
        mode:state.mode,trusted:state.trusted,revision:state.revision,
        digest:state.digest,operationId:state.operationId,action:state.action,
        awaitingCoordinator:state.awaitingCoordinator,...counters[service]}
      last.set(service,row)
      return row
    })
    return rows
  }
  const audits=[]
  let denyAction=null
  const coordinator=new MaintenanceV2Coordinator({
    directory,deployment,privateKey:keys.privateKey,publicKey:keys.publicKey,allowInitialize:true,
    readStatuses,recordAudit:async item=>{
      if(item.action===denyAction)throw Error('OWNER_MFA_REQUIRED')
      audits.push(item)
    },
    now:()=>now,sleep:async()=>{},pollIntervalMs:0,maxPolls:3,
    newOperationId:()=>'QA_OPERATION_'+String(++operation).padStart(4,'0')
  })
  return {root,directory,keys,policies,counters,readStatuses,coordinator,audits,
    advance:s=>now+=s,setOffline:services=>offline=new Set(services),
    denyAudit:action=>denyAction=action,
    cleanup:()=>rmSync(root,{recursive:true,force:true})}
}

test('four independent services complete initialize, recovery, normal, freeze and resume',async()=>{
  const f=fixture()
  try {
    let rows=await f.coordinator.initialize()
    assert.equal(rows.length,4)
    assert.ok(rows.every(row=>row.mode==='RECOVERY'&&row.trusted))
    rows=await f.coordinator.resume()
    assert.ok(rows.every(row=>row.mode==='NORMAL'&&row.trusted))
    rows=await f.coordinator.freeze()
    assert.ok(rows.every(row=>row.mode==='FROZEN'&&row.trusted))
    rows=await f.coordinator.recover()
    assert.ok(rows.every(row=>row.mode==='RECOVERY'&&row.trusted))
    rows=await f.coordinator.resume()
    assert.ok(rows.every(row=>row.mode==='NORMAL'&&row.trusted))
    assert.deepEqual(f.audits.map(row=>row.action),[
      'INITIALIZE_RECOVERY','PREPARE_NORMAL','COMMIT_NORMAL','RELEASE_NORMAL',
      'ENTER_DRAINING','CONFIRM_FROZEN','START_RECOVERY',
      'PREPARE_NORMAL','COMMIT_NORMAL','RELEASE_NORMAL'
    ])
  } finally {f.cleanup()}
})

test('freeze leaves the cluster safely DRAINING until every active mutation/job finishes',async()=>{
  const f=fixture()
  try {
    await f.coordinator.initialize()
    await f.coordinator.resume()
    f.counters.core.activeMutations=1
    await assert.rejects(()=>f.coordinator.freeze(),/V2_WAIT_FOR_STATE_TIMEOUT/)
    const head=JSON.parse(readFileSync(join(f.directory,'head.v2.json'),'utf8'))
    assert.equal(head.mode,'DRAINING')
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='DRAINING'))
    f.counters.core.activeMutations=0
    const rows=await f.coordinator.freeze()
    assert.ok(rows.every(row=>row.mode==='FROZEN'))
  } finally {f.cleanup()}
})

test('offline service catches up from the signed command log after explicit reauthorization',async()=>{
  const f=fixture()
  try {
    await f.coordinator.initialize()
    const motionStateFile=join(f.root,'state','motion','checkpoint.json')
    const motionRevisionOne=readFileSync(motionStateFile)
    await f.coordinator.resume()
    // Simulate the service returning with a restored older local checkpoint.
    writeFileSync(motionStateFile,motionRevisionOne)
    f.setOffline(['motion'])
    f.advance(180)
    await assert.rejects(()=>f.coordinator.sync(),/V2_WAIT_FOR_STATE_TIMEOUT/)
    const motionState=JSON.parse(readFileSync(motionStateFile,'utf8'))
    assert.equal(motionState.revision,1)
    f.setOffline([])
    // Reauthorization alone cannot let a restored checkpoint open NORMAL.
    await assert.rejects(()=>f.coordinator.sync(),/V2_WAIT_FOR_STATE_TIMEOUT/)
    assert.equal(f.policies.motion.current().mode,'FROZEN')
    // Freeze the entire cluster first; catch-up is permitted in DRAINING.
    const rows=await f.coordinator.freeze()
    assert.ok(rows.every(row=>row.mode==='FROZEN'&&row.trusted))
    assert.equal(JSON.parse(readFileSync(motionStateFile,'utf8')).revision,5)
    assert.equal(f.audits.at(-1).action,'CONFIRM_FROZEN')
  } finally {f.cleanup()}
})

test('initialization refuses an existing or partially initialized V2 deployment',async()=>{
  const f=fixture()
  try {
    await f.coordinator.initialize()
    await assert.rejects(()=>f.coordinator.initialize(),/V2_ALREADY_INITIALIZED_USE_SYNC/)
  } finally {f.cleanup()}
})

test('service trust anchor mismatch is rejected before any policy write',()=>{
  const f=fixture()
  try {
    const other=generateKeyPairSync('ed25519')
    assert.throws(()=>new MaintenanceV2Coordinator({
      directory:f.directory,deployment:'R41_LOCAL_TEST',
      privateKey:other.privateKey,publicKey:f.keys.publicKey,readStatuses:f.readStatuses,recordAudit:async()=>{}
    }),/does not match service trust anchor/)
  } finally {f.cleanup()}
})

test('failed strong Owner audit leaves READY and can resume the same operation',async()=>{
  const f=fixture()
  try {
    await f.coordinator.initialize()
    f.denyAudit('RELEASE_NORMAL')
    await assert.rejects(()=>f.coordinator.resume(),/OWNER_MFA_REQUIRED/)
    const ready=JSON.parse(readFileSync(join(f.directory,'head.v2.json'),'utf8'))
    assert.equal(ready.mode,'READY')
    assert.equal(ready.revision,3)
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='READY'))
    f.denyAudit(null)
    const rows=await f.coordinator.resume()
    assert.ok(rows.every(row=>row.mode==='NORMAL'&&row.revision===3&&row.operationId===ready.operationId))
    assert.equal(f.audits.filter(a=>a.action==='COMMIT_NORMAL').length,1)
  } finally {f.cleanup()}
})

test('interrupted release requires matching audit, all idle checkpoints and fresh authorization',async()=>{
  const f=fixture(true)
  try{
    await f.coordinator.initialize()
    f.coordinator.afterDurableWrite=async phase=>{if(phase==='release-authority')throw Error('CUT')}
    await assert.rejects(()=>f.coordinator.resume(),/CUT/)
    const shared=join(f.directory,'head.v2.json'),authority=join(f.root,'shared-authority','head.v2.json')
    const original=readFileSync(shared),signedAuthority=readFileSync(authority)
    const target=JSON.parse(signedAuthority)
    assert.ok(f.readStatuses().every(row=>row.mode==='FROZEN'&&!row.trusted))
    await assert.rejects(()=>f.coordinator.resume(),/V2_INTERRUPTED_RELEASE_AUDIT_REQUIRED/)
    const audit=f.audits.at(-1)
    const proof={integrityVerified:true,audit:[{
      action:'MAINTENANCE_V2_'+audit.action,subject:'revision:'+audit.revision+':'+audit.digest.slice(0,16),
      details:{digest:audit.digest,mode:audit.mode,evidenceDigest:audit.evidenceDigest},occurredAt:target.issuedAt*1000
    }]}
    f.coordinator.verifyReleaseAudit=expected=>matchesReleaseAudit(proof,expected)
    proof.integrityVerified=false
    await assert.rejects(()=>f.coordinator.resume(),/V2_INTERRUPTED_RELEASE_AUDIT_REQUIRED/)
    proof.integrityVerified=true
    f.denyAudit('RELEASE_NORMAL')
    await assert.rejects(()=>f.coordinator.resume(),/OWNER_MFA_REQUIRED/)
    assert.deepEqual(readFileSync(shared),original)
    f.denyAudit(null)
    f.counters.core.activeMutations=1
    await assert.rejects(()=>f.coordinator.resume(),/V2_RELEASE_RESTRICTED_PEERS_REQUIRED/)
    f.counters.core.activeMutations=0
    f.setOffline(['hep'])
    await assert.rejects(()=>f.coordinator.resume(),/SYNTHETIC_SERVICE_OFFLINE/)
    f.setOffline([])
    const checkpoint=join(f.root,'shared-peers','hep','checkpoint.json')
    const saved=readFileSync(checkpoint)
    rmSync(checkpoint)
    await assert.rejects(()=>f.coordinator.resume(),/ENOENT/)
    writeFileSync(checkpoint,saved)
    const rows=await f.coordinator.resume()
    assert.ok(rows.every(row=>row.trusted&&row.mode==='NORMAL'&&row.revision===target.revision&&row.operationId===target.operationId))
    assert.deepEqual(readFileSync(shared),signedAuthority)
    assert.deepEqual(readFileSync(authority),signedAuthority)
    const auditCount=f.audits.length
    await f.coordinator.resume()
    assert.equal(f.audits.length,auditCount)
  }finally{f.cleanup()}
})

test('two simultaneous maintenance requests cannot publish competing revisions',async()=>{
  const f=fixture()
  try{
    await f.coordinator.initialize();await f.coordinator.resume()
    const results=await Promise.allSettled([f.coordinator.freeze(),f.coordinator.freeze()])
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
    assert.match(results.find(r=>r.status==='rejected').reason.message,/V2_OPERATION_IN_PROGRESS/)
    assert.equal(f.audits.filter(a=>a.action==='ENTER_DRAINING').length,1)
    assert.equal(f.audits.filter(a=>a.action==='CONFIRM_FROZEN').length,1)
  }finally{f.cleanup()}
})

test('cluster checkpoint loss latches every NORMAL admission; authenticated DRAINING replay and new commit recover',async()=>{
  const f=fixture(true)
  try{
    await f.coordinator.initialize()
    await f.coordinator.resume()
    const file=join(f.root,'shared-peers','owner','checkpoint.json')
    const stale=readFileSync(file)
    f.advance(180)
    rmSync(file)
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='FROZEN'&&!row.trusted))
    writeFileSync(file,stale)
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='FROZEN'))
    rmSync(file)
    await assert.rejects(()=>f.coordinator.freeze(),/V2_WAIT_FOR_STATE_TIMEOUT/)
    assert.equal(JSON.parse(readFileSync(join(f.directory,'head.v2.json'))).mode,'DRAINING')
    f.denyAudit('SYNC_COMMANDS')
    await assert.rejects(()=>f.coordinator.sync(),/OWNER_MFA_REQUIRED/)
    assert.equal(f.policies.owner.current().mode,'FROZEN')
    f.denyAudit(null)
    const replay=await f.coordinator.sync()
    assert.ok(replay.every(row=>row.mode==='DRAINING'&&row.trusted))
    const frozen=await f.coordinator.freeze()
    assert.equal(frozen[0].operationId,replay[0].operationId)
    await f.coordinator.recover()
    const normal=await f.coordinator.resume()
    assert.ok(normal.every(row=>row.mode==='NORMAL'&&row.trusted))
    const motion=join(f.root,'shared-peers','motion','checkpoint.json')
    const valid=readFileSync(motion);writeFileSync(motion,stale)
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='FROZEN'))
    writeFileSync(motion,valid)
    assert.ok((await f.coordinator.status()).every(row=>row.mode==='FROZEN'))
  }finally{f.cleanup()}
})

test('Owner local NORMAL is insufficient when a live business peer reports FROZEN',async()=>{
  const f=fixture(true)
  try{
    await f.coordinator.initialize()
    await f.coordinator.resume()
    const peers=()=>f.readStatuses().filter(r=>r.service!=='owner')
    assert.equal((await f.policies.owner.currentWithPeers(peers)).mode,'NORMAL')
    const stale=peers()
    const result=await f.policies.owner.currentWithPeers(()=>stale.map(r=>r.service==='hep'
      ?{...r,mode:'FROZEN',trusted:false}:r))
    assert.equal(result.mode,'FROZEN')
    assert.equal(result.reason,'LIVE_PEER_STATE_DIVERGED')
    assert.ok((await f.coordinator.status()).every(r=>r.mode==='FROZEN'))
    await f.coordinator.freeze()
    await f.coordinator.recover()
    await f.coordinator.resume()
    assert.equal((await f.policies.owner.currentWithPeers(peers)).mode,'NORMAL')
    assert.equal((await f.policies.owner.currentWithPeers()).mode,'FROZEN')
  }finally{f.cleanup()}
})

test('actual coordinator child interruption releases process mutex but preserves signed DRAINING',async()=>{
  const f=fixture(true)
  let child
  try{
    await f.coordinator.initialize();await f.coordinator.resume()
    const keyFile=join(f.root,'synthetic-private.pem')
    writeFileSync(keyFile,f.keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600})
    const code=`
      import {MaintenanceV2Coordinator} from ${JSON.stringify(new URL('./maintenance-v2-coordinator.mjs',import.meta.url).href)}
      import {createPrivateKey,createPublicKey} from 'node:crypto'
      import {readFileSync} from 'node:fs'
      const key=createPrivateKey(readFileSync(process.argv[2]))
      const c=new MaintenanceV2Coordinator({directory:process.argv[1],deployment:'R41_LOCAL_TEST',
        privateKey:key,publicKey:createPublicKey(key),now:()=>1800000000,
        recordAudit:async()=>{},readStatuses:()=>new Promise(()=>{console.log('DRAINING_PUBLISHED');setInterval(()=>{},1000)})})
      await c.freeze()
    `
    child=spawn(process.execPath,['--input-type=module','-e',code,f.directory,keyFile],
      {stdio:['ignore','pipe','pipe']})
    const exited=once(child,'exit')
    await Promise.race([once(child.stdout,'data'),exited.then(()=>{throw Error('worker exited early')}),
      new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('worker timeout')),5000);t.unref()})])
    const pending=JSON.parse(readFileSync(join(f.directory,'head.v2.json')))
    assert.equal(pending.mode,'DRAINING')
    assert.ok((await f.coordinator.status()).every(r=>r.mode==='DRAINING'))
    child.kill('SIGKILL')
    const [,signal]=await exited
    assert.equal(signal,'SIGKILL')
    // No deleting locks or restoring checkpoints: the new authenticated
    // operation must continue from the same independently signed head.
    f.denyAudit('CONFIRM_FROZEN')
    await assert.rejects(()=>f.coordinator.freeze(),/OWNER_MFA_REQUIRED/)
    assert.ok((await f.coordinator.status()).every(r=>r.mode==='DRAINING'))
    f.denyAudit(null)
    const frozen=await f.coordinator.freeze()
    assert.ok(frozen.every(r=>r.mode==='FROZEN'&&r.operationId===pending.operationId))
    await f.coordinator.recover()
    assert.ok((await f.coordinator.resume()).every(r=>r.mode==='NORMAL'))
  }finally{
    if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')
    f.cleanup()
  }
})

test('lost authority cannot be treated as genesis by a new recovery coordinator',async()=>{
  const f=fixture(true)
  try{
    await f.coordinator.initialize();await f.coordinator.resume()
    rmSync(join(f.directory,'head.v2.json'))
    rmSync(join(f.root,'shared-authority','head.v2.json'))
    rmSync(join(f.directory,'commands.v2'),{recursive:true})
    const fresh=new MaintenanceV2Coordinator({directory:f.directory,deployment:'R41_LOCAL_TEST',
      privateKey:f.keys.privateKey,publicKey:f.keys.publicKey,readStatuses:f.readStatuses,
      recordAudit:async()=>{throw Error('MUST_NOT_AUTHORIZE_GENESIS')}})
    assert.ok((await fresh.status()).every(r=>r.mode==='FROZEN'))
    await assert.rejects(()=>fresh.initialize(),/V2_ALREADY_INITIALIZED_USE_SYNC/)
    rmSync(join(f.root,'shared-authority','genesis.v2.json'))
    await assert.rejects(()=>fresh.initialize(),/V2_GENESIS_NOT_AUTHORIZED/)
    await assert.rejects(()=>fresh.resume())
    assert.ok((await fresh.status()).every(r=>r.mode==='FROZEN'))
  }finally{f.cleanup()}
})
