// Explicit operator-local configuration. No default deployment, key access,
// listener, trust change or service mutation. Validate before any IO to Docker.
import { readFileSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, basename, dirname } from 'node:path'
import { readExpectedRelease } from './unified-release-readback.mjs'

const services=['staff','core','hep','motion']
const HEX=/^[a-f0-9]{64}$/
const ID=/^[a-f0-9]{64}$/
const IMAGE=/^sha256:[a-f0-9]{64}$/
const PROJECT=/^[a-z0-9][a-z0-9_-]{0,79}$/
const DEPLOYMENT=/^[A-Za-z0-9_-]{8,80}$/
function fail(code){throw Error(code)}
function object(v){return v!==null&&typeof v==='object'&&!Array.isArray(v)}
function absolute(v){return typeof v==='string'&&isAbsolute(v)&&!v.includes('\0')}
export function validateControlConfig(c) {
  if(!object(c)||c.schema!=='rehab.r41.operator-config/1'||
      typeof c.project!=='string'||!PROJECT.test(c.project)||
      typeof c.deployment!=='string'||!DEPLOYMENT.test(c.deployment))fail('CONTROL_TARGET_INVALID')
  const keys=['schema','project','deployment','origin','dockerExecutable','dockerSocket','ownerCaFile',
    'policyDirectory','publicKeyFile','privateKeyFile','ownerStateFile','receiptDirectory','releaseManifestFile','releaseManifestSha256']
  if(Object.keys(c).some(k=>!keys.includes(k)))fail('CONTROL_CONFIG_UNKNOWN_FIELD')
  if(typeof c.origin!=='string'||!/^https:\/\/127\.0\.0\.1:[0-9]{4,5}$/.test(c.origin))fail('CONTROL_ORIGIN_INVALID')
  const origin=new URL(c.origin)
  if(Number(origin.port)<1024||Number(origin.port)>65535)fail('CONTROL_ORIGIN_INVALID')
  for(const key of ['dockerExecutable','dockerSocket','ownerCaFile'])
    if(!absolute(c[key]))fail('CONTROL_PATH_REQUIRED')
  // Read-only status can be used before the V2 key and release are available.
  const optional=['policyDirectory','publicKeyFile','privateKeyFile','ownerStateFile','receiptDirectory','releaseManifestFile']
  for(const key of optional)if(c[key]!==undefined&&!absolute(c[key]))fail('CONTROL_PATH_REQUIRED')
  if(c.releaseManifestSha256!==undefined&&!HEX.test(c.releaseManifestSha256))fail('CONTROL_MANIFEST_PIN_INVALID')
  return {...c}
}
function boundedRegular(path,max) {
  if(!absolute(path))fail('CONTROL_PATH_REQUIRED')
  const st=lstatSync(path)
  if(!st.isFile()||st.isSymbolicLink()||st.size>max||realpathSync(path)!==path)fail('CONTROL_FILE_INVALID')
  return readFileSync(path)
}
export function loadControlConfig(path) {
  return validateControlConfig(JSON.parse(boundedRegular(path,65536)))
}
export function localDockerCommand(config) {
  const executable=realpathSync(config.dockerExecutable),socket=realpathSync(config.dockerSocket)
  if(basename(executable)!=='docker'||!statSync(executable).isFile()||!statSync(socket).isSocket())
    fail('CONTROL_LOCAL_DOCKER_REQUIRED')
  const env=Object.fromEntries(['HOME','PATH','TMPDIR','LANG','LC_ALL']
    .filter(k=>typeof process.env[k]==='string').map(k=>[k,process.env[k]]))
  return {executable,socket,env}
}
export function readControlCA(config){return boundedRegular(config.ownerCaFile,1024*1024)}
export function parseContainerSnapshot(raw,project) {
  const rows={}
  const lines=raw.trim().split(/\r?\n/)
  if(lines.length!==services.length)fail('CONTROL_CONTAINER_SET')
  for(const line of lines){
    const [id,image,running,p,service,network,...extra]=line.split('|')
    if(extra.length||!ID.test(id)||!IMAGE.test(image)||running!=='true'||p!==project||
      !services.includes(service)||Object.hasOwn(rows,service))fail('CONTROL_CONTAINER_IDENTITY')
    rows[service]={id,image,network}
  }
  if(['core','hep','motion'].some(s=>rows[s].network!=='container:'+rows.staff.id))
    fail('CONTROL_STAFF_ANCHOR_MISMATCH')
  return Object.fromEntries(services.map(s=>[s,rows[s]]))
}
export function assertStableSnapshot(before,after) {
  if(JSON.stringify(before)!==JSON.stringify(after))fail('CONTROL_RUNTIME_CHANGED')
}
export function requireMutationTarget(config,snapshot) {
  // No key file is opened here. Authentication remains in the existing CLI.
  for(const key of ['policyDirectory','publicKeyFile','privateKeyFile','ownerStateFile',
    'receiptDirectory','releaseManifestFile'])if(!absolute(config[key]))fail('CONTROL_MUTATION_CONFIG_REQUIRED')
  const m=readExpectedRelease(boundedRegular(config.releaseManifestFile,1048576),config.releaseManifestSha256)
  if(m.releaseReady!==true)fail('CONTROL_RELEASE_NOT_READY')
  for(const s of services)if(snapshot[s]?.image!==m.components[s].imageId)fail('CONTROL_RELEASE_IMAGE_MISMATCH')
  const r=lstatSync(config.receiptDirectory)
  if(!r.isDirectory()||r.isSymbolicLink()||realpathSync(config.receiptDirectory)!==config.receiptDirectory||
      r.uid!==process.getuid()||(r.mode&0o077)!==0)fail('CONTROL_PRIVATE_RECEIPT_DIRECTORY_REQUIRED')
  // Genesis remains excluded from this CLI. The installer must establish the
  // independent authority using its own authorized procedure.
  if(dirname(config.ownerStateFile)===config.policyDirectory||
    config.privateKeyFile===config.publicKeyFile)fail('CONTROL_STATE_LAYOUT_INVALID')
  return m
}
export function verifyAuthenticatedOwnerBuild(view,m) {
  const row=view?.services?.find(r=>r.service==='owner')
  if(view?.schema!=='rehab.owner-maintenance-view/1'||view.authenticated!==true||
     row?.buildObservation?.id!==m.components.owner.runtimeTreeSha256)
    fail('CONTROL_OWNER_BUILD_MISMATCH')
}
