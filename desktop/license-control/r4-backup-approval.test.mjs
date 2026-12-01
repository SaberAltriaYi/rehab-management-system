import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault,totpAt} from './security.mjs'
import {backupPlanDigest,recordBackupApproval,verifyBackupApproval} from './r4-backup-approval.mjs'

const digest=()=>randomBytes(32).toString('hex')
const now=Date.now()
const plan=(action='BACKUP_ONLY')=>({operationId:randomBytes(16).toString('hex'),
  action,deployment:'R8_R4_CLEAN_20261127',sourceDigest:digest(),targetDigest:digest(),
  capacityDigest:digest(),recoveryProviderDigest:digest(),expiresAtMs:now+90000})

test('real Owner MFA and signed audit proof bind exact scope, but never authorize execution',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'r41-backup-proof-test-'))
  let store
  try{
    store=new OwnerLicenseStore(join(dir,'synthetic.sqlite'))
    const service=new OwnerLicensingService(store,new SecretVault(randomBytes(32)))
    const password='Synthetic-Only-Owner-Password-123!'
    const {mfaSecret}=await service.provisionOwner({username:'owneradmin',password,nowMs:now})
    const {token}=await service.login({username:'owneradmin',password,totp:totpAt(mfaSecret,Math.floor(now/30000)),nowMs:now})
    service.rotateKey({token,nowMs:now})
    const p=plan(), args={service,token,preparedPlan:p,operationId:p.operationId,
      planDigest:backupPlanDigest(p),confirmation:p.action,nowMs:now+1000}
    assert.throws(()=>recordBackupApproval({...args,token:'invalid'}),/OWNER_UNAUTHORIZED/)
    assert.throws(()=>recordBackupApproval({...args,confirmation:'RESTORE_INDEPENDENT'}),/CONFIRMATION_MISMATCH/)
    assert.throws(()=>recordBackupApproval({...args,planDigest:digest()}),/CONFIRMATION_MISMATCH/)
    assert.throws(()=>recordBackupApproval({...args,nowMs:now+95000}),/PLAN_EXPIRED/)
    const receipt=recordBackupApproval(args)
    const trustedIssuerKeys=service.trustedIssuerKeys()
    const verification={receipt,expectedPlan:p,trustedIssuerKeys,nowMs:now+2000}
    assert.deepEqual(verifyBackupApproval(verification),{approvalVerified:true,
      operationId:p.operationId,planDigest:backupPlanDigest(p),executable:false})
    assert.throws(()=>recordBackupApproval(args),/ALREADY_APPROVED/)
    assert.throws(()=>verifyBackupApproval({...verification,expectedPlan:{...p,targetDigest:digest()}}),/SCOPE_MISMATCH/)
    assert.throws(()=>verifyBackupApproval({...verification,expectedPlan:{...p,action:'RESTORE_INDEPENDENT'}}),/SCOPE_MISMATCH/)
    assert.throws(()=>verifyBackupApproval({...verification,nowMs:p.expiresAtMs}),/EXPIRED/)
    assert.throws(()=>verifyBackupApproval({...verification,trustedIssuerKeys:[]}),/UNTRUSTED_ISSUER/)
    const changed=structuredClone(receipt);changed.event.record.details.planDigest=digest()
    assert.throws(()=>verifyBackupApproval({...verification,receipt:changed}),/EVENT_MISMATCH/)
    const later=plan();later.expiresAtMs=now+200000
    assert.throws(()=>recordBackupApproval({...args,preparedPlan:later,operationId:later.operationId,
      confirmation:later.action,planDigest:backupPlanDigest(later),nowMs:now+130000}),/STEP_UP_REQUIRED/)
    assert.equal(store.verifyAuditChain(),true)
    // No running Owner service is needed to verify an already recorded proof.
    store.close();store=null
    assert.equal(verifyBackupApproval(verification).approvalVerified,true)
  }finally{store?.close();rmSync(dir,{recursive:true,force:true})}
})

test('plan rejects path or extra fields, same source and target, and unrelated deployment',()=>{
  const p=plan()
  for(const q of [{...p,path:'/tmp/not-admitted'},{...p,targetDigest:p.sourceDigest},
    {...p,deployment:'OTHER'}, {...p,action:'RENEW_LICENSE'}])
    assert.throws(()=>backupPlanDigest(q),/INVALID_BACKUP_PLAN/)
})
