// Explicit isolated Owner machine transport. No host listener, Docker socket,
// proxy, trust-store modification, alternate URL, redirect or fallback.
// The installer must independently prove the selected container namespace,
// target material and public certificate pin before setting these options.
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { readFileSync, lstatSync, readlinkSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

const ORIGIN='https://127.0.0.1:18443'
const ROOT='/admin-api/system/saas/internal/'
const ROUTES=new Set([
  'rule-a/credential-hash','rule-a/readback','rule-a/prepare','rule-a/activate',
  'provisioning','provisioning/readback','entitlements/sync',
  'permissions/snapshot','permissions/preview','permissions/commit','permissions/history',
  'permissions/restore-preview'
])
const fail=(ok,code)=>{if(!ok)throw Error(code)}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function assertNamespace(pin){
  // The host composition must separately attest the exact internal Docker
  // network, service membership and no published ports. Inside Owner, pin
  // the namespace identity and reject any unexpected interface or route.
  fail(process.platform==='linux','DETACHED_OWNER_NAMESPACE_NOT_LINUX')
  const interfaces=Object.values(networkInterfaces()).flat()
  fail(interfaces.some(a=>a.address==='127.0.0.1'),'DETACHED_OWNER_LOOPBACK_MISSING')
  if(!pin.ip){
    fail(interfaces.every(a=>a.internal),'DETACHED_OWNER_NAMESPACE_NOT_LOOPBACK_ONLY')
    return
  }
  fail(/^net:\[\d+\]$/.test(pin.namespace??'') &&
    readlinkSync('/proc/self/ns/net')===pin.namespace,'DETACHED_OWNER_NAMESPACE_PIN')
  const external=interfaces.filter(a=>!a.internal)
  fail(external.filter(a=>a.family==='IPv4').length===1 &&
    external.some(a=>a.family==='IPv4'&&a.address===pin.ip) &&
    external.every(a=>a.family==='IPv4'||(a.family==='IPv6'&&a.address.startsWith('fe80:'))),
    'DETACHED_OWNER_INTERFACE_PIN')
  const routes=readFileSync('/proc/net/route','utf8').trim().split('\n').slice(1)
  fail(routes.every(row=>row.trim().split(/\s+/)[1]!=='00000000'),'DETACHED_OWNER_EXTERNAL_ROUTE')
  // The kernel's unreachable loopback IPv6 default row is harmless; reject
  // a real IPv6 default route on any non-loopback interface.
  const routes6=readFileSync('/proc/net/ipv6_route','utf8').trim().split('\n')
  fail(routes6.every(row=>{
    const f=row.trim().split(/\s+/)
    return f[0]!=='0'.repeat(32)||f[1]!=='00'||f.at(-1)==='lo'
  }),'DETACHED_OWNER_EXTERNAL_IPV6_ROUTE')
}

export function detachedCoreTransportFromEnvironment(env=process.env){
  if(env.REHAB_R41_DETACHED_OWNER!=='true'){
    fail(!env.REHAB_R41_DETACHED_CA_FILE && !env.REHAB_R41_DETACHED_LEAF_SHA256 &&
      !env.REHAB_R41_DETACHED_INTERNAL_IPV4 && !env.REHAB_R41_DETACHED_NETNS &&
      env.REHAB_R41_DETACHED_OWNER===undefined,'DETACHED_OWNER_INCOMPLETE_CONFIGURATION')
    return null
  }
  const namespacePin={ip:env.REHAB_R41_DETACHED_INTERNAL_IPV4,namespace:env.REHAB_R41_DETACHED_NETNS}
  fail(Boolean(namespacePin.ip)===Boolean(namespacePin.namespace),'DETACHED_OWNER_NAMESPACE_PIN')
  assertNamespace(namespacePin)
  fail(env.REHAB_MAIN_PROVISIONING_URL===ORIGIN &&
    env.REHAB_CORE_ADMIN_RECOVERY_ENABLED!=='true' &&
    !env.REHAB_OWNER_EMAIL_RESEND_KEY && !env.REHAB_MAIN_PUBLIC_LOGIN_URL,
    'DETACHED_OWNER_CONFIG_SCOPE')
  const caPath=env.REHAB_R41_DETACHED_CA_FILE
  const leaf=env.REHAB_R41_DETACHED_LEAF_SHA256
  fail(typeof caPath==='string' && caPath.startsWith('/') &&
    /^[a-f0-9]{64}$/.test(leaf??''),'DETACHED_OWNER_PIN_REQUIRED')
  const s=lstatSync(caPath)
  fail(s.isFile() && !s.isSymbolicLink() && s.size<=65536,'DETACHED_OWNER_CA_INVALID')
  const ca=readFileSync(caPath)
  const certificate=new X509Certificate(ca)
  fail(certificate.ca && certificate.verify(certificate.publicKey),'DETACHED_OWNER_CA_INVALID')
  return async function transport(url,options){
    assertNamespace(namespacePin)
    const endpoint=new URL(url)
    fail(endpoint.origin===ORIGIN && endpoint.href===url && !endpoint.username &&
      !endpoint.password && !endpoint.search && !endpoint.hash &&
      endpoint.pathname.startsWith(ROOT) && ROUTES.has(endpoint.pathname.slice(ROOT.length)) &&
      options?.method==='POST' && typeof options.body==='string' &&
      Buffer.byteLength(options.body)<=65536,'DETACHED_OWNER_REQUEST_SCOPE')
    const headers={}
    for(const [k,v] of Object.entries(options.headers??{})){
      const name=k.toLowerCase()
      fail(['content-type','x-rehab-provisioning-token','x-rehab-owner-permissions-token',
        'x-rehab-request-id'].includes(name) && !Object.hasOwn(headers,name) &&
        typeof v==='string' && !/[\r\n]/.test(v),
        'DETACHED_OWNER_HEADER_SCOPE')
      headers[name]=v
    }
    fail(headers['content-type']==='application/json' &&
      Boolean(headers['x-rehab-provisioning-token'])!==Boolean(headers['x-rehab-owner-permissions-token']),
      'DETACHED_OWNER_MACHINE_IDENTITY_REQUIRED')
    const route=endpoint.pathname.slice(ROOT.length)
    fail(route.startsWith('permissions/') ?
      (headers['x-rehab-owner-permissions-token']?.length??0)>=32 :
      (headers['x-rehab-provisioning-token']?.length??0)>=24,'DETACHED_OWNER_MACHINE_IDENTITY_SCOPE')
    if(route.startsWith('rule-a/')){
      let body
      try{body=JSON.parse(options.body)}catch{throw Error('DETACHED_OWNER_REQUEST_BODY')}
      fail(UUID.test(headers['x-rehab-request-id']??'') && body?.idempotencyKey===headers['x-rehab-request-id'],
        'DETACHED_OWNER_REQUEST_ID')
    }else fail(!headers['x-rehab-request-id'],'DETACHED_OWNER_REQUEST_ID')
    return new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port:18443,path:endpoint.pathname,method:'POST',
        headers:{...headers,'content-length':Buffer.byteLength(options.body)},ca,agent:false,
        rejectUnauthorized:true,minVersion:'TLSv1.2',signal:options.signal,
        checkServerIdentity(host,cert){
          const invalid=checkServerIdentity(host,cert)
          if(invalid)return invalid
          if(cert.fingerprint256?.replaceAll(':','').toLowerCase()!==leaf)
            return Error('DETACHED_OWNER_LEAF_MISMATCH')
        }},res=>{
        if(res.statusCode>=300 && res.statusCode<400){res.destroy();reject(Error('DETACHED_OWNER_REDIRECT_DENIED'));return}
        let size=0;const chunks=[]
        res.on('data',b=>{size+=b.length;if(size>1024*1024)req.destroy(Error('DETACHED_OWNER_RESPONSE_LIMIT'));else chunks.push(b)})
        res.on('error',reject)
        res.on('end',()=>{
          try{resolve(new Response([204,205,304].includes(res.statusCode)?null:Buffer.concat(chunks),{status:res.statusCode}))}
          catch{reject(Error('DETACHED_OWNER_RESPONSE_INVALID'))}
        })
      })
      req.on('error',reject)
      req.setTimeout(30000,()=>req.destroy(Error('DETACHED_OWNER_TIMEOUT')))
      req.end(options.body)
    })
  }
}
