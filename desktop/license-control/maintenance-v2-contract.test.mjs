import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MaintenanceJournal } from './maintenance-v2-journal.mjs'
import { SCHEMA, SERVICES, acceptCommand, inspectCheckpoint, receiptEvidence, unanimousNormal } from './maintenance-v2-contract.mjs'

// Ephemeral synthetic keys only. No live services, signer, MFA or policy.
const fixture=()=>{
  const keys=generateKeyPairSync('ed25519')
  const publicKey=keys.publicKey.export({type:'spki',format:'pem'})
  const deployment='QA_R41_ISOLATED'
  const zero='0'.repeat(64)
  let now=1800000000
  const peers=(state,overrides={})=>SERVICES.map(service=>({
    ...state,service,activeMutations:0,activeJobs:0,activeDeliveries:0,...overrides[service]
  }))
  const args=(prior,action,operationId='QA_OPERATION_01',overrides={})=>{
    const peerReceipts=prior?peers(prior.state):[]
    const command={schema:SCHEMA,deployment,operationId,revision:prior?prior.state.revision+1:1,
      previousDigest:prior?prior.state.digest:zero,action,issuedAt:now,expiresAt:now+90,
      evidenceDigest:['CONFIRM_FROZEN','PREPARE_NORMAL','COMMIT_NORMAL'].includes(action)
        ?receiptEvidence(peerReceipts,prior.state,true):zero,...overrides}
    const body=Buffer.from(JSON.stringify(command))
    return {body,signature:sign(null,body,keys.privateKey),publicKey,deployment,now,
      checkpoint:prior?.checkpoint,floor:prior?.floor,peerReceipts}
  }
  const init=()=>acceptCommand({...args(null,'INITIALIZE_RECOVERY'),initializationAuthorized:true})
  const normal=()=>{const i=init();const p=acceptCommand(args(i,'PREPARE_NORMAL'));return acceptCommand(args(p,'COMMIT_NORMAL'))}
  return {publicKey,deployment,args,peers,init,normal,advance:seconds=>now+=seconds}
}

test('missing or corrupted state is closed; initialization requires explicit authorization',()=>{
  const f=fixture()
  assert.equal(inspectCheckpoint(f).mode,'FROZEN')
  assert.throws(()=>acceptCommand(f.args(null,'INITIALIZE_RECOVERY')), /INITIALIZATION_REQUIRED/)
  assert.equal(f.init().state.mode,'RECOVERY')
  const n=f.normal()
  const corrupt={...n.checkpoint,signature:Buffer.alloc(64)}
  assert.equal(inspectCheckpoint({...f,checkpoint:corrupt,floor:n.floor}).trusted,false)
  assert.equal(inspectCheckpoint({...f,checkpoint:n.checkpoint}).mode,'FROZEN')
})

test('command expiry is distinct from accepted state; replay is readback only',()=>{
  const f=fixture()
  const i=f.init(), p=acceptCommand(f.args(i,'PREPARE_NORMAL'))
  const command=f.args(p,'COMMIT_NORMAL')
  const n=acceptCommand(command)
  f.advance(9000)
  const restored=inspectCheckpoint({...f,checkpoint:n.checkpoint,floor:n.floor})
  assert.equal(restored.mode,'NORMAL');assert.equal(restored.trusted,true)
  assert.equal(acceptCommand({...command,now:command.now+9000,checkpoint:n.checkpoint,floor:n.floor}).replayed,true)
  assert.throws(()=>acceptCommand({...command,now:command.now+9000}),/COMMAND_EXPIRED_OR_FUTURE/)
})

test('drain, freeze and recovery require ordered revisions and idle authenticated peers',()=>{
  const f=fixture(), n=f.normal()
  const d=acceptCommand(f.args(n,'ENTER_DRAINING','QA_OPERATION_02'))
  assert.equal(d.state.mode,'DRAINING')
  const freeze=f.args(d,'CONFIRM_FROZEN','QA_OPERATION_02')
  assert.throws(()=>acceptCommand({...freeze,peerReceipts:freeze.peerReceipts.slice(1)}),/PEER_RECEIPTS_INCOMPLETE/)
  assert.throws(()=>acceptCommand({...freeze,peerReceipts:f.peers(d.state,{hep:{activeDeliveries:1}})}),/PEER_RECEIPTS_INCONSISTENT/)
  const frozen=acceptCommand(freeze)
  assert.equal(frozen.state.mode,'FROZEN')
  assert.equal(inspectCheckpoint({...f,checkpoint:n.checkpoint,floor:frozen.floor}).trusted,false)
  assert.throws(()=>acceptCommand({...f.args(n,'ENTER_DRAINING'),checkpoint:frozen.checkpoint,floor:frozen.floor}),/STALE_OR_CONFLICTING_COMMAND/)
  const recover=acceptCommand(f.args(frozen,'START_RECOVERY','QA_OPERATION_03'))
  assert.throws(()=>acceptCommand(f.args(recover,'COMMIT_NORMAL','QA_OPERATION_03')),/NORMAL_NOT_PREPARED/)
  const prepared=acceptCommand(f.args(recover,'PREPARE_NORMAL','QA_OPERATION_03'))
  assert.throws(()=>acceptCommand(f.args(prepared,'COMMIT_NORMAL','QA_OTHER_OP')),/NORMAL_NOT_PREPARED/)
  const restored=acceptCommand(f.args(prepared,'COMMIT_NORMAL','QA_OPERATION_03'))
  const state=inspectCheckpoint({...f,checkpoint:restored.checkpoint,floor:restored.floor})
  assert.equal(unanimousNormal(state,f.peers(state)),true)
  assert.equal(unanimousNormal(state,f.peers(state).slice(1)),false)
  assert.equal(unanimousNormal(state,f.peers(state,{motion:{mode:'RECOVERY'}})),false)
  assert.equal(unanimousNormal(state,f.peers(state,{core:{revision:state.revision-1}})),false)
})

