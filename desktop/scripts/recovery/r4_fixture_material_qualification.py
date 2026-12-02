"""Start actual C6 application images using recovered fixture references.

Strictly disposable, authorized reference fixture only. Never read installed
R4 private material or use a production deployment. Fresh static schema only;
this does not restore the seven physical volumes or qualify a real R4 backup.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from r4_detached_owner_core_qualification import (
    TARGET, TARGET_NETWORK, NODE, BASE_SHA, ROOT, docker, sha, put, wait,
    no_target, source_inventory, digest, require, name, run
)
import secrets

PIN = "b2594e91426bb88bbb5aeb68735435aaa51589a4b9ef42e3510d1a4b375e1793"
S = ROOT / "desktop/license-control"
OWNER = """import {readFileSync} from 'node:fs'
import {createPrivateKey,createPublicKey,sign,verify} from 'node:crypto'
import {SecretVault} from '/qa/recovery-security.mjs'
import {OwnerLicenseStore} from '/qa/runtime/owner/store.mjs'
import {OwnerLicensingService} from '/qa/runtime/owner/service.mjs'
import {createOwnerControlServer} from '/qa/runtime/owner/http.mjs'
import {detachedCoreTransportFromEnvironment} from '/qa/runtime/owner/r4-detached-core-transport.mjs'
const launch=JSON.parse(readFileSync('/qa/vault-launch.json','utf8'))
const vault=SecretVault.restoreRecoveryReference(launch.reference,launch.passphrase,launch.context)
launch.passphrase=''
const store=new OwnerLicenseStore(process.env.REHAB_OWNER_DB_PATH)
const service=new OwnerLicensingService(store,vault,{coreTransport:detachedCoreTransportFromEnvironment()})
const key=service.db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
const challenge=Buffer.from('fixture-original-owner-identity')
if(!service.hasOwner||!store.verifyAuditChain()||key?.kid!==launch.expectedKid||
 !verify(null,challenge,createPublicKey(key.public_pem),sign(null,challenge,
 createPrivateKey(vault.decrypt(key.private_encrypted,'issuer-key:'+key.kid)))))throw Error('RESTORED_OWNER_IDENTITY_MISMATCH')
const server=createOwnerControlServer(service,{tlsOptions:{cert:readFileSync(process.env.REHAB_OWNER_TLS_CERT),
 key:readFileSync(process.env.REHAB_OWNER_TLS_KEY),minVersion:'TLSv1.2'},
 adminRecoveryEnabled:false,permittedBrowserOrigin:[process.env.REHAB_OWNER_BROWSER_ORIGIN]})
server.requestTimeout=10000;server.headersTimeout=15000
server.listen(9444,'127.0.0.1',()=>console.log(JSON.stringify({fixtureOwnerReady:true,issuer:key.kid})))
process.once('SIGTERM',()=>server.close(()=>{store.close();process.exitCode=0}))
"""
DRIVER = """import https from 'node:https'
import {readFileSync,writeFileSync} from 'node:fs'
import {randomBytes,createHash} from 'node:crypto'
const replay=process.argv[2]==='replay'
const probeFile='/qa/owner-data/fixture-request.json'
const saved=replay?JSON.parse(readFileSync(probeFile,'utf8')):null
const key=saved?.key??randomBytes(32).toString('base64url')
function id(scope){
 const b=createHash('sha256').update('rehab-owner-rule-a\\0'+scope+'\\0'+key).digest().subarray(0,16)
 b[6]=(b[6]&15)|128;b[8]=(b[8]&63)|128
 const s=b.toString('hex');return s.slice(0,8)+'-'+s.slice(8,12)+'-'+s.slice(12,16)+'-'+s.slice(16,20)+'-'+s.slice(20)
}
const input=saved?.input??{organization:'Restored fixture QA',applicationKind:'ORGANIZATION',contactName:'QA Contact',
 contactEmail:'qa@example.invalid',requestKey:key,credentials:{username:'restoreqaadmin',
 password:randomBytes(9).toString('base64url')+'A1'}}
