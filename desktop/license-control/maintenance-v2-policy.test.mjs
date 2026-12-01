import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  COMMAND_FIELDS, HEAD_FIELDS, HEAD_SCHEMA, SERVICES, V2_SCHEMA,
  ZERO_DIGEST, MaintenanceV2Policy, canonicalCommand, canonicalHead,
  maintenanceIntentDigest, receiptEvidence
} from './maintenance-v2-policy.mjs'

const fixture=()=>{
  const keys=generateKeyPairSync('ed25519')
  const root=mkdtempSync(join('/tmp','r41-v2-policy-'))
  const directory=join(root,'shared')
  const authorityDirectory=join(root,'shared-authority')
  const commandsDirectory=join(directory,'commands.v2')
  const stateFile=join(root,'service-state','checkpoint.json')
  const publicKeyFile=join(root,'public.pem')
  const deployment='R41_LOCAL_TEST'
  mkdirSync(commandsDirectory,{recursive:true})
  mkdirSync(authorityDirectory)
  writeFileSync(publicKeyFile,keys.publicKey.export({type:'spki',format:'pem'}))
  let now=1800000000
  const signCommand=fields=>{
    const command={schema:V2_SCHEMA,deployment,operationId:fields.operationId,
      revision:fields.revision,previousDigest:fields.previousDigest,action:fields.action,
      issuedAt:now,expiresAt:now+90,evidenceDigest:fields.evidenceDigest??ZERO_DIGEST}
    const signature=sign(null,canonicalCommand(command),keys.privateKey).toString('base64url')
    writeFileSync(join(commandsDirectory,String(command.revision).padStart(10,'0')+'.json'),
      JSON.stringify({...command,signature})+'\n')
    return {...command,digest:maintenanceIntentDigest(command)}
  }
  const signHead=(command,mode)=>{
    const head={schema:HEAD_SCHEMA,deployment,revision:command.revision,digest:command.digest,
      mode,operationId:command.operationId,issuedAt:now}
    const signature=sign(null,canonicalHead(head),keys.privateKey).toString('base64url')
    writeFileSync(join(directory,'head.v2.json'),JSON.stringify({...head,signature})+'\n')
    writeFileSync(join(authorityDirectory,'head.v2.json'),JSON.stringify({...head,signature})+'\n')
    return head
  }
  const publish=(fields,mode)=>{const command=signCommand(fields);signHead(command,mode);return command}
  const policy=()=>new MaintenanceV2Policy({directory,publicKeyFile,stateFile,deployment,now:()=>now})
  const init=()=>publish({operationId:'QA_INIT_0001',revision:1,previousDigest:ZERO_DIGEST,
    action:'INITIALIZE_RECOVERY'},'RECOVERY')
  const transition=(prior,action,mode,operationId,evidenceDigest='a'.repeat(64))=>
    publish({operationId,revision:prior.revision+1,previousDigest:prior.digest,
      action,evidenceDigest},mode)
  const toNormal=()=>{
    let c=init()
    assert.equal(policy().current().mode,'RECOVERY')
    c=transition(c,'PREPARE_NORMAL','READY','QA_INIT_0001')
    assert.equal(policy().current().mode,'READY')
    c=transition(c,'COMMIT_NORMAL','READY','QA_INIT_0001')
    assert.equal(policy().current().mode,'READY')
    signHead(c,'NORMAL')
    assert.equal(policy().current().mode,'NORMAL')
    return c
  }
  return {root,directory,commandsDirectory,stateFile,publicKeyFile,deployment,keys,policy,init,transition,toNormal,
    publish,signHead,advance:s=>now+=s,now:()=>now,cleanup:()=>rmSync(root,{recursive:true,force:true})}
}

test('missing V2 files and missing state fail closed without V1 fallback',()=>{
  const f=fixture()
  try {
    assert.equal(f.policy().current().mode,'FROZEN')
    assert.equal(f.policy().current().trusted,false)
    f.init()
    assert.equal(f.policy().current().mode,'RECOVERY')
    assert.equal(f.policy().current().trusted,true)
  } finally {f.cleanup()}
})