test('invalid signature, wrong deployment, future or expired new command rejected',()=>{
  const f=fixture(), n=f.normal()
  const d=f.args(n,'ENTER_DRAINING')
  assert.throws(()=>acceptCommand({...d,signature:Buffer.alloc(64)}),/INVALID_SIGNATURE/)
  assert.throws(()=>acceptCommand({...d,deployment:'QA_OTHER_DEPLOY'}),/INVALID_COMMAND/)
  assert.throws(()=>acceptCommand({...d,now:d.now-1}),/COMMAND_EXPIRED_OR_FUTURE/)
  assert.throws(()=>acceptCommand({...d,now:d.now+90}),/COMMAND_EXPIRED_OR_FUTURE/)
  assert.throws(()=>acceptCommand(f.args(n,'ENTER_DRAINING','QA_OPERATION_02',{revision:n.state.revision})),/STALE_OR_CONFLICTING_COMMAND/)
})

test('durable synthetic SQLite journal survives close/reopen and rejects a stale external floor',()=>{
  const f=fixture(), root=mkdtempSync(join(tmpdir(),'r41-maintenance-qa-'))
  let store
  try {
    const file=join(root,'synthetic.sqlite')
    store=new MaintenanceJournal(file)
    const i=store.accept({...f.args(null,'INITIALIZE_RECOVERY'),initializationAuthorized:true})
    assert.equal(store.inspect(f).trusted,false)
    const p=store.accept({...f.args(i,'PREPARE_NORMAL'),trustedFloor:i.floor})
    const commit=f.args(p,'COMMIT_NORMAL')
    const n=store.accept({...commit,trustedFloor:p.floor})
    assert.equal(store.inspect({...f,trustedFloor:p.floor}).mode,'FROZEN')
    const repeat=store.accept({...commit,trustedFloor:p.floor})
    assert.equal(repeat.replayed,true)
    assert.equal(repeat.awaitingCoordinator,true)
    assert.equal(store.inspect({...f,trustedFloor:p.floor}).mode,'FROZEN')
    store.close();store=null
    f.advance(9000)
    store=new MaintenanceJournal(file)
    assert.equal(store.inspect({...f,trustedFloor:n.floor}).mode,'NORMAL')
    assert.throws(()=>store.accept({...f.args(n,'ENTER_DRAINING'),trustedFloor:p.floor}),/JOURNAL_FLOOR_MISMATCH/)
    const d=store.accept({...f.args(n,'ENTER_DRAINING'),trustedFloor:n.floor})
    assert.equal(store.inspect({...f,trustedFloor:d.floor}).mode,'DRAINING')
    store.close();store=null
    store=new MaintenanceJournal(join(root,'missing-state.sqlite'))
    assert.equal(store.inspect({...f,trustedFloor:d.floor}).mode,'FROZEN')
    assert.throws(()=>store.accept({...f.args(null,'INITIALIZE_RECOVERY'),trustedFloor:d.floor,initializationAuthorized:true}),/JOURNAL_FLOOR_MISMATCH/)
  } finally { store?.close();rmSync(root,{recursive:true,force:true}) }
})

test('freshly authorized same intent resumes partial commit after old command expires',()=>{
  const f=fixture(), i=f.init(), p=acceptCommand(f.args(i,'PREPARE_NORMAL'))
  const original=f.args(p,'COMMIT_NORMAL')
  const accepted=acceptCommand(original)
  // Owner/Core accepted; HEP/Motion still have the prepared checkpoint.
  f.advance(120)
  assert.throws(()=>acceptCommand({...original,now:original.now+120}),/COMMAND_EXPIRED_OR_FUTURE/)
  const renewed=f.args(p,'COMMIT_NORMAL')
  const resumed=acceptCommand(renewed)
  assert.equal(resumed.state.digest,accepted.state.digest)
  assert.equal(resumed.state.revision,accepted.state.revision)
  assert.equal(acceptCommand({...renewed,checkpoint:accepted.checkpoint,floor:accepted.floor}).replayed,true)
  // A different signed intent cannot replace an accepted revision.
  const conflict=f.args(p,'COMMIT_NORMAL','QA_DIFFERENT_OP')
  assert.throws(()=>acceptCommand({...conflict,checkpoint:accepted.checkpoint,floor:accepted.floor}),/STALE_OR_CONFLICTING_COMMAND/)
})
