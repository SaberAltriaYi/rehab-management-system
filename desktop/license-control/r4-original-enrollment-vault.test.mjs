// Synthetic exact-byte compatibility with original owner-enroll.mjs.
// Never inspect the installed encrypted reference or Keychain.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createCipheriv,scryptSync,randomBytes,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {SecretVault,totpAt} from './security.mjs'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {openOriginalR4VaultReference} from './r4-original-enrollment-vault.mjs'

function originalEnvelope(pass,bytes){
  const salt=randomBytes(16),nonce=randomBytes(12),key=scryptSync(pass,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024})
  try{
    const c=createCipheriv('aes-256-gcm',key,nonce)
    c.setAAD(Buffer.from('rehab-r8-owner-recovery/1'))
    const ciphertext=Buffer.concat([c.update(bytes),c.final()])
    return {schema:'rehab-r8-owner-recovery/1',kdf:'scrypt-N65536-r8-p1',cipher:'AES-256-GCM',
      salt:salt.toString('base64'),nonce:nonce.toString('base64'),tag:c.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}
  }finally{key.fill(0)}
}
test('original enrollment vault envelope restores original MFA and signer without key export',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'r4-original-vault-qa-')))
  const master=randomBytes(32),encoded=Buffer.from(master.toString('base64url'))
  const pass=randomBytes(32).toString('hex'),doc=originalEnvelope(pass,encoded),bytes=Buffer.from(JSON.stringify(doc)+'\n')
  let store
  try{
    const original=new SecretVault(master);master.fill(0);encoded.fill(0)
    const file=join(root,'owner.sqlite')
    store=new OwnerLicenseStore(file)
    const service=new OwnerLicensingService(store,original)
    const username='fixtureoriginal',password=randomBytes(24).toString('hex')
    const before=Date.now()-60000
    const {mfaSecret}=await service.provisionOwner({username,password,nowMs:before})
    const session=await service.login({username,password,totp:totpAt(mfaSecret,Math.floor(before/30000)),nowMs:before})
    const issuer=service.rotateKey({token:session.token,nowMs:before})
    service.logout(session.token,before);store.close();store=null
    const recovered=openOriginalR4VaultReference(bytes,pass)
    assert.ok(recovered instanceof SecretVault)
    assert.deepEqual(Object.keys(recovered),[])
    store=new OwnerLicenseStore(file)
    const restored=new OwnerLicensingService(store,recovered)
    const now=Date.now()
    const auth=await restored.login({username,password,totp:totpAt(mfaSecret,Math.floor(now/30000)),nowMs:now})
    assert.ok(auth.token)
    const row=restored.db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
    assert.equal(row.kid,issuer.kid)
    const challenge=randomBytes(32)
    assert.ok(verify(null,challenge,createPublicKey(issuer.publicKeyPem),
      sign(null,challenge,createPrivateKey(recovered.decrypt(row.private_encrypted,'issuer-key:'+row.kid)))))
    restored.logout(auth.token,now);assert.ok(store.verifyAuditChain())
    console.log(JSON.stringify({scope:'synthetic exact original enrollment envelope',sameOwnerMfa:true,
      sameIssuer:issuer.kid,originalSignerVerified:true,rawKeyExported:false,installedReferenceRead:false,productionAdmitted:false}))
  }finally{store?.close();master.fill(0);encoded.fill(0);bytes.fill(0);await rm(root,{recursive:true,force:true})}
})
test('original enrollment envelope rejects wrong passphrase, tampering and non-vault payloads',()=>{
  const pass=randomBytes(32).toString('hex'),encoded=Buffer.from(randomBytes(32).toString('base64url'))
  const doc=originalEnvelope(pass,encoded),bytes=d=>Buffer.from(JSON.stringify(d))
  assert.throws(()=>openOriginalR4VaultReference(bytes(doc),randomBytes(32).toString('hex')),/AUTHENTICATION_FAILED/)
  const tag=Buffer.from(doc.tag,'base64');tag[0]^=1
  assert.throws(()=>openOriginalR4VaultReference(bytes({...doc,tag:tag.toString('base64')}),pass),/AUTHENTICATION_FAILED/)
  assert.throws(()=>openOriginalR4VaultReference(bytes({...doc,kdf:'different'}),pass),/FORMAT/)
  assert.throws(()=>openOriginalR4VaultReference(bytes({...doc,extra:true}),pass),/FORMAT/)
  assert.throws(()=>openOriginalR4VaultReference(bytes(originalEnvelope(pass,Buffer.from('not-a-vault'))),pass),/FORMAT/)
  assert.throws(()=>openOriginalR4VaultReference(bytes(originalEnvelope(pass,Buffer.alloc(43,0xff))),pass),/VAULT_FORMAT/)
  encoded.fill(0)
})
