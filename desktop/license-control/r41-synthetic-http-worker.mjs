// Actual Owner HTTP process for the pre-existing disposable integration
// namespace. The parent provisions the synthetic identity once; restart
// reuses the same database and vault, never the installed Owner identity.
import {readFileSync} from 'node:fs'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault} from './security.mjs'
import {createOwnerControlServer} from './http.mjs'
import {ownerStatusGateway,readBusinessPeer} from './r41-synthetic-topology.mjs'
if(process.env.RULE_A_SYNTHETIC_ONLY!=='true'||!process.send)
  throw Error('SYNTHETIC_SCOPE_REQUIRED')
let server,store
process.once('message',async message=>{
  try{
    const key=Buffer.from(message.vault,'base64')
    store=new OwnerLicenseStore('/qa-data/owner.sqlite')
    const service=new OwnerLicensingService(store,new SecretVault(key))
    key.fill(0)
    if(!service.hasOwner)throw Error('SYNTHETIC_OWNER_NOT_PROVISIONED')
    server=createOwnerControlServer(service,{tlsOptions:{
      key:readFileSync('/qa-tls/server.key'),cert:readFileSync('/qa-tls/server.crt')
    },maintenanceBuildObservations:JSON.parse(process.env.QA_RELAY08_BUILD_OBSERVATIONS??'{}'),
    maintenanceStatusReadback:process.env.QA_RELAY08_RELEASE_FOCUS==='true'?async service=>{
      const port={core:48080,hep:8088,motion:8806}[service]
      if(!port)throw Error('UNKNOWN_SERVICE')
      const response=await fetch('http://127.0.0.1:'+port+'/internal/v6/maintenance/status',
        {redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500)})
      if(!response.ok)throw Error('STATUS_UNAVAILABLE')
      const b=await response.json()
      if(b.scope!=='EFFECTIVE_ADMISSION')throw Error('STATUS_SCOPE')
      return {...b,operationId:b.operation_id}
    }:undefined,maintenancePeerReadback:async()=>Promise.all([
      ['core',48080],['hep',8088],['motion',8806]
    ].map(async([service,port])=>{
      const started=Date.now()
      const endpoint=process.env.QA_RELAY06_LIVE_GATE==='true'?'local-status':'status'
      let b
      if(process.env.QA_RELAY07_TOPOLOGY==='true')b=await readBusinessPeer(service)
      else{
        const response=await fetch('http://127.0.0.1:'+port+'/internal/v6/maintenance/'+endpoint,
          {redirect:'error',cache:'no-store',signal:AbortSignal.timeout(2000)})
        if(!response.ok)throw Error('PEER_STATUS_UNAVAILABLE_'+service)
        b=await response.json()
      }
      const row={service,schema:b.schema,deployment:b.deployment,mode:b.mode,
        trusted:b.trusted,revision:b.revision,digest:b.digest,operationId:b.operation_id}
      console.log('V2_LIVE_PEER '+JSON.stringify({...row,started,finished:Date.now()}))
      return row
    }))})
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(9444,'127.0.0.1',resolve)})
    if(process.env.QA_RELAY07_TOPOLOGY==='true')await ownerStatusGateway()
    process.send({ready:true,pid:process.pid})
  }catch{process.send({ready:false});process.exitCode=1;process.disconnect()}
})
function shutdown(){
  if(server?.listening)server.close(()=>{store?.close();process.exit(0)})
  else{store?.close();process.exit(0)}
}
process.on('SIGTERM',shutdown)
process.on('disconnect',shutdown)
