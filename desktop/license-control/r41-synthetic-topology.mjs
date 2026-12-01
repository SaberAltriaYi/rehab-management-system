// Disposable internal Docker bridge only. No host listener or production
// certificate. Status routes are distinct from test-driver transport.
import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'
import net from 'node:net'
import {readFileSync,existsSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const ports=Object.freeze({core:48080,hep:8088,motion:8806,staff:18443})
const tunnels=Object.freeze({48080:9551,8088:9552,8806:9553,18443:9554})
const path='/internal/v6/maintenance/status'
const localPath='/internal/v6/maintenance/local-status'
const read=name=>readFileSync('/qa-net/'+name)
function scope(){
  if(process.env.RULE_A_SYNTHETIC_ONLY!=='true'||process.env.QA_RELAY07_TOPOLOGY!=='true')
    throw Error('SYNTHETIC_TOPOLOGY_REQUIRED')
}
function identity(name){return {ca:read('ca.crt'),cert:read(name+'.crt'),key:read(name+'.key'),minVersion:'TLSv1.2',rejectUnauthorized:true}}
function serverOptions(name){return {...identity(name),requestCert:true}}
function listen(server,port,host){return new Promise((resolve,reject)=>{
  server.once('error',reject);server.listen(port,host,()=>resolve(server))
})}
function jsonGet(origin,endpoint,options={},timeout=2500){
  return new Promise((resolve,reject)=>{
    const secure=origin.startsWith('https:')
    const req=(secure?https:http).get(origin+endpoint,{...options,agent:false,headers:{'Cache-Control':'no-store'}},res=>{
      const chunks=[];let size=0
      res.on('data',chunk=>{size+=chunk.length;if(size>8192)req.destroy(Error('READBACK_TOO_LARGE'));else chunks.push(chunk)})
      res.on('end',()=>{
        if(res.statusCode!==200)return reject(Error('READBACK_HTTP_'+res.statusCode))
        try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch{reject(Error('READBACK_JSON'))}
      })
      res.on('error',reject)
    })
    req.setTimeout(timeout,()=>req.destroy(Error('READBACK_TIMEOUT')))
    req.on('error',reject)
  })
}
function reply(res,status,value){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value))}
function cn(socket){return socket.authorized?socket.getPeerCertificate()?.subject?.CN:null}
export async function ownerStatusGateway(){
  scope()
  const allowed=new Set(['qa-core','qa-hep','qa-motion'])
  return listen(https.createServer(serverOptions('owner-server'),async(req,res)=>{
    const actor=cn(req.socket)
    if(!allowed.has(actor)||req.method!=='GET'||req.url!==path)return reply(res,404,{error:'NOT_FOUND'})
    try{
      const row=await jsonGet('https://127.0.0.1:9444',path,{ca:readFileSync('/qa-tls/ca.crt'),rejectUnauthorized:true},3000)
      // Disposable fault injection: a valid Owner response has not yet
      // reached Core. The client's real read timeout must deny admission.
      if(actor==='qa-core'&&existsSync('/qa-fault/topology-hold-core-receipt')){
        const heldAt=Date.now()
        console.log('TOPOLOGY_RECEIPT_HELD '+JSON.stringify({client:actor,heldAt,mode:row.mode,revision:row.revision,trusted:row.trusted}))
        await new Promise(resolve=>setTimeout(resolve,4500))
        console.log('TOPOLOGY_RECEIPT_HOLD_END '+JSON.stringify({heldAt,endedAt:Date.now(),clientClosed:res.destroyed}))
        if(res.destroyed)return
      }
      console.log('TOPOLOGY_OWNER_STATUS '+JSON.stringify({client:actor,mode:row.mode,revision:row.revision,trusted:row.trusted}))
      reply(res,200,row)
    }catch{reply(res,503,{error:'OWNER_READBACK_UNAVAILABLE'})}
  }),9445,'0.0.0.0')
}
export async function readBusinessPeer(service){
  scope()
  if(!['core','hep','motion'].includes(service))throw Error('INVALID_PEER')
  const row=await jsonGet('https://r41-business:9455','/'+service+'/local-status',identity('owner-peer'),2000)
  if(row.service!==service||row.scope!=='LOCAL_EVIDENCE_ONLY')throw Error('PEER_ROUTE_MISMATCH')
  return row
}
function pipePair(left,right){
  const close=()=>{left.destroy();right.destroy()}
  left.on('error',close);right.on('error',close)
  left.on('close',()=>right.destroy());right.on('close',()=>left.destroy())
  left.setTimeout(45000,close);right.setTimeout(45000,close)
  left.pipe(right);right.pipe(left)
}
export async function driverForwarders(){
  scope()
  return Promise.all(Object.entries(tunnels).map(([port,remote])=>listen(net.createServer(local=>{
    const peer=tls.connect({host:'r41-business',port:remote,servername:'r41-business',...identity('driver')})
    pipePair(local,peer)
  }),Number(port),'127.0.0.1')))
}
async function businessGateway(){
  scope()
  const servers=[]
  servers.push(await listen(https.createServer(serverOptions('business-server'),async(req,res)=>{
    if(cn(req.socket)!=='qa-owner-peer'||req.method!=='GET')return reply(res,404,{error:'NOT_FOUND'})
    const match=/^\/(core|hep|motion)\/local-status$/.exec(req.url)
    if(!match)return reply(res,404,{error:'NOT_FOUND'})
    const service=match[1]
    try{
      const row=await jsonGet('http://127.0.0.1:'+ports[service],localPath,{},1500)
      if(row.scope!=='LOCAL_EVIDENCE_ONLY')throw Error('PEER_SCOPE')
      reply(res,200,{...row,service})
    }catch{reply(res,503,{error:'PEER_READBACK_UNAVAILABLE'})}
  }),9455,'0.0.0.0'))
  // Test driver's authenticated transport only. The maintenance readbacks
  // above do not use these channels; original business RBAC still applies.
  for(const [port,remote] of Object.entries(tunnels)){
    servers.push(await listen(tls.createServer(serverOptions('business-server'),socket=>{
      if(cn(socket)!=='qa-driver'){socket.destroy();return}
      pipePair(socket,net.connect(Number(port),'127.0.0.1'))
    }),remote,'0.0.0.0'))
  }
  console.log('TOPOLOGY_BUSINESS_GATEWAY_READY')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await businessGateway()
