// Disposable integration worker only. The parent owns the synthetic Owner
// session and performs the real authenticated audit requests.
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { MaintenanceV2Coordinator } from './maintenance-v2-coordinator.mjs'
if(process.env.RULE_A_SYNTHETIC_ONLY!=='true'||!process.send||
   !/^R41_SYNTHETIC_[A-F0-9]+$/.test(process.env.REHAB_MAINTENANCE_V2_DEPLOYMENT??''))
  throw Error('SYNTHETIC_SCOPE_REQUIRED')
let sequence=0
const pending=new Map()
process.on('message',message=>{
  const callback=pending.get(message?.id)
  if(callback){pending.delete(message.id);message.ok?callback.resolve(message.value):callback.reject(Error('PARENT_AUDIT_REJECTED'))}
})
const rpc=(kind,value)=>new Promise((resolve,reject)=>{
  const id=++sequence
  pending.set(id,{resolve,reject})
  process.send({kind,id,value})
})
const coordinator=new MaintenanceV2Coordinator({
  directory:'/qa-policy',deployment:process.env.REHAB_MAINTENANCE_V2_DEPLOYMENT,
  privateKey:createPrivateKey(readFileSync('/qa-signer.pem')),
  publicKey:createPublicKey(readFileSync('/qa-policy/public.pem')),
  readStatuses:()=>rpc('status',null),recordAudit:item=>rpc('audit',item),
  afterDurableWrite:async(phase,revision,mode)=>{
    if((process.env.QA_RELAY07_CRASH_PHASE===phase&&mode==='DRAINING')||
       (process.env.QA_RELAY08_RELEASE_FOCUS==='true'&&phase==='release-authority'&&mode==='NORMAL')){
      process.send({kind:'durable',phase,revision,mode})
      await new Promise(()=>{}) // parent deliberately kills this test child
    }
  }
})
if(process.env.QA_RELAY08_RELEASE_FOCUS==='true')await coordinator.resume()
else await coordinator.freeze()