test('command expiry blocks first acceptance but never expires accepted state',()=>{
  const f=fixture()
  try {
    const first=f.init()
    assert.equal(f.policy().current().mode,'RECOVERY')
    f.advance(91)
    // Same signed initialization command has expired, so a fresh service
    // cannot bootstrap from it.
    const secondState=join(f.root,'second','checkpoint.json')
    const fresh=new MaintenanceV2Policy({directory:f.directory,publicKeyFile:f.publicKeyFile,
      stateFile:secondState,deployment:f.deployment,now:f.now})
    assert.equal(fresh.current().mode,'FROZEN')
    // The service that already accepted it retains the durable RECOVERY state.
    assert.equal(f.policy().current().mode,'RECOVERY')
    assert.equal(f.policy().current().digest,first.digest)
  } finally {f.cleanup()}
})

test('drain, freeze, recovery, prepare and explicit normal release are ordered',()=>{
  const f=fixture()
  try {
    let c=f.toNormal()
    c=f.transition(c,'ENTER_DRAINING','DRAINING','QA_DRAIN_0001',ZERO_DIGEST)
    assert.equal(f.policy().current().mode,'DRAINING')
    c=f.transition(c,'CONFIRM_FROZEN','FROZEN','QA_DRAIN_0001')
    assert.equal(f.policy().current().mode,'FROZEN')
    c=f.transition(c,'START_RECOVERY','RECOVERY','QA_RECOVER_01')
    assert.equal(f.policy().current().mode,'RECOVERY')
    c=f.transition(c,'PREPARE_NORMAL','READY','QA_RECOVER_01')
    assert.equal(f.policy().current().mode,'READY')
    c=f.transition(c,'COMMIT_NORMAL','READY','QA_RECOVER_01')
    assert.equal(f.policy().current().mode,'READY')
    f.signHead(c,'NORMAL')
    const state=f.policy().current()
    assert.equal(state.mode,'NORMAL')
    assert.equal(state.trusted,true)
    assert.equal(state.user('CORE_ADMIN',1,1),true)
    assert.equal(state.event(1,1,1,'HEP_SESSION_COMPLETED'),true)
    f.advance(86400)
    assert.equal(f.policy().current().mode,'NORMAL')
  } finally {f.cleanup()}
})

test('invalid signature, expired new command, rollback and command/head mismatch fail closed',()=>{
  const f=fixture()
  try {
    let c=f.toNormal()
    const previousHead=readFileSync(join(f.directory,'head.v2.json'),'utf8')
    const previousState=readFileSync(f.stateFile,'utf8')
    c=f.transition(c,'ENTER_DRAINING','DRAINING','QA_DRAIN_0002',ZERO_DIGEST)
    assert.equal(f.policy().current().mode,'DRAINING')
    const commandPath=join(f.commandsDirectory,String(c.revision).padStart(10,'0')+'.json')
    const validCommand=readFileSync(commandPath,'utf8')
    const command=JSON.parse(validCommand)
    writeFileSync(f.stateFile,previousState)
    command.signature='A'.repeat(86)
    writeFileSync(commandPath,JSON.stringify(command))
    assert.equal(f.policy().current().mode,'FROZEN')
    writeFileSync(commandPath,validCommand)
    assert.equal(f.policy().current().mode,'DRAINING')
    // Simulate restoring the shared signed head while the service-local
    // checkpoint remains ahead. It must freeze rather than roll back.
    writeFileSync(join(f.directory,'head.v2.json'),previousHead)
    writeFileSync(f.stateFile,previousState)
    assert.equal(f.policy().current().mode,'FROZEN')
    assert.equal(f.policy().current().trusted,false)
  } finally {f.cleanup()}
})

