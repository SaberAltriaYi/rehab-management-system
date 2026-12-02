// Actual physical-volume archive for the disposable C6 application fixture.
// This is NOT a production admission provider or a migration/clinical tool.
// Fixed fixture path, exact container/volume identities, no source DB writes,
// no daily containers/Keychain, and no host listener.
import {createHash,randomBytes} from 'node:crypto'
import {spawn,execFileSync} from 'node:child_process'
import {lstat,realpath,readFile,writeFile,mkdir,readdir,open,chmod} from 'node:fs/promises'
import {createReadStream,createWriteStream} from 'node:fs'
import {PassThrough} from 'node:stream'
import {join,dirname,basename} from 'node:path'
import {tmpdir,homedir} from 'node:os'
import {captureColdArchive,verifyColdArchive,restoreColdArchive} from './r4_cold_archive.mjs'
import {captureClosedOwnerStateAndVault,restoreDetachedOwnerStateAndVault} from '../../license-control/owner-state-recovery.mjs'
import {SecretVault} from '../../license-control/security.mjs'

const PROJECT='rehab-r41-restore-review-20261201'
const QA=PROJECT+'-physical'
const NODE='sha256:18e4fe4d4cd5910adeae41484d8d86eab438c5f98d27c917cb5403865b40e73b'
const SERVICES=['owner','core','hep','motion','staff','core-db','hep-db','redis']
const SLOTS={
  'core-files':['core','/app/data/rehab'],'core-logs':['core','/app/logs'],
  'hep-media':['hep','/app/media'],'motion-data':['motion','/data'],
  'core-db':['core-db','/var/lib/mysql'],'hep-db':['hep-db','/var/lib/mysql'],'redis':['redis','/data']
}
const MATERIAL={
  'tls-ca':['tls/ca.crt',0o644],'tls-leaf':['tls/server.crt',0o644],'tls-key':['tls/server.key',0o600],
  'jwt-key':['core-key/jwt.pem',0o644],'v1-public':['policy/public.pem',0o644],
  'v1-policy':['policy/policy.json',0o644],'v1-signature':['policy/policy.sig',0o644],
  'hep-trust':['trust/trust.p12',0o644],'redis-config':['redis.conf',0o600],
  'nginx-config':['nginx.conf',0o644],'core-env':['core.env',0o600],
  'hep-env':['hep.env',0o600],'core-db-env':['core-db.env',0o600],
  'hep-db-env':['hep-db.env',0o600],'motion-env':['motion.env',0o600],
  'owner-env':['owner.env',0o600],'material-receipt':['application-receipt.json',0o600]
}
const names=[...Object.keys(SLOTS).map(x=>'volume-'+x),...Object.keys(MATERIAL),'request-probe']
const check=(ok,code)=>{if(!ok)throw Error(code)}
const sha=b=>createHash('sha256').update(b).digest('hex')
const hash=v=>sha(JSON.stringify(v))
const id=/^[a-f0-9]{64}$/
const op=/^[a-f0-9]{32}$/
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['HOME','PATH','TMPDIR','LANG','LC_ALL'].includes(k)))
const dockerPath=await realpath('/Applications/Docker.app/Contents/Resources/bin/docker')
const sock=await realpath(join(homedir(),'.docker/run/docker.sock'))
check((await lstat(sock)).isSocket(),'PHYSICAL_LOCAL_DOCKER_REQUIRED')
const dockerArgs=['--host','unix://'+sock]
function run(args){
  try{return execFileSync(dockerPath,[...dockerArgs,...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000,maxBuffer:1024*1024}).trim()}
  catch{throw Error('PHYSICAL_DOCKER_FAILED_'+args[0])}
}
function stream(args,side,section){
  const child=spawn(dockerPath,[...dockerArgs,...args],{env,stdio:side==='source'?['ignore','pipe','pipe']:['pipe','ignore','pipe']})
  // ChildProcess flushes unread stdout after exit. Attach the bounded
  // stream immediately: small tar sections may finish while the archive
  // writer derives its encryption key and opens the output file.
  const output=side==='source'?new PassThrough({highWaterMark:65536}):null
  if(output){
    child.stdout.on('error',e=>output.destroy(e))
    child.stdout.pipe(output)
  }
  let diagnostic=''
  child.stderr.on('data',b=>{if(diagnostic.length<4096)diagnostic+=b.toString().slice(0,4096-diagnostic.length)})
  const done=new Promise((resolve,reject)=>{
    child.once('error',reject);child.once('close',code=>{
      if(code===0)return resolve()
      const safe=['no such file','permission denied','not running','could not find','not a directory','invalid argument','operation not permitted','error response from daemon','context canceled'].filter(x=>diagnostic.toLowerCase().includes(x))
      console.error('PHYSICAL_COPY_FAILED section='+section+' status='+code+' classification='+JSON.stringify(safe))
      reject(Error('PHYSICAL_COPY_FAILED_'+code))
    })
  });done.catch(()=>{})
  return {stream:side==='source'?output:child.stdin,async finish(){await done},
    async cancel(){output?.destroy();child.kill('SIGTERM');try{await done}catch{}}}
}
async function privateDir(p){
  const s=await lstat(p)
  check(s.isDirectory()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&(s.mode&0o077)===0,
    'PHYSICAL_FIXTURE_PRIVATE_ROOT')
}
async function regular(p){
  const s=await lstat(p)
  check(s.isFile()&&!s.isSymbolicLink()&&await realpath(p)===p&&s.uid===process.getuid()&&s.nlink===1&&
    (s.mode&0o022)===0&&s.size>0&&s.size<4*1024*1024,'PHYSICAL_MATERIAL_FILE')
  return s
}
async function absent(p){try{await lstat(p);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
async function put(p,v){await writeFile(p,JSON.stringify(v),{flag:'wx',mode:0o600});const f=await open(p,'r');try{await f.sync()}finally{await f.close()}}
const sourceVolume=s=>PROJECT+'-qa-'+s
const targetVolume=s=>QA+'-'+s
const root=process.argv[2],phase=process.argv[3]
await privateDir(root)
check(dirname(root)===await realpath(tmpdir())&&/^r4-installer-reference-qa-[A-Za-z0-9]+$/.test(basename(root)),
  'PHYSICAL_PRODUCTION_NOT_ADMITTED')
check(['capture','capture-interrupt','restore'].includes(phase),'PHYSICAL_PHASE')
const source=join(root,PROJECT),material=join(source,'runtime-material'),target=join(root,'physical-restored')
await privateDir(source);await privateDir(material)
const plan=JSON.parse(await readFile(join(root,'physical-source.json'),'utf8'))
check(op.test(plan.operationId)&&op.test(plan.runId)&&Object.keys(plan.containers).sort().join('|')===[...SERVICES].sort().join('|')&&
  SERVICES.every(s=>id.test(plan.containers[s]))&&new Set(Object.values(plan.containers)).size===8,'PHYSICAL_PLAN')
const operationId=plan.operationId
const archiveRoot=join(root,'physical-archives'),ownerArchiveRoot=join(root,'physical-owner-archives')
const archive=join(archiveRoot,operationId),ownerArchive=join(ownerArchiveRoot,operationId),metaFile=join(root,'physical-meta.json')
const fileFor=n=>n==='request-probe'?join(source,'owner-data','fixture-request.json'):join(material,MATERIAL[n][0])
const inspectMany=containers=>run(['inspect','--format',
  '{"id":{{json .Id}},"name":{{json .Name}},"running":{{json .State.Running}},"exit":{{json .State.ExitCode}},"oom":{{json .State.OOMKilled}},"restart":{{json .HostConfig.RestartPolicy.Name}},"network":{{json .HostConfig.NetworkMode}},"ports":{{json .HostConfig.PortBindings}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"label":{{json (index .Config.Labels "rehab.qa.transport")}},"volumes":[{{range $i,$m := .Mounts}}{{if $i}},{{end}}{"type":{{json $m.Type}},"name":{{if eq $m.Type "volume"}}{{json $m.Name}}{{else}}null{{end}},"dest":{{json $m.Destination}}}{{end}}]}',...containers]).split('\n').map(JSON.parse)
const volumeLabels=vols=>run(['volume','inspect','--format','{{.Name}}|{{index .Labels "rehab.qa.transport"}}',...vols]).split('\n')
async function coldPin(){
  const rows=[]
  const observed=inspectMany(SERVICES.map(s=>plan.containers[s]))
  const labels=volumeLabels(Object.keys(SLOTS).map(sourceVolume))
  for(const [i,s] of SERVICES.entries()){
    const r=observed[i]
    check(r.id===plan.containers[s]&&r.name==='/'+PROJECT+'-'+s+'-1'&&r.project===PROJECT&&r.label===plan.runId&&
      !r.running&&!r.oom&&r.restart==='no'&&!r.ports?.length&&Object.keys(r.ports??{}).length===0,
      'PHYSICAL_COLD_BARRIER')
    check(['core-db','hep-db','redis','owner'].includes(s)?r.exit===0:[0,143].includes(r.exit),'PHYSICAL_UNCLEAN_STOP')
    const expected=Object.entries(SLOTS).filter(([,v])=>v[0]===s)
    const mounts=r.volumes.filter(v=>v.type==='volume')
    check(mounts.length===expected.length&&expected.every(([slot,[,dest]])=>mounts.some(v=>v.name===sourceVolume(slot)&&v.dest===dest)),
      'PHYSICAL_VOLUME_SET')
    for(const [slot] of expected){
      const vol=sourceVolume(slot)
      check(labels.includes(vol+'|'+plan.runId)&&run(['ps','-aq','--no-trunc','--filter','volume='+vol])===r.id,
        'PHYSICAL_OTHER_VOLUME_USER')
    }
    rows.push({service:s,id:r.id,exit:r.exit,volumes:mounts})
  }
  const files=[]
  for(const n of [...Object.keys(MATERIAL),'request-probe']){
    const s=await regular(fileFor(n))
    files.push([n,s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs])
  }
  return {digest:hash({operationId,rows,files}),rows}
}
const binding={sourceDigest:hash({operationId,containers:plan.containers}),targetDigest:hash({operationId,target:QA})}
if(phase.startsWith('capture')){
  const initial=await coldPin()
  if(!await absent(metaFile)){
    const m=JSON.parse(await readFile(metaFile,'utf8'))
    check(m.operationId===operationId&&m.sourceDigest===initial.digest,'PHYSICAL_CAPTURE_BINDING')
    const verified=await verifyColdArchive({directory:archive,snapshot:operationId,passphrase:m.passphrase,requiredSections:names})
    check(verified.sourceDigest===initial.digest&&sha(await readFile(join(archive,'manifest.gcm')))===m.archiveDigest,
      'PHYSICAL_ARCHIVE_CHANGED')
    await verifyColdArchive({directory:ownerArchive,snapshot:operationId,passphrase:m.passphrase,requiredSections:['owner-state','owner-vault-reference']})
    check(sha(await readFile(join(ownerArchive,'manifest.gcm')))===m.ownerArchiveDigest,'PHYSICAL_OWNER_ARCHIVE_CHANGED')
    console.log(JSON.stringify({operationId,archiveDigest:m.archiveDigest,ownerArchiveDigest:m.ownerArchiveDigest,
      physicalVolumes:7,materialFiles:17,archiveBytes:m.archiveBytes,ownerStateDigest:m.ownerStateDigest,
      sourceCold:true,receiptRecovered:true,productionAdmitted:false}));process.exit(0)
  }
  await mkdir(archiveRoot,{mode:0o700});await mkdir(ownerArchiveRoot,{mode:0o700})
  const passphrase=randomBytes(32).toString('hex')
  const cold=async()=>{const p=await coldPin();check(p.digest===initial.digest,'PHYSICAL_SOURCE_CHANGED');return p}
  await captureColdArchive({destination:archive,snapshot:operationId,passphrase,requiredSections:names,
    source:{readPinnedColdState:cold,async openSection(n){
      await cold()
      if(n.startsWith('volume-')){
        const [s,d]=SLOTS[n.slice(7)]
        return stream(['cp','-a',plan.containers[s]+':'+d+'/.','-'],'source',n)
      }
      const input=createReadStream(fileFor(n))
      return {stream:input,async finish(){await cold()},async cancel(){input.destroy()}}
    }}})
  const launch=JSON.parse(await readFile(join(source,'fixture-vault-launch.json'),'utf8'))
  const vault=SecretVault.restoreRecoveryReference(launch.reference,launch.passphrase,launch.context)
  launch.passphrase=''
  const owner=await captureClosedOwnerStateAndVault({sourceFile:join(source,'owner-data','owner.sqlite'),
    destination:ownerArchive,snapshot:operationId,passphrase,assertCold:cold},binding,vault)
  const verified=await verifyColdArchive({directory:archive,snapshot:operationId,passphrase,requiredSections:names})
  const m={operationId,sourceDigest:initial.digest,passphrase,archiveDigest:sha(await readFile(join(archive,'manifest.gcm'))),
    ownerArchiveDigest:sha(await readFile(join(ownerArchive,'manifest.gcm'))),ownerStateDigest:owner.ownerStateDigest,
    archiveBytes:Object.values(verified.sections).reduce((s,r)=>s+r.bytes,0)}
  await put(metaFile,m)
  if(phase==='capture-interrupt')process.exit(73)
  console.log(JSON.stringify({operationId,archiveDigest:m.archiveDigest,ownerArchiveDigest:m.ownerArchiveDigest,
    physicalVolumes:7,materialFiles:17,archiveBytes:m.archiveBytes,ownerStateDigest:m.ownerStateDigest,
    sourceCold:true,receiptRecovered:false,productionAdmitted:false}));process.exit(0)
}
const meta=JSON.parse(await readFile(metaFile,'utf8'))
check(meta.operationId===operationId&&sha(await readFile(join(archive,'manifest.gcm')))===meta.archiveDigest&&
  sha(await readFile(join(ownerArchive,'manifest.gcm')))===meta.ownerArchiveDigest,'PHYSICAL_ARCHIVE_BINDING')
check(await absent(target),'PHYSICAL_TARGET_EXISTS')
const existing=new Set(run(['volume','ls','-q']).split(/\s+/))
check(Object.keys(SLOTS).every(s=>!existing.has(targetVolume(s))),'PHYSICAL_TARGET_VOLUME_EXISTS')
check(!run(['ps','-aq','--filter','name='+QA+'-carrier-']),'PHYSICAL_TARGET_CARRIER_EXISTS')
await mkdir(target,{mode:0o700})
const targetMat=join(target,'runtime-material');await mkdir(targetMat,{mode:0o700})
for(const d of ['tls','core-key','policy','trust']){await mkdir(join(targetMat,d),{mode:0o755});await chmod(join(targetMat,d),0o755)}
const carriers={}
let requestFile=join(target,'fixture-request.json')
try{
  for(const slot of Object.keys(SLOTS)){
    const volume=targetVolume(slot)
    run(['volume','create','--label','rehab.qa.transport='+plan.runId,volume])
    const c=run(['create','--pull','never','--name',QA+'-carrier-'+slot,'--label','rehab.qa.transport='+plan.runId,
      '--network','none','--mount','type=volume,source='+volume+',target=/qa-volume,volume-nocopy',NODE,'true'])
    check(id.test(c),'PHYSICAL_TARGET_CARRIER_ID');carriers[slot]=c
  }
  const detached=async sourceDigest=>{
    check(sourceDigest===meta.sourceDigest,'PHYSICAL_RESTORE_SOURCE')
    await privateDir(target);await privateDir(targetMat)
    const observed=inspectMany(Object.values(carriers))
    for(const [i,[slot,c]] of Object.entries(carriers).entries()){
      const r=observed[i],v=targetVolume(slot)
      check(r.id===c&&r.name==='/'+QA+'-carrier-'+slot&&r.label===plan.runId&&!r.running&&r.network==='none'&&
        r.volumes.length===1&&r.volumes[0].name===v&&r.volumes[0].dest==='/qa-volume'&&
        run(['ps','-aq','--no-trunc','--filter','volume='+v])===c,
        'PHYSICAL_TARGET_IDENTITY')
    }
  }
  await restoreColdArchive({directory:archive,snapshot:operationId,passphrase:meta.passphrase,requiredSections:names,
    target:{assertIndependent:detached,async openSection(n){
      if(n.startsWith('volume-'))return stream(['cp','-a','-',carriers[n.slice(7)]+':/qa-volume/'],'target',n)
      const [path,mode]=n==='request-probe'?[requestFile,0o600]:[join(targetMat,MATERIAL[n][0]),MATERIAL[n][1]]
      const out=createWriteStream(path,{flags:'wx',mode})
      return {stream:out,async finish(){await chmod(path,mode);const f=await open(path,'r');try{await f.sync()}finally{await f.close()}},async cancel(){out.destroy()}}
    }}})
  const owner=await restoreDetachedOwnerStateAndVault({directory:ownerArchive,snapshot:operationId,passphrase:meta.passphrase,
    targetDirectory:join(target,'owner-data'),expectedOwnerStateDigest:meta.ownerStateDigest,
    assertDetached:()=>detached(meta.sourceDigest)},binding)
  const old=JSON.parse(await readFile(join(source,'fixture-vault-launch.json'),'utf8'))
  const launchPass=randomBytes(32).toString('hex')
  const context={snapshot:operationId,...binding,ownerStateDigest:meta.ownerStateDigest}
  await put(join(target,'fixture-vault-launch.json'),{reference:owner.vault.sealRecoveryReference(launchPass,context),
    passphrase:launchPass,context,expectedKid:old.expectedKid})
  const request=await readFile(requestFile)
  await writeFile(join(target,'owner-data','fixture-request.json'),request,{flag:'wx',mode:0o600});request.fill(0)
  for(const c of Object.values(carriers))run(['rm',c])
  console.log(JSON.stringify({operationId,archiveDigest:meta.archiveDigest,ownerArchiveDigest:meta.ownerArchiveDigest,
    physicalVolumes:7,materialFiles:17,ownerStateDigest:meta.ownerStateDigest,ownerStateAndVaultRestored:true,
    targetVolumes:Object.keys(SLOTS).map(targetVolume),targetIndependent:true,productionAdmitted:false}))
}catch(e){
  // Leave uniquely labelled target resources for the parent fixture to
  // inspect and remove. Never clean any non-fixture container or volume.
  throw e
}
