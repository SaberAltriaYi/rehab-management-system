// Owner store's encrypted state section for the independent recovery component.
// Not a command, authorization provider, vault export, or full R4 backup.
// Only a separately admitted caller may supply its fixed private locations and
// qualified cold-barrier check. No private key, vault key, or session is
// decrypted by this module. The SQLite file is streamed opaquely to encryption.
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, constants } from 'node:fs'
import { lstat, open, realpath, mkdir, readdir, link, unlink, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { OwnerLicenseStore } from './store.mjs'
import { SecretVault } from './security.mjs'
import { captureColdArchive, restoreColdArchive } from '../scripts/recovery/r4_cold_archive.mjs'

const SECTION=['owner-state']
const BOTH=['owner-state','owner-vault-reference']
const digest=x=>createHash('sha256').update(x).digest('hex')
const HEX=/^[a-f0-9]{64}$/
function requireThat(ok,code){if(!ok)throw Error(code)}
async function privatePath(path,directory){
  const s=await lstat(path)
  requireThat(await realpath(path)===path&&!s.isSymbolicLink()&&s.uid===process.getuid()&&
    (s.mode&0o077)===0&&(directory?s.isDirectory():s.isFile()),'OWNER_STATE_PATH_NOT_PRIVATE')
  return s
}
async function absent(path){
  try{await lstat(path);return false}catch(e){if(e.code==='ENOENT')return true;throw e}
}
async function noSidecars(file){
  for(const suffix of ['-wal','-shm','-journal'])
    requireThat(await absent(file+suffix),'OWNER_STATE_NOT_CLOSED')
}
const pin=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':')
async function hashFile(file){
  const hash=createHash('sha256')
  for await(const b of createReadStream(file,{flags:constants.O_RDONLY|constants.O_NOFOLLOW}))hash.update(b)
  return hash.digest('hex')
}
async function fsyncPath(path){
  const f=await open(path,'r');try{await f.sync()}finally{await f.close()}
}

// Read only existing public signer information, aggregate counts and
// audit integrity. No SELECT of credential columns or decryption.
async function inspectClosed(file){
  requireThat(basename(file)==='owner.sqlite','OWNER_STATE_FILENAME')
  await privatePath(dirname(file),true)
  const before=await privatePath(file,false)
  requireThat(before.nlink===1&&before.size>0,'OWNER_STATE_FILE_INVALID')
  await noSidecars(file)
  // A normal SQLite read-only open of a WAL-mode database may create
  // -wal/-shm sidecars. Only inspect an already cold, sidecar-free file
  // using immutable mode; the admitted executor must maintain that barrier.
  const uri=pathToFileURL(file)
  uri.searchParams.set('immutable','1')
  const db=new DatabaseSync(uri.href,{readOnly:true})
  let publicState
  try{
    db.exec('PRAGMA query_only=ON')
    requireThat(db.prepare('PRAGMA quick_check').get().quick_check==='ok','OWNER_STATE_INTEGRITY')
    requireThat(OwnerLicenseStore.prototype.verifyAuditChain.call({db}),'OWNER_STATE_AUDIT_CHAIN')
    const counts={}
    for(const t of ['owner_identity','signing_keys','applications','entitlements','installations','audit_events'])
      counts[t]=db.prepare('SELECT count(*) AS n FROM '+t).get().n
    requireThat(counts.owner_identity===1,'OWNER_STATE_IDENTITY_MISSING')
    const signers=db.prepare('SELECT kid,public_pem,status FROM signing_keys ORDER BY kid').all()
    requireThat(signers.filter(x=>x.status==='ACTIVE').length===1,'OWNER_STATE_ACTIVE_SIGNER')
    const last=db.prepare('SELECT seq,chain_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get()
    publicState={counts,signerSetDigest:digest(JSON.stringify(signers)),
      auditSequence:last?.seq??0,auditHead:last?.chain_hash??'0'.repeat(64)}
  }finally{db.close()}
  await noSidecars(file)
  const sha256=await hashFile(file)
  await noSidecars(file)
  requireThat(pin(await privatePath(file,false))===pin(before),'OWNER_STATE_SOURCE_CHANGED')
  return {filePin:pin(before),sha256,publicState,
    digest:digest(JSON.stringify({sha256,publicState}))}
}

// Partial archive only. The cold barrier is independently owned by the
// executor; a closed SQLite file is not evidence that all R4 writers stopped.
async function captureOwner({sourceFile,destination,snapshot,passphrase,assertCold},binding,vault){
  requireThat(typeof assertCold==='function','OWNER_STATE_COLD_BARRIER_REQUIRED')
  await assertCold()
  const initial=await inspectClosed(sourceFile)
  const context=binding?{snapshot,sourceDigest:binding.sourceDigest,targetDigest:binding.targetDigest,
    ownerStateDigest:initial.digest}:null
  if(context)requireThat(vault instanceof SecretVault,'OWNER_VAULT_CUSTODIAN_REQUIRED')
  const sealed=context?Buffer.from(JSON.stringify(vault.sealRecoveryReference(passphrase,context))):null
  const archiveDigest=context?digest(JSON.stringify(context)):initial.digest
  const check=async()=>{
    await assertCold()
    const current=await inspectClosed(sourceFile)
    requireThat(current.filePin===initial.filePin&&current.digest===initial.digest,'OWNER_STATE_SOURCE_CHANGED')
    await assertCold()
    return {digest:archiveDigest}
  }
  const source={readPinnedColdState:check,
    async openSection(name){
      await check()
      requireThat(name==='owner-state'||(sealed&&name==='owner-vault-reference'),'OWNER_STATE_SECTION')
      const stream=name==='owner-state'?createReadStream(sourceFile,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})
        :Readable.from([sealed])
      return {stream,async finish(){await check()},async cancel(){stream.destroy()}}
    }}
  const result=await captureColdArchive({destination,snapshot,passphrase,source,requiredSections:context?BOTH:SECTION})
  return {...result,ownerStateDigest:initial.digest,publicState:initial.publicState,
    archiveDigest,vaultReferenceIncluded:Boolean(context),fullDeploymentRecoveryVerified:false}
}
export async function captureClosedOwnerState(args){return captureOwner(args,null,null)}
export async function captureClosedOwnerStateAndVault(args,binding,vault){return captureOwner(args,binding,vault)}

