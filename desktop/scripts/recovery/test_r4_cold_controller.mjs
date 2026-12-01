// Real Docker interruption and encrypted restore rehearsal. NON-CLINICAL:
// every container and volume is a generated, labelled test resource.
// No live deployment discovery, host mounts, ports or clinical credentials.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomBytes,createHash} from 'node:crypto'
import {mkdtemp,mkdir,realpath,readFile,writeFile,unlink,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {PassThrough} from 'node:stream'
import {runColdBackup,recoverInterrupted} from './r4_cold_controller.mjs'
import {captureColdArchive,restoreColdArchive} from './r4_cold_archive.mjs'

const ORDER=['owner','core','hep','motion','staff','core-db','hep-db','redis']
const SLOTS={'owner':['owner-state'],'core':['core-files','core-logs'],
  'hep':['hep-media'],'motion':['motion-data'],'staff':[],
  'core-db':['core-db'],'hep-db':['hep-db'],'redis':['redis-state']}
const SECTIONS=Object.values(SLOTS).flat()
const IMAGE='sha256:4ab05801a605362b921756ce9dff4893add29c678076fe49a72d8cc3278806c6'
const LABEL='com.rehab.cold-controller-test'
const PREFIX='rehab-r41-ctrl-test-'
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['HOME','PATH','TMPDIR','LANG','LC_ALL','DOCKER_HOST','DOCKER_CONTEXT'].includes(k)))
function docker(args){
  const r=spawnSync('docker',args,{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000})
  if(r.status!==0)throw Error('TEST_DOCKER_'+args[0]+'_'+r.status)
  return r.stdout.trim()
}
const name=(ctx,s)=>PREFIX+ctx.id+'-'+s
const vol=(ctx,s)=>name(ctx,'vol-'+s)
const marker=s=>'NONCLINICAL-COLD-MARKER-'+s
function inspect(ctx,s){
  const n=name(ctx,s)
  const v=JSON.parse(docker(['inspect','--format','{"id":{{json .Id}},"image":{{json .Image}},"running":{{json .State.Running}},"exit":{{json .State.ExitCode}},"oom":{{json .State.OOMKilled}},"generation":{{json .State.StartedAt}},"restart":{{json .HostConfig.RestartPolicy.Name}},"network":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}},"owner":{{json (index .Config.Labels "com.rehab.cold-controller-test")}},"mounts":{{json .Mounts}}}',n]))
  assert.equal(v.owner,ctx.id);assert.equal(v.image,IMAGE)
  assert.equal(v.network,'none');assert.ok(!v.ports||Object.keys(v.ports).length===0)
  assert.deepEqual(v.mounts.map(m=>[m.Type,m.Name,m.Destination]).sort(),
    SLOTS[s].map(x=>['volume',vol(ctx,x),'/slots/'+x]).sort())
  return v
}
function pin(ctx,s){
  const v=inspect(ctx,s)
  return {service:s,identity:v.id,running:v.running,generation:v.generation,
    restartPolicy:v.restart,cleanExit:!v.running&&!v.oom&&v.exit===0}
}
function requirePin(ctx,s,id){
  assert.equal(inspect(ctx,s).id,id)
}
function assertExclusive(ctx){
  for(const s of ORDER){
    const info=inspect(ctx,s);assert.equal(info.running,false)
    for(const slot of SLOTS[s]){
      assert.equal(docker(['volume','inspect','--format','{{index .Labels "com.rehab.cold-controller-test"}}',vol(ctx,slot)]),ctx.id)
      const users=docker(['ps','-aq','--no-trunc','--filter','volume='+vol(ctx,slot)]).split(/\s+/).filter(Boolean)
      assert.deepEqual(users,[info.id])
    }
  }
}
function adapter(ctx,dir){
  const gate=join(dir,'synthetic-admission.json')
  return {
    scope:'synthetic-rehearsal',
    async readServices(){return ORDER.map(s=>pin(ctx,s))},
    async closeAdmission(id){await writeFile(gate,JSON.stringify({id,scope:'network-none test only'}),{flag:'wx',mode:0o600})},
    async assertAdmissionClosed(id){assert.equal(JSON.parse(await readFile(gate,'utf8')).id,id)},
    async drain(id){await this.assertAdmissionClosed(id);for(const s of ORDER)assert.equal(inspect(ctx,s).network,'none')},
    async releaseAdmission(id){try{await this.assertAdmissionClosed(id);await unlink(gate)}catch(e){if(e.code!=='ENOENT')throw e}},
    async holdRestart(s,id){requirePin(ctx,s,id);docker(['update','--restart=no',id])},
    async restoreRestart(s,id,policy){requirePin(ctx,s,id);assert.ok(['no','unless-stopped'].includes(policy));docker(['update','--restart='+policy,id])},
    async stopCleanly(s,id){requirePin(ctx,s,id);docker(['stop','--time','10',id])},
    async start(s,id){requirePin(ctx,s,id);docker(['start',id])},
    async awaitReady(s,id){requirePin(ctx,s,id);assert.equal(inspect(ctx,s).running,true);docker(['exec',id,'sh','-c','test -f /tmp/ready'])},
    async assertNoOtherWriters(){assertExclusive(ctx)}
  }
}
const delay=ms=>new Promise(r=>setTimeout(r,ms))
async function ready(ctx,s){
  for(let i=0;i<30;i++){
    try{docker(['exec',name(ctx,s),'sh','-c','test -f /tmp/ready']);return}catch{}
    await delay(200)
  }
  throw Error('TEST_SERVICE_NOT_READY')
}
function create(ctx,s,start){
  const args=['create','--name',name(ctx,s),'--label',LABEL+'='+ctx.id,
    '--network','none','--restart','unless-stopped','--tmpfs','/data:rw,size=16m','--entrypoint','sh']
  for(const slot of SLOTS[s]){
    docker(['volume','create','--label',LABEL+'='+ctx.id,vol(ctx,slot)])
    args.push('--mount','type=volume,source='+vol(ctx,slot)+',target=/slots/'+slot)
  }
  // Only constant nonclinical markers. The originally stopped service is
  // provisioned without starting; restore targets never write over markers.
  const script='trap "exit 0" TERM INT; touch /tmp/ready; while :; do sleep 1 & wait $!; done'
  docker([...args,IMAGE,'-c',script])
  if(start)docker(['start',name(ctx,s)])
}
async function sourceSetup(ctx){
  for(const s of ORDER){
    create(ctx,s,true);await ready(ctx,s)
    for(const slot of SLOTS[s]){
      docker(['exec',name(ctx,s),'sh','-c','printf "%s" "$1" > "$2"','sh',marker(slot),'/slots/'+slot+'/marker'])
    }
  }
  // Explicitly preserve a source service which was stopped before backup.
  docker(['stop','--time','10',name(ctx,'motion')])
}
function streamCopy(args,side){
  const child=spawn('docker',args,{env,stdio:side==='source'?['ignore','pipe','pipe']:['pipe','ignore','pipe']})
  // Consume immediately: a short tar producer can exit before scrypt or
  // archive-file creation finishes. ChildProcess may otherwise drain stdout.
  const output=side==='source'?child.stdout.pipe(new PassThrough()):child.stdin
  let error=''
  child.stderr.on('data',b=>{error=(error+b.toString()).slice(-2048)})
  const completion=new Promise((resolve,reject)=>{
    child.once('error',reject);child.once('close',code=>{
      if(code===0)resolve();else{console.error('Synthetic copy error',side,code,error);reject(Error('TEST_COPY_FAILED'))}
    })
  })
  completion.catch(()=>{})
  return {stream:output,
    async finish(){await completion},async cancel(){child.kill('SIGTERM');try{await completion}catch{}}}
}
const serviceFor=slot=>ORDER.find(s=>SLOTS[s].includes(slot))
function assertRestoredState(ctx,initial){
  for(const before of initial){
    const after=pin(ctx,before.service)
    assert.equal(after.identity,before.identity)
    assert.equal(after.running,before.running)
    assert.equal(after.restartPolicy,before.restartPolicy)
    if(after.running)docker(['exec',after.identity,'sh','-c','test -f /tmp/ready'])
  }
}
function cleanup(ctx){
  for(const s of ORDER){
    try{if(docker(['inspect','--format','{{index .Config.Labels "com.rehab.cold-controller-test"}}',name(ctx,s)])===ctx.id)
      docker(['rm','-f','-v',name(ctx,s)])}catch{}
  }
  for(const slot of SECTIONS){
    try{if(docker(['volume','inspect','--format','{{index .Labels "com.rehab.cold-controller-test"}}',vol(ctx,slot)])===ctx.id)
      docker(['volume','rm',vol(ctx,slot)])}catch{}
  }
}
async function interruptedChild(){
  const ctx={id:process.argv[3]},dir=process.argv[4]
  assert.match(ctx.id,/^[a-f0-9]{16}$/)
  assert.equal(await realpath(dir),dir)
  // Crash after the actual cold barrier is held, before any archive exists.
  await runColdBackup({directory:dir,adapter:adapter(ctx,dir),capture:async()=>{process.kill(process.pid,'SIGKILL')}})
}

