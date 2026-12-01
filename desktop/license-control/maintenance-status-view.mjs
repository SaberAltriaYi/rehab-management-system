// Owner-only read model. No decision here authorizes a business mutation.
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {SERVICES,V2_SCHEMA} from './maintenance-v2-policy.mjs'
import {unifiedExpectedVersions,unifiedOwnerStartupBuild} from './unified-release-readback.mjs'

const HEX=/^[a-f0-9]{64}$/
// The selected offline preflight manifest is the only version expectation
// source. Missing or invalid metadata never implies an expected version.
export function candidateExpectedVersions(){
  const unified=unifiedExpectedVersions()
  if(unified)return unified
  const unknown=Object.fromEntries(['owner','core','hep','motion','staff'].map(name=>[name,'候选发布包待核实']))
  try{
    const manifest=JSON.parse(readFileSync(new URL('./candidate-component-manifest.json',import.meta.url),'utf8'))
    if(manifest.schema!=='rehab.r41-candidate-components/1'||!HEX.test(manifest.source?.sha256??''))return unknown
    const file=(component,name,coverage)=>{
      const item=manifest.components?.[component]
      const matches=item?.files?.filter(f=>f.name===name)
      if(item?.coverage!==coverage||matches?.length!==1||!HEX.test(matches[0].sha256))throw Error('INVALID_MANIFEST_COMPONENT')
      return matches[0].sha256
    }
    return {
      owner:'R4.1 候选 · Owner 启动源码 SHA256 '+file('owner','http.mjs','startup-source-only')+'（非整包，正式包待提供）',
      core:'R4.1 候选 JAR SHA256 '+file('core','core-registration-v2.jar','candidate-jar'),
      hep:'R4.1 候选 JAR SHA256 '+file('hep','hep-v2.jar','candidate-jar'),
      motion:'R4.1 候选 overlay：app.py SHA256 '+file('motion','app.py','overlay-only')+'；maintenance.py SHA256 '+file('motion','maintenance.py','overlay-only'),
      staff:'R4.1 组件待提供'
    }
  }catch{return unknown}
}
export function ownerStartupBuild(){
  const unified=unifiedOwnerStartupBuild()
  if(unified)return unified
  return {id:createHash('sha256').update(readFileSync(new URL('./http.mjs',import.meta.url))).digest('hex'),
    kind:'Owner HTTP 启动源文件 SHA256（非整包）',observedAt:Date.now()}
}
function normalize(service,raw,completedAt){
  if(!raw||raw.schema!==V2_SCHEMA||typeof raw.deployment!=='string'||
    !['NORMAL','FROZEN','DRAINING','READY','RECOVERY'].includes(raw.mode)||
    typeof raw.trusted!=='boolean'||!Number.isSafeInteger(raw.revision))return null
  // No raw body, tokens, private paths, signatures or arbitrary exception text.
  return {service,schema:raw.schema,deployment:raw.deployment,mode:raw.mode,
    trusted:raw.trusted,revision:raw.revision,digest:HEX.test(raw.digest??'')?raw.digest:null,
    operationId:typeof raw.operationId==='string'?raw.operationId:null,
    observedAt:completedAt}
}
function bounded(fn){
  let timeout
  return Promise.race([Promise.resolve().then(fn),new Promise((_,reject)=>{
    timeout=setTimeout(()=>reject(Error('STATUS_TIMEOUT')),5000);timeout.unref?.()
  })]).finally(()=>clearTimeout(timeout))
}
export async function readMaintenanceView({gate,readOwner,readPeer,builds={},ownerBuild}){
  const expected=candidateExpectedVersions()
  const start=Date.now()
  const before=gate?.publicationRecords?.()??{shared:null,authority:null,consistent:false}
  const rows=await Promise.all(SERVICES.map(async service=>{
    let state=null,available=false
    try{
      const raw=await bounded(()=>service==='owner'?readOwner():
        typeof readPeer==='function'?readPeer(service):Promise.reject(Error('NO_ADAPTER')))
      available=true
      state=normalize(service,raw,Date.now())
    }catch{/* unavailable, never reuse a NORMAL state */}
    const build=service==='owner'?ownerBuild:builds[service]
    return {service,available,state,expectedVersion:expected[service],
      buildObservation:typeof build?.id==='string'&&build.id.length<=400&&
        typeof build.kind==='string'&&Number.isSafeInteger(build.observedAt)?build:null}
  }))
  const records=gate?.publicationRecords?.()??{shared:null,authority:null,consistent:false}
  const stable=JSON.stringify(before)===JSON.stringify(records)
  return {schema:'rehab.owner-maintenance-view/1',authenticated:true,observedAt:Date.now(),
    startedAt:start,records,stable,services:rows,staff:{expectedVersion:expected.staff,
      buildObservation:builds.staff??null,note:'Staff 不属于四端维护确认；运行镜像必须与统一候选清单分别核实。'}}
}