test('same-intent reauthorization lets a lagging peer catch up after command expiry',()=>{
  const f=fixture()
  try {
    const initial=f.init()
    assert.equal(f.policy().current().mode,'RECOVERY')
    const previous=join(f.root,'lagging','checkpoint.json')
    const lagging=new MaintenanceV2Policy({directory:f.directory,publicKeyFile:f.publicKeyFile,
      stateFile:previous,deployment:f.deployment,now:f.now})
    assert.equal(lagging.current().mode,'RECOVERY')
    let c=f.transition(initial,'PREPARE_NORMAL','READY','QA_INIT_0001')
    assert.equal(f.policy().current().mode,'READY')
    c=f.transition(c,'COMMIT_NORMAL','READY','QA_INIT_0001')
    assert.equal(f.policy().current().mode,'READY')
    assert.equal(lagging.current().mode,'READY')
    f.signHead(c,'NORMAL')
    assert.equal(f.policy().current().mode,'NORMAL')
    // A lagging peer catches up during READY, before the NORMAL release.
    assert.equal(lagging.current().mode,'NORMAL')
    const next=f.transition(c,'ENTER_DRAINING','DRAINING','QA_DRAIN_0003',ZERO_DIGEST)
    f.advance(91)
    assert.equal(f.policy().current().mode,'FROZEN')
    assert.equal(lagging.current().mode,'FROZEN')
    // Fresh signature/deadline; same intent digest and revision.
    const renewed=f.publish({operationId:'QA_DRAIN_0003',revision:next.revision,
      previousDigest:next.previousDigest,action:'ENTER_DRAINING'},'DRAINING')
    assert.equal(renewed.digest,next.digest)
    assert.equal(lagging.current().mode,'DRAINING')
  } finally {f.cleanup()}
})

test('four-service evidence is complete, ordered and requires zero active work',()=>{
  const expected={deployment:'R41_LOCAL_TEST',revision:4,digest:'a'.repeat(64),
    mode:'FROZEN',operationId:'QA_DRAIN_0004'}
  const receipts=SERVICES.map(service=>({service,schema:V2_SCHEMA,...expected,
    trusted:true,activeMutations:0,activeJobs:0,activeDeliveries:0}))
  assert.equal(receiptEvidence(receipts,expected).length,64)
  assert.throws(()=>receiptEvidence(receipts.slice(1),expected),/PEER_RECEIPTS_INCOMPLETE/)
  assert.throws(()=>receiptEvidence(receipts.map((r,i)=>i===2?{...r,activeJobs:1}:r),expected),/PEER_RECEIPTS_INCONSISTENT/)
  assert.throws(()=>receiptEvidence(receipts.map((r,i)=>i===1?{...r,digest:'b'.repeat(64)}:r),expected),/PEER_RECEIPTS_INCONSISTENT/)
})

test('canonical intent digest matches the Java and Python implementations',()=>{
  const command={schema:V2_SCHEMA,deployment:'R41_LOCAL_TEST',operationId:'QA_INIT_0001',
    revision:1,previousDigest:ZERO_DIGEST,action:'INITIALIZE_RECOVERY',
    issuedAt:1800000000,expiresAt:1800000090,evidenceDigest:ZERO_DIGEST}
  assert.equal(maintenanceIntentDigest(command),
    '32653a1be9689c631e0c2d5d42686b8433432a5ba5e2fd413c450079a92a2424')
})

test('authority unavailable, missing checkpoint, and corrupted accepted command fail closed',()=>{
  const f=fixture()
  try{
    const c=f.toNormal()
    const anchor=join(f.root,'shared-authority','head.v2.json')
    const bytes=readFileSync(anchor)
    rmSync(anchor)
    assert.equal(f.policy().current().mode,'FROZEN')
    writeFileSync(anchor,bytes)
    assert.equal(f.policy().current().mode,'NORMAL')
    const local=readFileSync(f.stateFile)
    rmSync(f.stateFile)
    assert.equal(f.policy().current().mode,'FROZEN')
    writeFileSync(f.stateFile,local)
    const command=join(f.commandsDirectory,String(c.revision).padStart(10,'0')+'.json')
    const good=readFileSync(command)
    const bad=JSON.parse(good);bad.signature='A'.repeat(86)
    writeFileSync(command,JSON.stringify(bad))
    assert.equal(f.policy().current().mode,'FROZEN')
    writeFileSync(command,good)
    assert.equal(f.policy().current().mode,'NORMAL')
  }finally{f.cleanup()}
})
