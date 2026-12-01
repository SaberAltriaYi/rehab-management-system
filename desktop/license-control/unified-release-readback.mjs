// Detached expected manifest, independent runtime byte readback. Display
// evidence only: never grants write admission or approves installation.
import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {fileURLToPath} from 'node:url'
const HEX=/^[a-f0-9]{64}$/
const IMAGE=/^sha256:[a-f0-9]{64}$/
const hash=b=>createHash('sha256').update(b).digest('hex')
const services=['core','staff','hep','motion']
const unknown=()=>Object.fromEntries(['owner',...services].map(s=>[s,'统一候选版本待核实']))
export function readExpectedRelease(bytes,pin){
  if(!HEX.test(pin??'')||bytes.length>1048576||hash(bytes)!==pin)throw Error('RELEASE_MANIFEST_HASH')
  const m=JSON.parse(bytes)
  if(m.schema!=='rehab.r41-unified-candidate/1'||!/^R4\.1-[A-Z0-9-]{1,80}$/.test(m.candidateId??'')||
      !HEX.test(m.components?.owner?.runtimeTreeSha256??'')||
      !services.every(s=>IMAGE.test(m.components?.[s]?.imageId??'')))throw Error('RELEASE_MANIFEST_SCHEMA')
  return m
}
function boundedFile(file,max){
  if(!isAbsolute(file)||lstatSync(file).isSymbolicLink()||!lstatSync(file).isFile()||
     lstatSync(file).size>max)throw Error('RELEASE_FILE_INVALID')
  return readFileSync(file)
}
export function unifiedExpectedVersions(env=process.env){
  if(!env.REHAB_R41_RELEASE_MANIFEST_FILE&&!env.REHAB_R41_RELEASE_MANIFEST_SHA256)return null
  try{
    const m=readExpectedRelease(boundedFile(env.REHAB_R41_RELEASE_MANIFEST_FILE,1048576),env.REHAB_R41_RELEASE_MANIFEST_SHA256)
    return {owner:m.candidateId+' · Owner 运行文件集合 SHA256 '+m.components.owner.runtimeTreeSha256,
      ...Object.fromEntries(services.map(s=>[s,m.candidateId+' · '+m.components[s].imageId]))}
  }catch{return unknown()}
}
export function readOwnerRuntime(root,inventoryFile){
  const base=realpathSync(root)
  const bytes=boundedFile(inventoryFile,1048576)
  const entries=new Map()
  for(const line of bytes.toString('utf8').trimEnd().split('\n')){
    const match=/^([a-f0-9]{64})  ([a-zA-Z0-9_.\/-]+)$/.exec(line)
    if(!match||match[2].split('/').some(p=>!p||p==='.'||p==='..')||entries.has(match[2]))throw Error('OWNER_INVENTORY_INVALID')
    entries.set(match[2],match[1])
  }
  const actual=new Set()
  function walk(dir){
    for(const name of readdirSync(dir)){
      const p=join(dir,name),st=lstatSync(p)
      if(st.isSymbolicLink())throw Error('OWNER_RUNTIME_SYMLINK')
      if(st.isDirectory())walk(p)
      else if(st.isFile()){
        const rel=relative(base,p).split(sep).join('/')
        if(!entries.has(rel)||st.size>20*1024*1024||hash(readFileSync(p))!==entries.get(rel))throw Error('OWNER_RUNTIME_MISMATCH')
        actual.add(rel)
      }else throw Error('OWNER_RUNTIME_FILE_TYPE')
    }
  }
  walk(base)
  const required=['owner/http.mjs','owner/cli.mjs','owner/console/index.html',
    'scripts/tenant-license-owner-core.mjs','scripts/tenant-license-lease.mjs']
  if(actual.size!==entries.size||!required.every(p=>actual.has(p)))throw Error('OWNER_RUNTIME_INCOMPLETE')
  return {id:hash(bytes),kind:'Owner 启动运行文件集合 SHA256',observedAt:Date.now()}
}
export function unifiedOwnerStartupBuild(env=process.env){
  if(!env.REHAB_R41_OWNER_INVENTORY_FILE)return null
  // Include the sibling licensing modules actually imported by service.mjs.
  // The inventory is detached: hashing it does not create a circular dependency.
  try{return readOwnerRuntime(resolve(fileURLToPath(new URL('..',import.meta.url))),env.REHAB_R41_OWNER_INVENTORY_FILE)}
  catch{return {id:'未核实',kind:'Owner 启动运行文件集合校验失败',observedAt:Date.now()}}
}