// Restore only into a newly reserved, private, detached directory. No
// existing Owner DB, Keychain item, or application identity is modified.
// The original vault reference must be restored separately by its custodian.
async function restoreOwner({directory,snapshot,passphrase,targetDirectory,expectedOwnerStateDigest,assertDetached},binding){
  requireThat(typeof assertDetached==='function','OWNER_STATE_TARGET_ADMISSION_REQUIRED')
  requireThat(HEX.test(expectedOwnerStateDigest),'OWNER_STATE_EXPECTED_DIGEST_REQUIRED')
  const context=binding?{snapshot,sourceDigest:binding.sourceDigest,targetDigest:binding.targetDigest,
    ownerStateDigest:expectedOwnerStateDigest}:null
  const expectedArchiveDigest=context?digest(JSON.stringify(context)):expectedOwnerStateDigest
  await assertDetached()
  await privatePath(dirname(targetDirectory),true)
  requireThat(await absent(targetDirectory),'OWNER_STATE_TARGET_EXISTS')
  await mkdir(targetDirectory,{mode:0o700})
  const targetPin=await privatePath(targetDirectory,true)
  const stage=join(targetDirectory,'.restore-'+randomBytes(8).toString('hex'))
  const final=join(targetDirectory,'owner.sqlite')
  let finished=false, stageOwned=false, receipt, restoredVault
  const assertTarget=async()=>{
    await assertDetached()
    const s=await privatePath(targetDirectory,true)
    requireThat(s.dev===targetPin.dev&&s.ino===targetPin.ino&&await absent(final),'OWNER_STATE_TARGET_CHANGED')
    requireThat((await readdir(targetDirectory)).every(n=>n===basename(stage)),'OWNER_STATE_TARGET_NOT_EMPTY')
  }
  try{
    const target={
      async assertIndependent(sourceDigest){
        await assertTarget()
        requireThat(sourceDigest===expectedArchiveDigest,'OWNER_STATE_ARCHIVE_IDENTITY')
      },
      async openSection(name){
        requireThat(name==='owner-state'||(context&&name==='owner-vault-reference'),'OWNER_STATE_SECTION')
        await assertTarget()
        if(name==='owner-vault-reference'){
          const chunks=[];let bytes=0
          const stream=new Writable({write(b,_encoding,cb){
            bytes+=b.length
            if(bytes>4096)cb(Error('OWNER_VAULT_REFERENCE_TOO_LARGE'))
            else{chunks.push(Buffer.from(b));cb()}
          }})
          return {stream,async finish(){
            restoredVault=SecretVault.restoreRecoveryReference(JSON.parse(Buffer.concat(chunks).toString('utf8')),passphrase,context)
            await assertTarget()
          },async cancel(){stream.destroy()}}
        }
        await mkdir(stage,{mode:0o700})
        stageOwned=true
        const candidate=join(stage,'owner.sqlite')
        const stream=createWriteStream(candidate,{flags:'wx',mode:0o600})
        return {stream,async finish(){
          await fsyncPath(candidate)
          const state=await inspectClosed(candidate)
          requireThat(state.digest===expectedOwnerStateDigest,'OWNER_STATE_RESTORED_DIGEST_MISMATCH')
          await assertTarget()
          receipt={ownerStateDigest:state.digest,publicState:state.publicState}
          finished=true
        },async cancel(){stream.destroy()}}
      }}
    await restoreColdArchive({directory,snapshot,passphrase,target,requiredSections:context?BOTH:SECTION})
    requireThat(finished&&receipt&&(!context||restoredVault),'OWNER_STATE_RESTORE_INCOMPLETE')
    await assertTarget()
    const candidate=join(stage,'owner.sqlite')
    await link(candidate,final);await unlink(candidate)
    await fsyncPath(targetDirectory)
    const result={...receipt,ownerStateRestored:true,vaultReferenceRestored:Boolean(context),
      applicationRecoveryVerified:false,fullDeploymentRecoveryVerified:false}
    // Recovered object is for the detached local service only.
    // Never serialize the vault into evidence or IPC.
    return context?{receipt:result,vault:restoredVault}:result
  }finally{
    // Clean only the newly-created private staging directory, never source
    // state or an existing target. Retain failed target for explicit review.
    if(stageOwned)await rm(stage,{recursive:true,force:true})
  }
}
export async function restoreDetachedOwnerState(args){return restoreOwner(args,null)}
export async function restoreDetachedOwnerStateAndVault(args,binding){return restoreOwner(args,binding)}
