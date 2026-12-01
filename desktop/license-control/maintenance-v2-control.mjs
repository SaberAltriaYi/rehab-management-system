#!/usr/bin/env node
// Explicit local maintenance control. No daemon, scheduler or automatic
// renewal. All state-changing commands require a fresh Owner MFA session.
import { stdin, stdout } from 'node:process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import {
  lstatSync, readFileSync, writeFileSync, realpathSync
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import https from 'node:https'
import { join } from 'node:path'
import { MaintenanceV2Coordinator } from './maintenance-v2-coordinator.mjs'
import { matchesReleaseAudit } from './maintenance-release-audit.mjs'
import {loadControlConfig,localDockerCommand,readControlCA,parseContainerSnapshot,
  assertStableSnapshot,requireMutationTarget,verifyAuthenticatedOwnerBuild} from './maintenance-control-config.mjs'
let config,docker,ca
let pinnedSnapshot=null

function hidden(prompt) {
  return new Promise((resolve,reject)=>{
    if(!stdin.isTTY||!stdout.isTTY)return reject(new Error('LOCAL_TTY_REQUIRED'))
    stdout.write(prompt);let value=''
    const clean=()=>{stdin.removeListener('data',onKey);stdin.setRawMode(false);stdin.pause();stdout.write('\n')}
    const onKey=chunk=>{for(const c of chunk){
      if(c==='\u0003'){clean();return reject(new Error('CANCELLED'))}
      if(c==='\r'||c==='\n'){clean();return resolve(value)}
      if(c==='\u007f'||c==='\b'){value=value.slice(0,-1);continue}
      if(c>=' '&&c<='~')value+=c
    }}
    stdin.setEncoding('utf8');stdin.setRawMode(true);stdin.on('data',onKey);stdin.resume()
  })
}

async function request(path,body,token) {
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?null:Buffer.from(JSON.stringify(body))
    const headers={}
    if(payload){headers['content-type']='application/json';headers['content-length']=payload.length}
    if(token)headers.authorization='Bearer '+token
    const req=https.request(config.origin+path,{method:payload?'POST':'GET',headers,
      ca,rejectUnauthorized:true},res=>{
      const chunks=[];let size=0
      res.on('data',chunk=>{
        size+=chunk.length
        if(size>1024*1024){req.destroy(Error('CONTROL_HTTP_RESPONSE_TOO_LARGE'));return}
        chunks.push(chunk)
      })
      res.on('end',()=>{
        let data=null
        try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{}
        if(res.statusCode<200||res.statusCode>=300)
          return reject(new Error('OWNER_HTTP_'+res.statusCode))
        resolve(data)
      })
    })
    req.setTimeout(15000,()=>req.destroy(new Error('OWNER_HTTP_TIMEOUT')))
    req.on('error',reject)
    req.end(payload||undefined)
  })
}