async function main(){
  const ctx={id:randomBytes(8).toString('hex')},target={id:randomBytes(8).toString('hex')}
  const root=await realpath(await mkdtemp(join(tmpdir(),'rehab-r41-cold-ctrl-')))
  const crash=join(root,'crash'),normal=join(root,'normal')
  await mkdir(crash,{mode:0o700});await mkdir(normal,{mode:0o700})
  const passphrase=randomBytes(32).toString('hex')
  const snapshot='SYNTHETIC-R4-CONTROLLER-'+ctx.id,archive=join(root,snapshot)
  const started=Date.now()
  try{
    const host=JSON.parse(docker(['context','inspect']))[0].Endpoints.docker.Host
    assert.match(host,/^unix:\/\//)
    assert.ok(!env.DOCKER_HOST||env.DOCKER_HOST.startsWith('unix://'))
    assert.equal(docker(['image','inspect','--format','{{.Id}}',IMAGE]),IMAGE)
    await sourceSetup(ctx)
    const initial=ORDER.map(s=>pin(ctx,s))
    const proc=spawn(process.execPath,[fileURLToPath(import.meta.url),'crash',ctx.id,crash],
      {env,stdio:['ignore','ignore','inherit']})
    const child=await new Promise((resolve,reject)=>{
      proc.once('error',reject);proc.once('exit',(code,signal)=>resolve({code,signal}))
    })
    assert.equal(child.signal,'SIGKILL')
    assertExclusive(ctx)
    const interrupted=JSON.parse(await readFile(join(crash,'operation.json'),'utf8'))
    assert.equal(interrupted.phase,'COLD_CAPTURE')
    assert.ok((await stat(join(crash,'operation.lock'))).isFile())
    await recoverInterrupted({directory:crash,adapter:adapter(ctx,crash)})
    for(const s of ORDER)if(initial.find(x=>x.service===s).running)await ready(ctx,s)
    assertRestoredState(ctx,initial)
    assert.equal(JSON.parse(await readFile(join(crash,'operation.json'),'utf8')).phase,'ORIGINAL_RESTORED')
    const beginCapture=Date.now()
    let sourceDigest
    const receipt=await runColdBackup({directory:normal,adapter:adapter(ctx,normal),capture:async(cold)=>{
      const source={readPinnedColdState:async()=>{const p=await cold();sourceDigest=p.digest;return p},
        async openSection(slot){
          assert.ok(SECTIONS.includes(slot));return streamCopy(['cp','-a',name(ctx,serviceFor(slot))+':/slots/'+slot+'/.','-'],'source')
        }}
      return captureColdArchive({destination:archive,snapshot,passphrase,source,requiredSections:SECTIONS})
    }})
    assert.equal(receipt.originalRestored,true);assert.equal(receipt.result.recoveryVerified,false)
    assertRestoredState(ctx,initial)
    const restoreStart=Date.now()
    for(const s of ORDER)create(target,s,false)
    const sourceIds=new Set(ORDER.map(s=>inspect(ctx,s).id))
    const targetAdapter={
      async assertIndependent(d){
        assert.equal(d,sourceDigest);assertExclusive(target)
        for(const s of ORDER)assert.ok(!sourceIds.has(inspect(target,s).id))
      },
      async openSection(slot){assert.ok(SECTIONS.includes(slot));return streamCopy(['cp','-a','-',name(target,serviceFor(slot))+':/slots/'+slot+'/'],'target')}
    }
    await restoreColdArchive({directory:archive,snapshot,passphrase,requiredSections:SECTIONS,target:targetAdapter})
    for(const s of ORDER){
      docker(['start',name(target,s)]);await ready(target,s)
      for(const slot of SLOTS[s])assert.equal(docker(['exec',name(target,s),'cat','/slots/'+slot+'/marker']),marker(slot))
    }
    assertRestoredState(ctx,initial)
    console.log(JSON.stringify({scope:'eight disposable network-none services, seven source-volume slots plus synthetic Owner state; no clinical data or live R4',
      crashSignal:child.signal,interruptedAt:interrupted.phase,sourceStateRestored:true,
      initiallyStoppedServicePreserved:true,restartPoliciesRestored:true,archiveAuthenticated:true,
      restoredVolumeMarkers:SECTIONS.length,distinctTarget:true,sourceIdentityUnchanged:true,
      coldCaptureAndResumeMs:restoreStart-beginCapture,targetRestoreAndReadbackMs:Date.now()-restoreStart,
      elapsedMs:Date.now()-started,actualR4RecoveryVerified:false},null,2))
  }finally{
    cleanup(target);cleanup(ctx)
    await rm(root,{recursive:true,force:true})
  }
}
if(process.argv[2]==='crash')await interruptedChild()
else await main()
