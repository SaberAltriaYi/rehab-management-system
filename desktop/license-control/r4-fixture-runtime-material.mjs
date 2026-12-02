// Fixed nonclinical runtime material application. Not a production provider.
// The protected reference custodian calls this only after re-verifying the
// separately admitted restore. No key is returned and no service is started.
import {createHash, X509Certificate} from 'node:crypto'
import {lstat,realpath,readFile,writeFile,mkdir,readdir,rename,open,rm,chmod} from 'node:fs/promises'
import {join,dirname,basename} from 'node:path'
import {tmpdir} from 'node:os'

const TARGET='rehab-r41-restore-review-20261201'
const SOURCE='r8-r4-clean-20261127'
const hex=b=>createHash('sha256').update(b).digest('hex')
const check=(ok,code)=>{if(!ok)throw Error(code)}
const origin='https://127.0.0.1:18443'
const gate={REHAB_V6_GATE_ENABLED:'true',REHAB_V6_GATE_DIRECTORY:'/run/r8-policy',
  REHAB_V6_GATE_PUBLIC_KEY_FILE:'/run/r8-policy/public.pem'}
const fixed={
  core:{...gate,SPRING_PROFILES_ACTIVE:'internal',YUDAO_DEPLOYMENT_MODE:'saas',
    DB_HOST:'core-db',DB_NAME:'qa_core',DB_USERNAME:'qa_core',REDIS_HOST:'redis',DB_POOL_MAX_ACTIVE:'5',
    YUDAO_PROVISIONING_ENABLED:'true',YUDAO_UNIFIED_REGISTRATION_A_ENABLED:'true',
    YUDAO_OWNER_PERMISSIONS_ENABLED:'true',REHAB_HEP_BRIDGE_ENABLED:'true',
    REHAB_HEP_INTERNAL_BASE_URL:'http://127.0.0.1:8088',REHAB_HEP_JWT_ISSUER:origin,
    REHAB_HEP_JWT_PRIVATE_KEY_FILE:'/run/r8-key/jwt.pem',
    REHAB_ASSESSMENT_SERVICE_URL:'http://127.0.0.1:8806',
    REHAB_ASSESSMENT_PUBLIC_URL:'https://127.0.0.1:8445',
    OPENAI_ENABLE_AI_ANALYSIS:'false',SERVER_SERVLET_SESSION_PERSISTENT:'false'},
  hep:{...gate,HEP_DB_URL:'jdbc:mysql://hep-db:3306/qa_hep?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&allowPublicKeyRetrieval=true&useSSL=false',
    HEP_DB_USER:'qa_hep',HEP_JWT_ISSUER:origin,HEP_JWT_JWKS_URI:origin+'/admin-api/rehab/hep-auth/jwks',
    HEP_CORE_BASE_URL:origin,HEP_MEDIA_ROOT:'/app/media'},
  'core-db':{MYSQL_DATABASE:'qa_core',MYSQL_USER:'qa_core'},
  'hep-db':{MYSQL_DATABASE:'qa_hep',MYSQL_USER:'qa_hep'},
  motion:{...gate},
  owner:{REHAB_V6_GATE_ENABLED:'true',REHAB_OWNER_PORT:'9444',
    REHAB_OWNER_BROWSER_ORIGIN:'https://127.0.0.1:9444',
    REHAB_UNIFIED_REGISTRATION_A_ENABLED:'true',REHAB_MAIN_PROVISIONING_ENABLED:'true',
    REHAB_MAIN_PROVISIONING_URL:origin,REHAB_MAIN_PROVISIONING_PLAN_ID:'2',
    REHAB_MAIN_PROVISIONING_PACKAGE_ID:'113',REHAB_MAIN_PROVISIONING_TIMEOUT_MS:'10000',
    REHAB_OWNER_PERMISSION_ENABLED:'true'}
}
const secrets={
  core:['DB_PASSWORD','REDIS_PASSWORD','YUDAO_PROVISIONING_TOKEN','YUDAO_OWNER_PERMISSIONS_TOKEN',
    'REHAB_HEP_BRIDGE_TOKEN','HEP_ONBOARDING_TOKEN','REHAB_CORE_BRIDGE_TOKEN','YUDAO_REHAB_PATIENT_AUTH_INVITATION_SECRET'],
  hep:['HEP_DB_PASSWORD','HEP_CORE_INTEGRATION_TOKEN','HEP_ONBOARDING_TOKEN','HEP_MEDIA_TICKET_KEY'],
  'core-db':['MYSQL_ROOT_PASSWORD','MYSQL_PASSWORD'],'hep-db':['MYSQL_ROOT_PASSWORD','MYSQL_PASSWORD'],
  motion:['REHAB_CORE_BRIDGE_TOKEN'],owner:['REHAB_MAIN_PROVISIONING_TOKEN','REHAB_OWNER_PERMISSION_TOKEN']
}
const ownerPaths={
  REHAB_V6_GATE_DIRECTORY:'policy',REHAB_V6_GATE_PUBLIC_KEY_FILE:'policy/public.pem',
  REHAB_OWNER_DB_PATH:'owner-data/owner.sqlite',REHAB_OWNER_TLS_CERT:'tls/server.crt',
  REHAB_OWNER_TLS_KEY:'tls/server.key',NODE_EXTRA_CA_CERTS:'tls/ca.crt'
}
const materialPaths={
  'tls-ca-cert':['tls/ca.crt',0o644],'tls-leaf-cert':['tls/server.crt',0o644],
  'tls-leaf-key':['tls/server.key',0o600],'core-jwt-key':['core-key/jwt.pem',0o644],
  'v1-public':['policy/public.pem',0o644],'v1-policy':['policy/policy.json',0o644],
  'v1-signature':['policy/policy.sig',0o644],'hep-trust':['trust/trust.p12',0o644]
}
// Fixed fixture gateway, not a replacement for the normal production
// gateway. Only the qualified prebind and HEP public key paths are exposed.
export const FIXTURE_GATEWAY=`worker_processes 1;
events { worker_connections 128; }
http {
log_format transport '$http_x_rehab_request_id $status $upstream_status $upstream_addr';
server {
 listen 127.0.0.1:18443 ssl;
 server_name localhost 127.0.0.1;
 ssl_certificate /etc/nginx/tls/server.crt;
 ssl_certificate_key /etc/nginx/tls/server.key;
 ssl_protocols TLSv1.2 TLSv1.3;
 access_log off;
 location = /admin-api/system/saas/internal/rule-a/credential-hash {
  access_log /dev/stdout transport;
  proxy_pass http://127.0.0.1:48080;
  proxy_read_timeout 30s;
 }
 location = /admin-api/rehab/hep-auth/jwks {
  proxy_pass http://127.0.0.1:48080;
 }
 location / { return 404; }
}
}
`
const fixtureCompose={schema:'rehab.r4.fixture-source-material/1',project:'rehab-r8-r4-clean-20261127',
  services:['core','core-db','hep','hep-db','motion','redis','staff'],fixtureOnly:true}
