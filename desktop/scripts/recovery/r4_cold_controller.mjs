// Cold-operation coordinator, not an authentication provider or live-R4 adapter.
// No command execution, credential acquisition, trust/role changes, or deployment
// discovery here. A real adapter must implement an authenticated exclusive barrier
// and preserve identities. The supplied executable rehearsal is synthetic only.
import { createHash, randomBytes } from 'node:crypto'
import { open, readFile, rename, lstat, realpath, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const SCHEMA='rehab.r4.cold-operation/1'
// Stop clients before their shared Staff network namespace and databases.
// Ingress is closed independently before this sequence.
const ORDER=['owner','core','hep','motion','staff','core-db','hep-db','redis']
const canonical=v=>JSON.stringify(v)
const hash=v=>createHash('sha256').update(canonical(v)).digest('hex')
function check(ok,code){if(!ok)throw Error(code)}
async function syncDirectory(p){
  const f=await open(p,'r');try{await f.sync()}finally{await f.close()}
}
async function privateDirectory(p){
  const s=await lstat(p)
  check(s.isDirectory()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid()&&await realpath(p)===p,'PRIVATE_OPERATION_DIRECTORY_REQUIRED')
}
async function writeJournal(file,record){
  const temp=join(dirname(file),'.journal-'+randomBytes(8).toString('hex'))
  const f=await open(temp,'wx',0o600)
  try{await f.writeFile(canonical(record)+'\n');await f.sync()}finally{await f.close()}
  await rename(temp,file);await syncDirectory(dirname(file))
}
async function readJournal(file){
  const s=await lstat(file)
  check(s.isFile()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid()&&s.size<128*1024,'INVALID_OPERATION_JOURNAL')
  const r=JSON.parse(await readFile(file,'utf8'))
  check(r.schema===SCHEMA&&r.scope==='synthetic-rehearsal'&&Array.isArray(r.initial)&&
    r.initial.length===ORDER.length&&r.initial.map(x=>x.service).join('|')===ORDER.join('|')&&
    r.identityDigest===hash(r.initial.map(x=>x.identity)),'INVALID_OPERATION_JOURNAL')
  return r
}
function alive(pid){
  if(!Number.isSafeInteger(pid)||pid<2)return true
  try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
async function lock(dir,name){
  const p=join(dir,name),f=await open(p,'wx',0o600)
  try{await f.writeFile(JSON.stringify({pid:process.pid})+'\n');await f.sync()}
  finally{await f.close()}
  await syncDirectory(dir)
  return async()=>{await unlink(p);await syncDirectory(dir)}
}
function validateRows(rows){
  check(Array.isArray(rows)&&rows.length===ORDER.length&&rows.map(x=>x.service).join('|')===ORDER.join('|'),'SERVICE_SET_MISMATCH')
  const ids=rows.map(x=>x.identity)
  check(ids.every(x=>typeof x==='string'&&x.length>0)&&new Set(ids).size===ids.length,'SOURCE_IDENTITY_MISMATCH')
  for(const x of rows)check(typeof x.running==='boolean'&&typeof x.restartPolicy==='string'&&typeof x.generation==='string','SOURCE_STATE_INCOMPLETE')
  return rows
}
async function observed(adapter,record){
  const rows=validateRows(await adapter.readServices())
  check(hash(rows.map(x=>x.identity))===record.identityDigest,'SOURCE_IDENTITY_CHANGED')
  return rows
}
async function setPhase(file,r,phase){
  r.phase=phase;r.updatedAt=new Date().toISOString();await writeJournal(file,r)
}
function original(r,service){return r.initial.find(x=>x.service===service)}
function current(rows,service){return rows.find(x=>x.service===service)}

// Each action's intent is persisted before mutation. Recovery is explicit,
// independent of the previous process and idempotent after abrupt termination.
async function restoreOriginal(adapter,file,r){
  await setPhase(file,r,'RESTORING_ORIGINAL')
  await observed(adapter,r)
  // Never change a service that was not in this operation's journal.
  for(const service of [...ORDER].reverse()){
    const before=original(r,service)
    if(!r.stopIntent.includes(service))continue
    const now=current(await observed(adapter,r),service)
    check(before.running,'INVALID_STOP_INTENT')
    if(!now.running){
      check(now.generation===before.generation,'STOPPED_GENERATION_CHANGED')
      await adapter.start(service,before.identity)
    }
    const after=current(await observed(adapter,r),service)
    check(after.running,'SOURCE_RESTART_FAILED')
    await adapter.awaitReady(service,before.identity)
  }
  for(const service of [...ORDER].reverse()){
    if(!r.holdIntent.includes(service))continue
    const before=original(r,service), now=current(await observed(adapter,r),service)
    if(now.restartPolicy!==before.restartPolicy){
      check(now.restartPolicy==='no','RESTART_POLICY_CHANGED_EXTERNALLY')
      await adapter.restoreRestart(service,before.identity,before.restartPolicy)
    }
  }
  // Admission release is last: Owner auth/audit and workers belong to the
  // source barrier, not a policy renewal or a synthetic NORMAL flag.
  if(r.admissionIntent)await adapter.releaseAdmission(r.operationId)
  const end=await observed(adapter,r)
  for(const before of r.initial){
    const after=current(end,before.service)
    check(before.running===after.running&&before.restartPolicy===after.restartPolicy,'ORIGINAL_STATE_NOT_RESTORED')
  }
  await setPhase(file,r,'ORIGINAL_RESTORED')
}

export async function runColdBackup({directory,adapter,capture}){
  // This implementation is intentionally not a production admission path.
  // A supported Owner-authenticated adapter and real host recovery provider
  // are still required before a production controller can be enabled.
  check(adapter.scope==='synthetic-rehearsal','PRODUCTION_ADAPTER_NOT_ADMITTED')
  await privateDirectory(directory)
  const unlock=await lock(directory,'operation.lock')
  const file=join(directory,'operation.json')
  let r, safeToUnlock=false
  try{
    try{await lstat(file);throw Error('OPERATION_JOURNAL_ALREADY_EXISTS')}
    catch(e){if(e.code!=='ENOENT')throw e}
    const initial=validateRows(await adapter.readServices())
    r={schema:SCHEMA,scope:adapter.scope,operationId:randomBytes(16).toString('hex'),
      pid:process.pid,identityDigest:hash(initial.map(x=>x.identity)),initial,
      holdIntent:[],stopIntent:[],admissionIntent:false,phase:'PINNED'}
    await writeJournal(file,r)
    r.admissionIntent=true;await setPhase(file,r,'ADMISSION_CLOSING')
    await adapter.closeAdmission(r.operationId)
    await adapter.drain(r.operationId)
    // Disallow auto-start before stopping any writer.
    for(const before of initial){
      r.holdIntent.push(before.service);await setPhase(file,r,'HOLDING_RESTART')
      await adapter.holdRestart(before.service,before.identity)
      const now=current(await observed(adapter,r),before.service)
      check(now.restartPolicy==='no'&&now.running===before.running&&now.generation===before.generation,'RESTART_HOLD_FAILED')
    }
    for(const service of ORDER){
      const before=original(r,service)
      if(!before.running)continue
      r.stopIntent.push(service);await setPhase(file,r,'STOPPING_'+service)
      await adapter.stopCleanly(service,before.identity)
      const now=current(await observed(adapter,r),service)
      check(!now.running&&now.cleanExit===true&&now.generation===before.generation,'WRITER_NOT_CLEANLY_STOPPED')
    }
    const cold=async()=>{
      await adapter.assertAdmissionClosed(r.operationId)
      const rows=await observed(adapter,r)
      for(const before of initial){
        const now=current(rows,before.service)
        check(!now.running&&now.restartPolicy==='no'&&now.generation===before.generation&&
          (!before.running||now.cleanExit===true),'COLD_BARRIER_LOST')
      }
      await adapter.assertNoOtherWriters(rows)
      return {digest:hash(rows.map(x=>[x.identity,x.generation,x.restartPolicy]))}
    }
    await cold();await setPhase(file,r,'COLD_CAPTURE')
    const result=await capture(cold)
    await cold()
    await setPhase(file,r,'CAPTURE_FINISHED')
    await restoreOriginal(adapter,file,r)
    safeToUnlock=true
    return {result,originalRestored:true,applicationRecoveryVerified:false}
  }catch(e){
    if(r)await restoreOriginal(adapter,file,r)
    safeToUnlock=true
    throw e
  }finally{
    // If recovery itself failed, retain the operation lock and journal. A
    // later operator must explicitly recover; never imply safe completion.
    if(safeToUnlock||!r)await unlock()
  }
}

export async function recoverInterrupted({directory,adapter}){
  check(adapter.scope==='synthetic-rehearsal','PRODUCTION_ADAPTER_NOT_ADMITTED')
  await privateDirectory(directory)
  const file=join(directory,'operation.json'),r=await readJournal(file)
  check(!alive(r.pid),'OPERATION_PROCESS_STILL_RUNNING')
  const unlock=await lock(directory,'recovery.lock')
  try{
    const originalLock=join(directory,'operation.lock')
    const previous=JSON.parse(await readFile(originalLock,'utf8'))
    check(previous.pid===r.pid&&!alive(previous.pid),'OPERATION_LOCK_IDENTITY_CHANGED')
    await restoreOriginal(adapter,file,r)
    await unlink(originalLock);await syncDirectory(directory)
    return {originalRestored:true,applicationRecoveryVerified:false}
  }finally{await unlock()}
}
