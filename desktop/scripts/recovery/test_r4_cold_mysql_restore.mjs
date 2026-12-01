// Real offline physical backup/restore of a disposable NON-CLINICAL
// MySQL database. No app schemas, clinical fixtures, daily containers,
// production credentials, host mounts, network listeners or authority keys.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomBytes,createHash} from 'node:crypto'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {captureColdArchive,restoreColdArchive} from './r4_cold_archive.mjs'

const IMAGE='sha256:54a7dd40c90b401f61ecf5929d9431b790e86ee3ce5ed6e041040100e1250f72'
const id=randomBytes(8).toString('hex')
const prefix='rehab-r41-cold-synthetic-'+id
const owner=randomBytes(24).toString('hex')
const password=randomBytes(32).toString('hex')
const passphrase=randomBytes(32).toString('hex')
const env={...process.env,MYSQL_ROOT_PASSWORD:password,MYSQL_PWD:password}
const marker='SYNTHETIC_SOFTWARE_BACKUP_MARKER'
const names={source:prefix+'-source',target:prefix+'-target'}
const volumes={source:prefix+'-source-data',target:prefix+'-target-data'}
const label='com.rehab.cold-synthetic'
const run=(args,options={})=>{
  const r=spawnSync('docker',args,{encoding:'utf8',env,timeout:120000,
    stdio:['ignore','pipe','pipe'],...options})
  if(r.status!==0)throw Error('SYNTHETIC_DOCKER_COMMAND_FAILED:'+args[0]+':'+r.status)
  return r.stdout.trim()
}
function inspect(name){
  // Only our generated exact container name; no production inspect/env output.
  return JSON.parse(run(['inspect','--format',
    '{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"exit":{{json .State.ExitCode}},"oom":{{json .State.OOMKilled}},"network":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}},"label":{{json (index .Config.Labels "com.rehab.cold-synthetic")}},"mounts":{{json .Mounts}}}',
    name]))
}
function pin(which,stopped){
  const r=inspect(names[which])
  assert.equal(r.label,owner);assert.equal(r.image,IMAGE);assert.equal(r.network,'none')
  assert.ok(!r.ports||Object.keys(r.ports).length===0)
  assert.equal(r.mounts.length,1)
  const m=r.mounts[0]
  assert.equal(m.Type,'volume');assert.equal(m.Name,volumes[which]);assert.equal(m.Destination,'/var/lib/mysql')
  assert.equal(r.running,!stopped)
  if(stopped){assert.equal(r.oom,false);assert.equal(r.exit,0)}
  return {id:r.id,image:r.image,volume:m.Name,running:r.running}
}
function checkExclusive(which,p){
  const running=run(['ps','-q','--no-trunc','--filter','volume='+p.volume])
  if(running)assert.fail('stopped source or target has active volume user')
  // Named volume is owned by this test and only by its expected container.
  const all=run(['ps','-aq','--no-trunc','--filter','volume='+p.volume]).split(/\s+/).filter(Boolean)
  assert.deepEqual(all,[p.id])
  assert.equal(run(['volume','inspect','--format','{{index .Labels "com.rehab.cold-synthetic"}}',volumes[which]]),owner)
}
function create(which,start){
  run(['volume','create','--label',label+'='+owner,volumes[which]])
  const args=['create','--name',names[which],'--label',label+'='+owner,'--network','none',
    '--mount','type=volume,source='+volumes[which]+',target=/var/lib/mysql',
    '--env','MYSQL_ROOT_PASSWORD',IMAGE]
  run(args)
  if(start)run(['start',names[which]])
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function ready(which){
  for(let i=0;i<90;i++){
    const r=spawnSync('docker',['exec','--env','MYSQL_PWD',names[which],
      'mysql','-uroot','--batch','--skip-column-names','-e','SELECT 1'],
      {env,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','ignore']})
    if(r.status===0&&r.stdout.trim()==='1'&&
      run(['exec',names[which],'cat','/proc/1/comm'])==='mysqld')return
    await sleep(1000)
  }
  throw Error('SYNTHETIC_MYSQL_STARTUP_TIMEOUT')
}
function sql(which,statement){
  return run(['exec','--env','MYSQL_PWD',names[which],'mysql','-uroot','--batch',
    '--skip-column-names','--execute',statement])
}
function childStream(args,side){
  const child=spawn('docker',args,{env,stdio:side==='source'?['ignore','pipe','ignore']:['pipe','ignore','ignore']})
  const completion=new Promise((resolve,reject)=>{
    child.once('error',reject)
    child.once('close',(code)=>code===0?resolve():reject(Error('SYNTHETIC_DOCKER_COPY_FAILED:'+code)))
  })
  // Attach an error handler immediately, then observe the actual result at finish.
  completion.catch(()=>{})
  return {stream:side==='source'?child.stdout:child.stdin,
    async finish(){await completion},
    async cancel(){child.kill('SIGTERM');try{await completion}catch{} }}
}

const root=await realpath(await mkdtemp(join(tmpdir(),'r41-cold-mysql-')))
const snapshot='SYNTHETIC-R4-MYSQL-'+id
const directory=join(root,snapshot)
try{
  const context=JSON.parse(run(['context','inspect']))[0].Endpoints.docker.Host
  assert.match(context,/^unix:\/\//)
  assert.ok(!process.env.DOCKER_HOST||process.env.DOCKER_HOST.startsWith('unix://'))
  assert.equal(run(['image','inspect','--format','{{.Id}}',IMAGE]),IMAGE)
  create('source',true);await ready('source');pin('source',false)
  sql('source',"CREATE DATABASE synthetic_backup_probe; CREATE TABLE synthetic_backup_probe.marker(value VARCHAR(100)); INSERT INTO synthetic_backup_probe.marker VALUES ('"+marker+"');")
  assert.equal(sql('source','SELECT value FROM synthetic_backup_probe.marker'),marker)
  run(['stop','--time','60',names.source])
  const first=pin('source',true);checkExclusive('source',first)
  const digest=createHash('sha256').update(JSON.stringify(first)).digest('hex')
  const source={
    async readPinnedColdState(){
      const p=pin('source',true);checkExclusive('source',p)
      assert.deepEqual(p,first)
      return {digest:createHash('sha256').update(JSON.stringify(p)).digest('hex')}
    },
    async openSection(name){
      assert.equal(name,'core-db')
      return childStream(['cp','-a',first.id+':/var/lib/mysql/.','-'],'source')
    }
  }
  const archive=await captureColdArchive({destination:directory,snapshot,passphrase,source,
    requiredSections:['core-db']})
  assert.equal(archive.recoveryVerified,false)
  create('target',false)
  // A created but never-started container has exit=0 and independent volume.
  const other=pin('target',true);checkExclusive('target',other)
  assert.notEqual(other.id,first.id);assert.notEqual(other.volume,first.volume)
  const target={
    async assertIndependent(sourceDigest){
      assert.equal(sourceDigest,digest)
      assert.deepEqual(pin('target',true),other);checkExclusive('target',other)
      assert.deepEqual(pin('source',true),first);checkExclusive('source',first)
    },
    async openSection(name){
      assert.equal(name,'core-db')
      return childStream(['cp','-a','-',other.id+':/var/lib/mysql/'],'target')
    }
  }
  await restoreColdArchive({directory,snapshot,passphrase,requiredSections:['core-db'],target})
  run(['start',names.target]);await ready('target')
  assert.equal(sql('target','SELECT value FROM synthetic_backup_probe.marker'),marker)
  assert.equal(inspect(names.source).running,false)
  run(['stop','--time','60',names.target]);pin('target',true)
  run(['start',names.target]);await ready('target')
  assert.equal(sql('target','SELECT COUNT(*) FROM synthetic_backup_probe.marker'),'1')
  console.log(JSON.stringify({scope:'real isolated cold MySQL physical volume backup + independent restore, nonclinical software marker only',
    mysqlImage:IMAGE,sourceStoppedCleanly:true,archiveAuthenticated:true,distinctTarget:true,
    restoredMarkerCount:1,restartReadback:true,realR4RecoveryVerified:false}))
} finally {
  // Delete only this test's exactly owned resources. No global cleanup.
  for(const which of ['target','source']){
    try{if(inspect(names[which]).label===owner)run(['rm','-f',names[which]])}catch{}
    try{if(run(['volume','inspect','--format','{{index .Labels "com.rehab.cold-synthetic"}}',volumes[which]])===owner)
      run(['volume','rm',volumes[which]])}catch{}
  }
  await rm(root,{recursive:true,force:true})
}