export const FIXTURE_SOURCE_COMPOSE=JSON.stringify(fixtureCompose)
// Test-only input builder. Random values must be supplied by the disposable
// fixture; no inspection of installed R4 configuration is permitted.
export function fixtureMaterialInputs(sourceRoot,values,trustPassword){
  const env=Object.fromEntries(Object.entries(fixed).map(([s,e])=>[s,{...e}]))
  const p=values
  Object.assign(env.core,{DB_PASSWORD:p.core,REDIS_PASSWORD:p.redis,YUDAO_PROVISIONING_TOKEN:p.provision,
    YUDAO_OWNER_PERMISSIONS_TOKEN:p.permissions,REHAB_HEP_BRIDGE_TOKEN:p.bridge,HEP_ONBOARDING_TOKEN:p.onboard,
    REHAB_CORE_BRIDGE_TOKEN:p.motion,YUDAO_REHAB_PATIENT_AUTH_INVITATION_SECRET:p.patient})
  Object.assign(env.hep,{HEP_DB_PASSWORD:p.hep,HEP_CORE_INTEGRATION_TOKEN:p.bridge,HEP_ONBOARDING_TOKEN:p.onboard,
    HEP_MEDIA_TICKET_KEY:p.media,JAVA_TOOL_OPTIONS:'-Djavax.net.ssl.trustStore=/run/r8-tls/trust.p12 -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword='+trustPassword})
  Object.assign(env['core-db'],{MYSQL_ROOT_PASSWORD:p.root,MYSQL_PASSWORD:p.core})
  Object.assign(env['hep-db'],{MYSQL_ROOT_PASSWORD:p.hepRoot,MYSQL_PASSWORD:p.hep})
  env.motion.REHAB_CORE_BRIDGE_TOKEN=p.motion
  Object.assign(env.owner,{REHAB_MAIN_PROVISIONING_TOKEN:p.provision,REHAB_OWNER_PERMISSION_TOKEN:p.permissions})
  for(const [k,v] of Object.entries(ownerPaths))env.owner[k]=join(sourceRoot,v)
  for(const [s,e] of Object.entries(env))validateEnv(s,e,sourceRoot)
  return Object.fromEntries(Object.entries(env).map(([s,e])=>[s+'.env',envBytes(e)]))
}
async function privateDir(p){
  const s=await lstat(p)
  check(s.isDirectory()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&(s.mode&0o077)===0,
    'MATERIAL_PRIVATE_DIRECTORY_REQUIRED')
  return s
}
async function absent(p){try{await lstat(p);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
async function read(p){
  const s=await lstat(p)
  check(s.isFile()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&s.nlink===1&&
    (s.mode&0o077)===0&&s.size>0&&s.size<4*1024*1024,'MATERIAL_REFERENCE_INVALID')
  return readFile(p)
}
function parseEnv(b){
  const out=Object.create(null)
  for(const line of b.toString('utf8').trimEnd().split('\n')){
    const m=/^([A-Z][A-Z0-9_]*)=([^\r\n\0]+)$/.exec(line)
    check(m&&!Object.hasOwn(out,m[1]),'MATERIAL_ENV_INVALID')
    out[m[1]]=m[2]
  }
  return out
}
function validateEnv(service,e,sourceRoot){
  const extras=service==='owner'?Object.keys(ownerPaths):service==='hep'?['JAVA_TOOL_OPTIONS']:[]
  const expected=[...Object.keys(fixed[service]),...secrets[service],...extras].sort()
  check(JSON.stringify(Object.keys(e).sort())===JSON.stringify(expected),'MATERIAL_ENV_KEY_SET')
  for(const [k,v] of Object.entries(fixed[service]))check(e[k]===v,'MATERIAL_ENV_FIXED_VALUE')
  for(const k of secrets[service])check(/^[a-f0-9]{48}$/.test(e[k]),'MATERIAL_ENV_SECRET_FORMAT')
  if(service==='owner')for(const [k,v] of Object.entries(ownerPaths))
    check(e[k]===join(sourceRoot,v),'MATERIAL_OWNER_SOURCE_PATH')
  if(service==='hep')check(/^-Djavax\.net\.ssl\.trustStore=\/run\/r8-tls\/trust\.p12 -Djavax\.net\.ssl\.trustStoreType=PKCS12 -Djavax\.net\.ssl\.trustStorePassword=[a-f0-9]{40}$/.test(e.JAVA_TOOL_OPTIONS),
    'MATERIAL_HEP_TRUST_OPTIONS')
}
const envBytes=e=>Buffer.from(Object.keys(e).sort().map(k=>k+'='+e[k]+'\n').join(''))
async function sync(p){const f=await open(p,'r');try{await f.sync()}finally{await f.close()}}

// Deliberately scoped to disposable fixture roots created by the existing
// signed custodian. The caller must revalidate its actual reservation and
// archive authentication; a plain directory is not a production authority.
export async function applyFixtureMaterial({root,operationId,assertReserved}){
  await privateDir(root)
  check(dirname(root)===await realpath(tmpdir())&&/^r4-installer-reference-qa-[A-Za-z0-9]+$/.test(basename(root)),
    'MATERIAL_PRODUCTION_NOT_ADMITTED')
  check(/^[a-f0-9]{32}$/.test(operationId)&&typeof assertReserved==='function','MATERIAL_RESERVATION_REQUIRED')
  const target=join(root,TARGET),refs=join(target,'private-references-not-runnable'),runtime=join(target,'runtime-material')
  await assertReserved();const pin=await privateDir(target);await privateDir(refs)
  const sourceRoot=join(root,SOURCE),data=new Map(),env={}
  const ensure=async()=>{
    await assertReserved();const s=await privateDir(target)
    check(s.dev===pin.dev&&s.ino===pin.ino,'MATERIAL_TARGET_CHANGED')
  }
  try{
    for(const service of Object.keys(fixed)){
      const b=await read(join(refs,service+'-env'))
      try{env[service]=parseEnv(b);validateEnv(service,env[service],sourceRoot)}finally{b.fill(0)}
    }
    const c=env.core,h=env.hep,o=env.owner
    const pairs=[[c.DB_PASSWORD,env['core-db'].MYSQL_PASSWORD],[h.HEP_DB_PASSWORD,env['hep-db'].MYSQL_PASSWORD],
      [c.YUDAO_PROVISIONING_TOKEN,o.REHAB_MAIN_PROVISIONING_TOKEN],
      [c.YUDAO_OWNER_PERMISSIONS_TOKEN,o.REHAB_OWNER_PERMISSION_TOKEN],
      [c.REHAB_HEP_BRIDGE_TOKEN,h.HEP_CORE_INTEGRATION_TOKEN],[c.HEP_ONBOARDING_TOKEN,h.HEP_ONBOARDING_TOKEN],
      [c.REHAB_CORE_BRIDGE_TOKEN,env.motion.REHAB_CORE_BRIDGE_TOKEN]]
    check(pairs.every(([a,b])=>a===b)&&c.YUDAO_PROVISIONING_TOKEN!==c.YUDAO_OWNER_PERMISSIONS_TOKEN,
      'MATERIAL_MACHINE_IDENTITY_MISMATCH')
    const redis=await read(join(refs,'redis-config'))
    check(redis.toString()===`bind 0.0.0.0\nprotected-mode yes\nrequirepass ${c.REDIS_PASSWORD}\nappendonly yes\n`,
      'MATERIAL_REDIS_CONFIG_SCOPE')
    data.set('redis.conf',[redis,0o600])
    const nginx=await read(join(refs,'nginx-config'))
    check(nginx.toString()===FIXTURE_GATEWAY,'MATERIAL_GATEWAY_SCOPE')
    data.set('nginx.conf',[nginx,0o644])
    const compose=await read(join(refs,'compose-config'))
    try{check(compose.toString()===FIXTURE_SOURCE_COMPOSE,'MATERIAL_COMPOSE_SCOPE')}finally{compose.fill(0)}
    for(const [n,[path,mode]] of Object.entries(materialPaths))data.set(path,[await read(join(refs,n)),mode])
    for(const [k,v] of Object.entries(ownerPaths))o[k]='/qa/'+v
    delete o.NODE_EXTRA_CA_CERTS
    o.REHAB_R41_DETACHED_OWNER='true'
    o.REHAB_R41_DETACHED_CA_FILE='/qa/tls/ca.crt'
    o.REHAB_R41_DETACHED_LEAF_SHA256=new X509Certificate(data.get('tls/server.crt')[0]).fingerprint256.replaceAll(':','').toLowerCase()
    // Namespace pin must be supplied by the actual, independently verified
    // isolated network after container creation. Never restore the old pin.
    for(const [service,e] of Object.entries(env))data.set(service+'.env',[envBytes(e),0o600])
    const rows=[...data].map(([path,[b,mode]])=>({path,sha256:hex(b),mode}))
    const publicReceipt={schema:'rehab.r4.fixture-runtime-material/1',operationId,
      files:rows.length,materialSetDigest:hex(JSON.stringify(rows)),leafSha256:o.REHAB_R41_DETACHED_LEAF_SHA256,
      sourceConfigRemapped:true,authorityBytesUnchanged:true,originalCredentialsRetained:true,
      namespacePinRequired:true,vaultRequired:true,productionAdmitted:false}
    data.set('application-receipt.json',[Buffer.from(JSON.stringify(publicReceipt)),0o600])
    const verify=async()=>{
      await ensure();await privateDir(runtime)
      const actual=[]
      async function walk(p,rel=''){
        for(const n of await readdir(p)){
          const name=rel+n,s=await lstat(join(p,n))
          check(!s.isSymbolicLink(),'MATERIAL_TARGET_SYMLINK')
          if(s.isDirectory())await walk(join(p,n),name+'/')
          else actual.push(name)
        }
      }
      await walk(runtime)
      check(JSON.stringify(actual.sort())===JSON.stringify([...data.keys()].sort()),'MATERIAL_TARGET_FILE_SET')
      for(const [path,[b,mode]] of data){
        const p=join(runtime,path),s=await lstat(p),r=await readFile(p)
        try{check(s.isFile()&&s.nlink===1&&s.uid===process.getuid()&&(s.mode&0o777)===mode&&r.equals(b),
          'MATERIAL_TARGET_BYTES_CHANGED')}finally{r.fill(0)}
      }
    }
    if(await absent(runtime)){
      const stage=join(target,'.runtime-material-stage')
      check(await absent(stage),'MATERIAL_PARTIAL_STAGE_REVIEW_REQUIRED')
      await mkdir(stage,{mode:0o700});const stagePin=await privateDir(stage)
      let published=false
      try{
        for(const d of ['tls','core-key','policy','trust']){
          await mkdir(join(stage,d),{mode:0o755});await chmod(join(stage,d),0o755)
        }
        for(const [path,[b,mode]] of data){
          const p=join(stage,path);await writeFile(p,b,{flag:'wx',mode});await chmod(p,mode);await sync(p)
        }
        for(const d of ['tls','core-key','policy','trust'])await sync(join(stage,d))
        await ensure();await sync(stage);await rename(stage,runtime);await sync(target);published=true
      }finally{
        if(!published&&!await absent(stage)){
          const s=await privateDir(stage)
          check(s.dev===stagePin.dev&&s.ino===stagePin.ino,'MATERIAL_STAGE_CHANGED')
          await rm(stage,{recursive:true,force:true})
        }
      }
    }
    await verify()
    return publicReceipt
  }finally{
    for(const [b] of data.values())b.fill(0)
    for(const e of Object.values(env))for(const k of Object.keys(e))e[k]=''
  }
}