function local(args) {
  const result=spawnSync(docker.executable,['--host','unix://'+docker.socket,...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe'],env:docker.env,timeout:8000,maxBuffer:32768})
  if(result.status!==0)throw new Error('CONTROL_LOCAL_DOCKER_COMMAND_FAILED')
  return result.stdout.trim()
}

function snapshot(){
  const format='{{.Id}}|{{.Image}}|{{.State.Running}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.HostConfig.NetworkMode}}'
  return parseContainerSnapshot(local(['inspect','--type','container','--format',format,
    ...['staff','core','hep','motion'].map(s=>config.project+'-'+s+'-1')]),config.project)
}
function readGate(staff,port) {
  const raw=local(['exec',staff,'curl','-fsS','--noproxy','*','--max-time','5',
    'http://127.0.0.1:'+port+'/internal/v6/maintenance/status'])
  return JSON.parse(raw)
}

function normalize(service,raw) {
  const activeMutations=service==='owner'?raw.active_business_writes:raw.active_mutations
  const activeJobs=service==='owner'?0:raw.active_jobs
  const activeDeliveries=service==='hep'?raw.active_deliveries:0
  if(!Number.isSafeInteger(activeMutations)||!Number.isSafeInteger(activeJobs)||
    !Number.isSafeInteger(activeDeliveries)||Math.min(activeMutations,activeJobs,activeDeliveries)<0)throw new Error('INVALID_ACTIVE_COUNTER_'+service)
  return {
    service,schema:raw.schema??null,deployment:raw.deployment??null,mode:raw.mode,
    trusted:raw.trusted===true,revision:raw.revision??null,digest:raw.digest??null,
    operationId:raw.operation_id??null,action:raw.action??null,
    awaitingCoordinator:raw.awaiting_coordinator===true,
    activeMutations,activeJobs,activeDeliveries
  }
}

async function readStatuses() {
  const before=snapshot()
  if(pinnedSnapshot)assertStableSnapshot(pinnedSnapshot,before)
  const owner=await request('/internal/v6/maintenance/status')
  const core=readGate(before.staff.id,48080),hep=readGate(before.staff.id,8088),motion=readGate(before.staff.id,8806)
  assertStableSnapshot(before,snapshot())
  return [
    normalize('owner',owner),normalize('core',core),
    normalize('hep',hep),normalize('motion',motion)
  ]
}

function readSigner() {
  const PRIVATE_KEY_FILE=config.privateKeyFile,PUBLIC_KEY_FILE=config.publicKeyFile
  const privateStat=lstatSync(PRIVATE_KEY_FILE),publicStat=lstatSync(PUBLIC_KEY_FILE)
  if(!privateStat.isFile()||privateStat.isSymbolicLink()||
    realpathSync(PRIVATE_KEY_FILE)!==PRIVATE_KEY_FILE||privateStat.size>65536||
    (privateStat.mode&0o077)!==0||privateStat.uid!==process.getuid()) {
    throw new Error('PRIVATE_KEY_FILE_PERMISSIONS_INVALID')
  }
  if(!publicStat.isFile()||publicStat.isSymbolicLink()||
    realpathSync(PUBLIC_KEY_FILE)!==PUBLIC_KEY_FILE||publicStat.size>65536)
    throw new Error('PUBLIC_KEY_FILE_INVALID')
  const privateKey=createPrivateKey(readFileSync(PRIVATE_KEY_FILE))
  const publicKey=createPublicKey(readFileSync(PUBLIC_KEY_FILE))
  if(privateKey.asymmetricKeyType!=='ed25519'||publicKey.asymmetricKeyType!=='ed25519'||
    !createPublicKey(privateKey).export({type:'spki',format:'der'})
      .equals(publicKey.export({type:'spki',format:'der'}))) {
    throw new Error('MAINTENANCE_SIGNER_TRUST_ANCHOR_MISMATCH')
  }
  return {privateKey,publicKey}
}

async function ownerLogin() {
  const password=await hidden('输入 Owner 登录密码（隐藏）：')
  const totp=await hidden('输入身份验证器当前六位验证码（隐藏）：')
  if(!/^\d{6}$/.test(totp))throw new Error('INVALID_TOTP')
  const auth=await request('/owner/v1/login',{username:'owner',password,totp})
  if(typeof auth.token!=='string')throw new Error('OWNER_LOGIN_FAILED')
  return auth.token
}

function logResult(action,result) {
  const logs=config.receiptDirectory
  const stamp=new Date().toISOString().replace(/[:.]/g,'-')
  const file=join(logs,'maintenance-v2-'+action+'-'+stamp+'.json')
  const value={action,deployment:config.deployment,observedAt:new Date().toISOString(),
    services:result.map(row=>({
      service:row.service,mode:row.mode,trusted:row.trusted,revision:row.revision,
      digest:row.digest,operationId:row.operationId,awaitingCoordinator:row.awaitingCoordinator,
      activeMutations:row.activeMutations,activeJobs:row.activeJobs,activeDeliveries:row.activeDeliveries
    })) }
  writeFileSync(file,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'})
  return file
}

async function main() {
  const action=process.argv[2]
  if(!['status','initialize','freeze','recover','resume','sync'].includes(action)||
      process.argv.length!==5||process.argv[3]!=='--config') {
    stdout.write('Usage: node maintenance-v2-control.mjs status|initialize|freeze|recover|resume|sync --config <absolute local config>\n')
    process.exitCode=2;return
  }
  config=loadControlConfig(process.argv[4])
  docker=localDockerCommand(config);ca=readControlCA(config)
  if(action==='status') {
    const rows=await readStatuses()
    const v2Configured=rows.length===4&&rows.every(row=>
      row.schema==='rehab.maintenance/2'&&row.deployment===config.deployment)
    stdout.write(JSON.stringify({targetDeployment:config.deployment,v2Configured,services:rows},null,2)+'\n')
    return
  }
  if(!stdin.isTTY||!stdout.isTTY)throw new Error('LOCAL_TTY_REQUIRED')
  if(action==='initialize')throw new Error('V2_GENESIS_REQUIRES_VERIFIED_INSTALLATION_PLAN')
  // This draft control is not an authorization to mutate the installed
  // R4 runtime. Require all four services to be on the candidate protocol
  // before even prompting for the installed Owner credential or key.
  pinnedSnapshot=snapshot()
  const rows=await readStatuses()
  if(rows.length!==4||rows.some(row=>row.schema!=='rehab.maintenance/2'||row.deployment!==config.deployment))
    throw new Error('V2_RUNTIME_NOT_CONFIGURED')
  const release=requireMutationTarget(config,pinnedSnapshot)
  if(action==='resume'&&await hidden('输入 RESUME-NORMAL 确认恢复正式写入：')!=='RESUME-NORMAL')
    throw new Error('NORMAL_RELEASE_NOT_CONFIRMED')
  const token=await ownerLogin()
  try {
    verifyAuthenticatedOwnerBuild(await request('/owner/v1/maintenance-status',undefined,token),release)
    await readStatuses()
    const {privateKey,publicKey}=readSigner()
    const coordinator=new MaintenanceV2Coordinator({
      directory:config.policyDirectory,deployment:config.deployment,privateKey,publicKey,
      readStatuses,
      verifyReleaseAudit:async expected=>matchesReleaseAudit(
        await request('/owner/v1/audit',undefined,token),expected),
      recordAudit:details=>request('/owner/v1/maintenance-v2/audit',details,token)
    })
    const result=action==='initialize'?await coordinator.initialize():
      action==='freeze'?await coordinator.freeze():
      action==='recover'?await coordinator.recover():
      action==='resume'?await coordinator.resume():
      await coordinator.sync()
    const file=logResult(action,result)
    stdout.write('PASS：维护协议 V2 操作完成。\n')
    stdout.write('状态证据：'+file+'\n')
    stdout.write(JSON.stringify(result.map(row=>({service:row.service,mode:row.mode,
      revision:row.revision,trusted:row.trusted})),null,2)+'\n')
  } finally {
    try{await request('/owner/v1/logout',{},token)}catch{}
  }
}

main().catch(error=>{
  const code=String(error.code||error.message||'UNKNOWN')
  stdout.write('维护操作未完成：'+(/^[A-Z0-9_]{1,160}$/.test(code)?code:'CONTROL_OPERATION_FAILED')+'\n')
  process.exitCode=1
})