async function call(){
 return new Promise((resolve,reject)=>{
 const req=https.request({hostname:'127.0.0.1',port:9444,path:'/public/v1/applications',method:'POST',
 ca:readFileSync('/qa/tls/ca.crt'),rejectUnauthorized:true,agent:false,signal:AbortSignal.timeout(15000),
 headers:{'content-type':'application/json'}},res=>{
 let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(b)}))
 });req.on('error',reject);req.end(JSON.stringify(input))
 })
}
const a=await call(),b=await call()
if(a.status!==201||b.status!==201||a.body.applicationId!==id('application')||
 a.body.tenantId!==id('tenant')||b.body.applicationId!==a.body.applicationId||
 b.body.idempotent!==true||(replay&&a.body.idempotent!==true)){
 const safe=v=>/^[A-Z0-9_]{1,80}$/.test(v??'')?v:null
 console.log(JSON.stringify({qualified:false,httpStatus:a.status,duplicateHttpStatus:b.status,error:safe(a.body.error),duplicateError:safe(b.body.error)}))
}else {
 if(!replay&&process.argv[2]==='persist')writeFileSync(probeFile,JSON.stringify({key,input}),{mode:0o600,flag:'wx'})
 console.log(JSON.stringify({qualified:true,httpStatus:a.status,requestId:id('application'),tenantId:id('tenant'),duplicateIdempotent:true,replay}))
}
"""


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", required=True, type=Path)
    p.add_argument("--kit", required=True, type=Path)
    p.add_argument("--bootstrap", required=True, type=Path)
    p.add_argument("--physical-rehearsal",action="store_true")
    a = p.parse_args()
    os.umask(0o077)
    root = a.root
    require(root.resolve() == root and root.parent == Path(tempfile.gettempdir()).resolve()
            and re.fullmatch(r"r4-installer-reference-qa-[A-Za-z0-9]+", root.name)
            and root.stat().st_uid == os.getuid() and root.stat().st_mode & 0o077 == 0,
            "MATERIAL_FIXTURE_ONLY")
    target = root / TARGET
    mat = target / "runtime-material"
    receipt = json.loads((mat / "application-receipt.json").read_text())
    reservation = json.loads((target / "reservation.json").read_text())
    require(receipt["operationId"] == reservation["operationId"] and receipt["productionAdmitted"] is False
            and receipt["namespacePinRequired"] and receipt["vaultRequired"], "MATERIAL_RECEIPT_SCOPE")
    require(sha(a.kit/"release-manifest.json") == PIN and sha(a.bootstrap) == BASE_SHA, "MATERIAL_KIT_PIN")
    manifest = json.loads((a.kit/"release-manifest.json").read_text())
    require(manifest["candidateId"] == "R4.1-20261202-C6" and manifest["aiEnabled"] is False, "MATERIAL_KIT_SCOPE")
    inventory = {n:h for h,n in (line.split("  ",1) for line in (a.kit/"PAYLOAD-SHA256SUMS").read_text().splitlines())}
    require(sha(a.kit/"PAYLOAD-SHA256SUMS") == manifest["artifactInventory"]["sha256"], "MATERIAL_INVENTORY")
    images = json.loads((a.kit/"image-map.json").read_text())
    require(sha(a.kit/"image-map.json")==inventory["image-map.json"], "MATERIAL_IMAGES")
    runtime = a.kit/"owner-runtime"
    files = [f for f in runtime.rglob("*") if f.is_file()]
    require(len(files)==35 and all(not f.is_symlink() and sha(f)==inventory[f.relative_to(a.kit).as_posix()] for f in files),
            "MATERIAL_OWNER_BYTES")
    before=source_inventory()
    no_target()
    ids={}
    all_ids=[]
    networks=[]
    specs={}
    active_project=TARGET
    physical_project=TARGET+"-physical"
    slots={("core","/app/data/rehab"):"core-files",("core","/app/logs"):"core-logs",
           ("hep","/app/media"):"hep-media",("motion","/data"):"motion-data",
           ("core-db","/var/lib/mysql"):"core-db",("hep-db","/var/lib/mysql"):"hep-db",("redis","/data"):"redis"}
    network=None
    stage="preflight"
    runid=receipt["operationId"]
    measurements=[]
    volumes=[]
    result={"qualified":False,"restoreOperationId":runid,"scope":"synthetic sealed runtime references and restored Owner state; fresh static Core/HEP databases",
            "realR4RecoveryVerified":False,"fullPhysicalVolumeRestoreVerified":False,"productionAdmitted":False}
    def measure():
        host=shutil.disk_usage(root).free
        vm=None
        if "staff" in ids:
            q=docker("exec",ids["staff"],"df","-Pk","/",check=False,timeout=5)
            if q.returncode==0:
                v=q.stdout.decode().splitlines()[-1].split()[-3]
                if v.isdigit():vm=int(v)*1024
        measurements.append({"stage":stage,"hostAvailableBytes":host,"vmAvailableBytes":vm})
    def start(s,net,opts=(),cmd=(),env=None):
        img=NODE if s=="owner" else images[s]
        require(docker("image","inspect","--format","{{.Id}}",img).stdout.decode().strip()==img,"MATERIAL_IMAGE_PIN")
        if a.physical_rehearsal and active_project==TARGET and "--tmpfs" in opts:
            converted=[]
            i=0
            while i<len(opts):
                if opts[i]=="--tmpfs":
                    path=opts[i+1].split(":")[0];slot=slots[(s,path)]
                    vol=TARGET+"-qa-"+slot
                    docker("volume","create","--label","rehab.qa.transport="+runid,vol)
                    volumes.append(vol)
                    if slot in {"core-files","core-logs","hep-media","motion-data"}:
                        docker("run","--rm","--pull","never","--network","none","--mount",
                               "type=volume,source="+vol+",target=/qa-volume",NODE,"chmod","1777","/qa-volume")
                    converted.extend(("--mount","type=volume,source="+vol+",target="+path))
                    i+=2
                else:
                    converted.append(opts[i]);i+=1
            opts=tuple(converted)
        if active_project==TARGET:
            specs[s]=(net,opts,cmd,env)
        q=docker("run","-d","--pull","never","--name",active_project+"-"+s+"-1","--network",net,"--restart","no",
                 "--platform",manifest["installKit"]["selectedImagePlatforms"].get(s,"linux/arm64"),
                 "--label","com.docker.compose.project="+active_project,"--label","com.docker.compose.service="+s,
                 "--label","rehab.qa.transport="+runid,
                 *(("--env-file",str(env)) if env else ()),*opts,img,*cmd)
        ident=q.stdout.decode().strip()
        require(re.fullmatch(r"[a-f0-9]{64}",ident),"MATERIAL_CONTAINER_ID")
        ids[s]=ident
        all_ids.append(ident)
        measure()
        return ident
    def probe(s,url,ca=False):
        require(docker("inspect","--format","{{.State.Running}}",ids[s]).stdout.strip()==b"true","MATERIAL_"+s.upper()+"_EXITED")
        return docker("exec",ids["staff"],"curl","-fsS","--noproxy","*","--max-time","3",
                      *(("--cacert","/etc/nginx/tls/ca.crt") if ca else ()),url,check=False,timeout=5).returncode==0
    def ready_db(s):
        return docker("exec",ids[s],"sh","-c",'test "$(cat /proc/1/comm)" = mysqld && mysqladmin ping -h 127.0.0.1 --silent',
                      check=False,timeout=5).returncode==0
    try:
        measure()
        stage="internal-network"
        network=docker("network","create","--internal","--driver","bridge","--label","rehab.qa.transport="+runid,
                       TARGET_NETWORK).stdout.decode().strip()
        networks.append(network)
        require(docker("network","inspect","--format","{{.Internal}}",network).stdout.strip()==b"true","MATERIAL_INTERNAL_NETWORK")
        stage="staff"
        staff=start("staff",TARGET_NETWORK,("--memory","128m","--entrypoint","nginx",
                    "-v",str(mat/"tls")+":/etc/nginx/tls:ro","-v",str(mat/"nginx.conf")+":/qa-nginx.conf:ro"),
                    ("-c","/qa-nginx.conf","-g","daemon off;"))
        ns="container:"+staff
        ip=docker("inspect","--format","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",staff).stdout.decode().strip()
        nsid=docker("exec",staff,"readlink","/proc/self/ns/net").stdout.decode().strip()
        stage="core-db"
        start("core-db",TARGET_NETWORK,("--memory","950m","--network-alias","core-db","--tmpfs","/var/lib/mysql:rw,size=768m",
              "-v",str(a.bootstrap)+":/docker-entrypoint-initdb.d/001-bootstrap.sql:ro"),
              ("--character-set-server=utf8mb4","--collation-server=utf8mb4_unicode_ci"),mat/"core-db.env")
        wait("core-db-ready",lambda:ready_db("core-db"),100)
        stage="hep-db"
        init=a.kit/"install-sources/hep/db/migrations"
        names={"V001__hep_core.sql","V002__hep_notifications.sql","V003__hep_rule_a_tenant_registry.sql"}
        require({f.name for f in init.iterdir()}==names and all(sha(init/n)==inventory[(init/n).relative_to(a.kit).as_posix()] for n in names),"MATERIAL_HEP_SCHEMA")
        start("hep-db",TARGET_NETWORK,("--memory","950m","--network-alias","hep-db","--tmpfs","/var/lib/mysql:rw,size=768m",
              "-v",str(init)+":/docker-entrypoint-initdb.d:ro"),
              ("--character-set-server=utf8mb4","--collation-server=utf8mb4_unicode_ci"),mat/"hep-db.env")
        wait("hep-db-ready",lambda:ready_db("hep-db"),100)
        stage="redis"
        start("redis",TARGET_NETWORK,("--memory","128m","--network-alias","redis","--tmpfs","/data:rw,size=64m",
              "-v",str(mat/"redis.conf")+":/run/redis.conf:ro"),("redis-server","/run/redis.conf"))
        policy=("-v",str(mat/"policy")+":/run/r8-policy:ro")
        stage="core"
        start("core",ns,("--memory","1800m","--tmpfs","/app/data/rehab:rw,size=128m,mode=1777",
              "--tmpfs","/app/logs:rw,size=128m,mode=1777",*policy,"-v",str(mat/"core-key")+":/run/r8-key:ro"),
              env=mat/"core.env")
        wait("core-ready",lambda:probe("core","http://127.0.0.1:48080/actuator/health"))
        stage="hep"
        start("hep",ns,("--memory","800m","--tmpfs","/app/media:rw,size=128m,mode=1777",
              *policy,"-v",str(mat/"trust")+":/run/r8-tls:ro"),env=mat/"hep.env")
        stage="motion"
        start("motion",ns,("--memory","512m","--tmpfs","/data:rw,size=128m,mode=1777",*policy),env=mat/"motion.env")
        wait("hep-ready",lambda:probe("hep","http://127.0.0.1:8088/health"))
        wait("motion-ready",lambda:probe("motion","http://127.0.0.1:8806/api/health"))
        stage="restored-owner"
        require(re.fullmatch(r"\d+\.\d+\.\d+\.\d+",ip) and re.fullmatch(r"net:\[\d+\]",nsid),"MATERIAL_NAMESPACE_PIN")
        # No source namespace pin or plaintext vault key is imported.
        # Apply new namespace metadata to a separate private launch env only.
        launch_env=target/"fixture-owner-launch.env"
        require(not launch_env.exists(),"MATERIAL_LAUNCH_ENV_OCCUPIED")
        put(launch_env,(mat/"owner.env").read_bytes()+("REHAB_R41_DETACHED_INTERNAL_IPV4="+ip+"\nREHAB_R41_DETACHED_NETNS="+nsid+"\n").encode())
        owner_file=target/"fixture-owner-serve.mjs";driver_file=target/"fixture-driver.mjs"
        require(not owner_file.exists() and not driver_file.exists(),"MATERIAL_LAUNCHER_OCCUPIED")
        put(owner_file,OWNER);put(driver_file,DRIVER)
        start("owner",ns,("--memory","256m","-v",str(runtime)+":/qa/runtime:ro",
              "-v",str(mat/"tls")+":/qa/tls:ro","-v",str(mat/"policy")+":/qa/policy:ro",
              "-v",str(target/"owner-data")+":/qa/owner-data:rw",
              "-v",str(target/"fixture-vault-launch.json")+":/qa/vault-launch.json:ro",
              "-v",str(S/"security.mjs")+":/qa/recovery-security.mjs:ro",
              "-v",str(owner_file)+":/qa/serve.mjs:ro","-v",str(driver_file)+":/qa/driver.mjs:ro"),
              ("node","/qa/serve.mjs"),launch_env)
        wait("restored-owner-ready",lambda:probe("owner","https://127.0.0.1:9444/health",True),30)
        stage="actual-business"
        driver=json.loads(docker("exec",ids["owner"],"node","/qa/driver.mjs",*(("persist",) if a.physical_rehearsal else ()),timeout=45).stdout.decode())
        result["business"]=driver
        require(driver["qualified"] is True,"MATERIAL_BUSINESS_READBACK")
        logs=docker("logs",staff).stdout.decode().splitlines()
        matches=[l.split() for l in logs if l.startswith(driver["requestId"]+" ")]
        require(matches==[[driver["requestId"],"200","200","127.0.0.1:48080"]],"MATERIAL_UPSTREAM_RECEIPT")
        owner_logs=docker("logs",ids["owner"]).stdout.decode().splitlines()
        owner_ready=[json.loads(l) for l in owner_logs if l.startswith('{"fixtureOwnerReady":')]
        require(len(owner_ready)==1 and owner_ready[0]["fixtureOwnerReady"] is True,"MATERIAL_OWNER_RECEIPT")
        rows={}
        for s,ident in ids.items():
            fmt='{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.PortBindings}}|{{index .Config.Labels "rehab.qa.transport"}}'
            r=docker("inspect","--format",fmt,ident).stdout.decode().strip().split("|")
            expected=TARGET_NETWORK if s in {"staff","core-db","hep-db","redis"} else ns
            require(r==[ident,NODE if s=="owner" else images[s],"true",expected,r[4],runid] and not json.loads(r[4]),"MATERIAL_TOPOLOGY")
            rows[s]={"id":ident,"image":r[1],"network":expected}
        member_ids=json.loads(docker("network","inspect","--format","{{json .Containers}}",network).stdout.decode())
        require(set(member_ids)=={ids[s] for s in ("staff","core-db","hep-db","redis")},"MATERIAL_NETWORK_MEMBERS")
        measure()
        result.update(qualified=True,candidateId=manifest["candidateId"],manifestSha256=PIN,
                      leafSha256=receipt["leafSha256"],materialSetDigest=receipt["materialSetDigest"],
                      originalOwnerIssuer=owner_ready[0]["issuer"],business=driver,gatewayReceipt=matches[0],
                      containers=rows,networkId=network,hostPorts=False,ownerEntry="fixture-only C6 service/http with restored vault object, not C6 CLI",
                      aiEnabled=False,capacitySamples=measurements)
        if a.physical_rehearsal:
            result["qualified"]=False
            source_ids=dict(ids)
            stage="physical-markers"
            marker=secrets.token_hex(16)
            for (s,path),slot in slots.items():
                if slot in {"core-files","core-logs","hep-media","motion-data"}:
                    docker("exec",ids[s],"sh","-c",'printf "%s" "$1" > "$2/.rehab-qa-recovery-marker"',"qa",marker,path)
            physical_op=secrets.token_hex(16)
            put(root/"physical-source.json",json.dumps({"operationId":physical_op,"runId":runid,"containers":source_ids}))
            order=("owner","core","hep","motion","staff","core-db","hep-db","redis")
            stage="physical-cold-stop"
            for s in order:docker("stop","-t","50",ids[s],timeout=65)
            helper=ROOT/"desktop/scripts/recovery/r4_fixture_physical_archive.mjs"
            def archive_phase(phase,expected):
                q=run(["node",helper,root,phase],timeout=360,check=False)
                if q.returncode!=expected:
                    stderr=q.stderr.decode(errors="replace")
                    diagnostic=re.findall(r"\b(?:PHYSICAL|COLD|ARCHIVE|OWNER|EMPTY_ARCHIVE)_[A-Z0-9_]+\b",stderr)
                    result["physicalDiagnostic"]=list(dict.fromkeys(diagnostic))[:12]
                    result["physicalCopyDiagnostic"]=[line for line in stderr.splitlines() if re.fullmatch(r'PHYSICAL_COPY_FAILED section=volume-[a-z-]+ status=(?:\d+|null) classification=\[[a-z ",]*\]',line)][:7]
                    result["physicalExceptionType"]=re.findall(r"\b(?:TypeError|SyntaxError|ReferenceError|RangeError|Error): (?:[A-Z][A-Z0-9_]+)",stderr)[:3]
                    raise RuntimeError("PHYSICAL_PHASE_"+phase+"_EXIT_"+str(q.returncode))
                return json.loads(q.stdout.decode().strip().splitlines()[-1]) if expected==0 else None
            stage="physical-archive-receipt-loss"
            archive_phase("capture-interrupt",73)
            stage="physical-archive-resume"
            result["physicalCapture"]=archive_phase("capture",0)
            measure()
            def wait_stack():
                wait("physical-core-db",lambda:ready_db("core-db"),100)
                wait("physical-hep-db",lambda:ready_db("hep-db"),100)
                wait("physical-core",lambda:probe("core","http://127.0.0.1:48080/actuator/health"))
                wait("physical-hep",lambda:probe("hep","http://127.0.0.1:8088/health"))
                wait("physical-motion",lambda:probe("motion","http://127.0.0.1:8806/api/health"))
                wait("physical-owner",lambda:probe("owner","https://127.0.0.1:9444/health",True),40)
            def replay():
                d=json.loads(docker("exec",ids["owner"],"node","/qa/driver.mjs","replay",timeout=45).stdout.decode())
                require(d["qualified"] and d["requestId"]==driver["requestId"] and d["tenantId"]==driver["tenantId"],"PHYSICAL_REPLAY_MISMATCH")
                for (s,path),slot in slots.items():
                    if slot in {"core-files","core-logs","hep-media","motion-data"}:
                        require(docker("exec",ids[s],"cat",path+"/.rehab-qa-recovery-marker").stdout.decode()==marker,"PHYSICAL_MARKER_MISMATCH")
                return d
            def pin_env(folder):
                st=ids["staff"]
                ip=docker("inspect","--format","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",st).stdout.decode().strip()
                nsid=docker("exec",st,"readlink","/proc/self/ns/net").stdout.decode().strip()
                require(re.fullmatch(r"\d+\.\d+\.\d+\.\d+",ip) and re.fullmatch(r"net:\[\d+\]",nsid),"PHYSICAL_NAMESPACE_PIN")
                env=folder/"fixture-owner-launch.env"
                put(env,(folder/"runtime-material/owner.env").read_bytes()+("REHAB_R41_DETACHED_INTERNAL_IPV4="+ip+"\nREHAB_R41_DETACHED_NETNS="+nsid+"\n").encode())
                return env
            stage="physical-source-resume"
            for s in ("core-db","hep-db","redis","staff"):
                docker("start",ids[s])
            for s in ("core","hep","motion"):docker("start",ids[s])
            # Namespace may be regenerated; replace only the stopped QA Owner.
            old=ids["owner"]
            require(docker("inspect","--format",'{{index .Config.Labels "rehab.qa.transport"}}',old).stdout.decode().strip()==runid,"PHYSICAL_OWNER_LABEL")
            docker("rm",old)
            _,opts,cmd,_=specs["owner"]
            start("owner","container:"+ids["staff"],opts,cmd,pin_env(target))
            wait_stack()
            result["physicalSourceResume"]=replay()
            measure()
            stage="physical-source-restop"
            for s in order:docker("stop","-t","50",ids[s],timeout=65)
            stage="physical-restore"
            result["physicalRestore"]=archive_phase("restore",0)
            restored=root/"physical-restored"
            stage="physical-target-start"
            active_project=physical_project
            ids={}
            net=physical_project+"-internal"
            networks.append(docker("network","create","--internal","--driver","bridge","--label","rehab.qa.transport="+runid,net).stdout.decode().strip())
            require(docker("network","inspect","--format","{{.Internal}}",net).stdout.strip()==b"true","PHYSICAL_TARGET_NETWORK")
            put(restored/"fixture-owner-serve.mjs",OWNER);put(restored/"fixture-driver.mjs",DRIVER)
            for s in ("staff","core-db","hep-db","redis","core","hep","motion","owner"):
                _,opts,cmd,env=specs[s]
                new=[]
                i=0
                while i<len(opts):
                    if opts[i]=="-v" and "/docker-entrypoint-initdb.d" in opts[i+1]:
                        i+=2;continue
                    new.append(opts[i].replace(str(target),str(restored)).replace(TARGET+"-qa-",physical_project+"-"))
                    i+=1
                require(all(str(target) not in x for x in new),"PHYSICAL_TARGET_SOURCE_BIND")
                env=pin_env(restored) if s=="owner" else Path(str(env).replace(str(target),str(restored))) if env else None
                start(s,net if s in {"staff","core-db","hep-db","redis"} else "container:"+ids["staff"],tuple(new),cmd,env)
            wait_stack()
            stage="physical-target-readback"
            result["physicalTargetReadback"]=replay()
            # Independent original application remains stopped throughout.
            for s,ident in source_ids.items():
                if s!="owner":require(docker("inspect","--format","{{.State.Running}}",ident).stdout.strip()==b"false","PHYSICAL_SOURCE_RUNNING")
            result.update(qualified=True,fullPhysicalVolumeRestoreVerified=True,physicalFixtureOnly=True,
                          physicalArchiveReceiptLossExit=73,physicalTargetIds=dict(ids),physicalMarkerFiles=4)
            measure()
    except Exception as e:
        result.update(qualified=False,error=str(e) if isinstance(e,(ValueError,RuntimeError)) else type(e).__name__,failedStage=stage)
        if "owner" in ids:
            q=docker("logs",ids["owner"],check=False)
            raw=(q.stdout+q.stderr).decode(errors="replace")
            result["ownerDiagnostic"]=[x for x in ("RESTORED_OWNER_IDENTITY_MISMATCH","DETACHED_OWNER_NAMESPACE_PIN",
                "DETACHED_OWNER_EXTERNAL_ROUTE","DETACHED_OWNER_EXTERNAL_IPV6_ROUTE","ERR_MODULE_NOT_FOUND",
                "ERR_SQLITE_ERROR","EACCES","ENOENT","INVALID_VAULT_RECOVERY_CONTEXT") if x in raw]
    finally:
        # Include stopped carriers left by a failed fixture restore.
        carriers=docker("ps","-aq","--no-trunc","--filter","label=rehab.qa.transport="+runid,"--filter","name="+physical_project+"-carrier-").stdout.decode().splitlines()
        for ident in reversed(all_ids+carriers):
            label=docker("inspect","--format",'{{index .Config.Labels "rehab.qa.transport"}}',ident,check=False)
            if label.returncode==0 and label.stdout.decode().strip()==runid:
                require(docker("rm","-f",ident,check=False,timeout=60).returncode==0,"MATERIAL_CLEANUP_CONTAINER")
        for network in reversed(networks):
            label=docker("network","inspect","--format",'{{index .Labels "rehab.qa.transport"}}',network,check=False)
            if label.returncode==0 and label.stdout.decode().strip()==runid:
                require(docker("network","rm",network,check=False).returncode==0,"MATERIAL_CLEANUP_NETWORK")
        for slot in slots.values():
            for vol in (TARGET+"-qa-"+slot,physical_project+"-"+slot):
                label=docker("volume","inspect","--format",'{{index .Labels "rehab.qa.transport"}}',vol,check=False)
                if label.returncode==0 and label.stdout.decode().strip()==runid:
                    require(docker("volume","rm",vol,check=False).returncode==0,"MATERIAL_CLEANUP_VOLUME")
        require(source_inventory()==before,"MATERIAL_DAILY_SOURCE_CHANGED")
        no_target()
        result["sourceUnchanged"]=True;result["targetResourcesAbsent"]=True
    print(json.dumps(result),flush=True)
    # JSON includes stage and safe diagnostic; caller checks qualified before
    # signing APPLICATION_READBACK. No arbitrary failure log content emitted.
    return 0


if __name__=="__main__":
    sys.exit(main())
