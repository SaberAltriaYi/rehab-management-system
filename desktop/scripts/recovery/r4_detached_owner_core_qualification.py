"""Nonclinical transport qualification using actual C5 application images
and C5 Owner runtime with the scoped transport source delta.

The only SQL is the previously supported static, sanitized 001-046 fresh
bootstrap. No incremental migration, patient fixture, permissions fixture,
daily database or V2 genesis. No host port, host trust or external network.
All test material is disposable. This is NOT a full restoration or release.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import time
from r4_operator_review import PROJECT, RUNTIME, PROTECTED, source_inventory, digest, require

TARGET = "rehab-r41-restore-review-20261201"
TARGET_ROOT = Path.home() / "my-project/rehab-runtime" / TARGET
TARGET_NETWORK = TARGET+"-internal"
ROOT = Path(__file__).resolve().parents[3]
BASE_SHA = "b031d629d2eb471b06d9c6a818e2733439cb6f03f5243e019bf19b761fb47237"
MANIFEST_SHA = "a9af22bd2d3c64dbb5024595e18484e200d1639d0674cd030bc196967879b6ba"
NODE = "sha256:18e4fe4d4cd5910adeae41484d8d86eab438c5f98d27c917cb5403865b40e73b"
DELTA = ["cli.mjs", "service.mjs", "unified-registration.mjs", "r4-detached-core-transport.mjs"]
DOCKER = Path("/Applications/Docker.app/Contents/Resources/bin/docker").resolve()
SOCK = (Path.home() / ".docker/run/docker.sock").resolve()
ENV = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
name = lambda service: TARGET + "-" + service + "-1"


def run(args, data=None, timeout=60, check=True):
    p = subprocess.run(list(map(str, args)), input=data, capture_output=True,
                       timeout=timeout, env=ENV)
    if check and p.returncode:
        raise RuntimeError("COMMAND_FAILED_" + Path(str(args[0])).name + "_" + str(p.returncode))
    return p


def docker(*args, **kw):
    return run([DOCKER, "--host", "unix://" + str(SOCK), *args], **kw)


def tell(kind, **kw):
    print(json.dumps({"stage": kind, **kw}, ensure_ascii=False), flush=True)


def put(path, data, mode=0o600):
    path.write_bytes(data.encode() if isinstance(data, str) else data)
    path.chmod(mode)


def envfile(path, values):
    put(path, "".join(k + "=" + v + "\n" for k, v in values.items()))


def wait(stage, probe, seconds=150):
    start = time.monotonic()
    while time.monotonic() - start < seconds:
        if probe():
            tell(stage, ready=True, elapsedSeconds=round(time.monotonic()-start, 2))
            return
        time.sleep(1)
    raise RuntimeError("NOT_READY_" + stage)


def no_target():
    require(not TARGET_ROOT.exists() and not TARGET_ROOT.is_symlink(), "TARGET_ROOT_OCCUPIED")
    require(not docker("ps", "-aq", "--filter", "label=com.docker.compose.project="+TARGET).stdout.strip(),
            "TARGET_CONTAINERS_OCCUPIED")
    require(not any(x.startswith(TARGET) for x in docker("volume", "ls", "-q").stdout.decode().splitlines()),
            "TARGET_VOLUMES_OCCUPIED")
    require(not any(x.startswith(TARGET) for x in docker("network", "ls", "--format", "{{.Name}}").stdout.decode().splitlines()),
            "TARGET_NETWORK_OCCUPIED")
    require(not any(x.startswith(TARGET+"-") for x in docker("ps", "-a", "--format", "{{.Names}}").stdout.decode().splitlines()),
            "TARGET_NAME_OCCUPIED")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--kit", required=True, type=Path)
    ap.add_argument("--bootstrap", required=True, type=Path)
    args = ap.parse_args()
    os.umask(0o077)
    require(sha(args.bootstrap) == BASE_SHA, "BASE_BOOTSTRAP_MISMATCH")
    require(sha(args.kit/"release-manifest.json") == MANIFEST_SHA, "C5_MANIFEST_MISMATCH")
    manifest = json.loads((args.kit/"release-manifest.json").read_text())
    require(manifest["candidateId"] == "R4.1-20261201-C5" and manifest["aiEnabled"] is False, "C5_SCOPE")
    inventory = {n: h for h, n in (line.split("  ", 1) for line in
                 (args.kit/"PAYLOAD-SHA256SUMS").read_text().splitlines())}
    require(sha(args.kit/"PAYLOAD-SHA256SUMS") == manifest["artifactInventory"]["sha256"], "C5_INVENTORY_MISMATCH")
    images = json.loads((args.kit/"image-map.json").read_text())
    require(sha(args.kit/"image-map.json")==inventory["image-map.json"], "C5_IMAGES_MISMATCH")
    for s in ("core","staff","core-db","redis","hep","hep-db","motion"):
        require(docker("image","inspect","--format","{{.Id}}",images[s]).stdout.decode().strip()==images[s], "IMAGE_MISSING")
    require(docker("image","inspect","--format","{{.Id}}",NODE).stdout.decode().strip()==NODE, "NODE_IMAGE_MISSING")
    before=source_inventory()
    no_target()
    created=[]
    network_id=None
    runid=secrets.token_hex(12)
    stage="private-material"
    host_min=shutil.disk_usage(PROTECTED).free
    vm_min=None
    tell("preflight", runId=runid, sourceDigest=digest(before), candidate="C5+Owner transport source delta",
         bootstrapSha256=BASE_SHA, noTargetResources=True, productionAdmission=False, hostFreeBytes=host_min)
    with tempfile.TemporaryDirectory(prefix="r41-owner-core-transport-") as tmp:
        tmp=Path(tmp).resolve()
        def measure():
            nonlocal host_min,vm_min
            host_min=min(host_min,shutil.disk_usage(PROTECTED).free)
            if any(s=="staff" for s,_ in created):
                p=docker("exec",name("staff"),"df","-Pk","/",check=False,timeout=5)
                if p.returncode==0:
                    fields=p.stdout.decode().splitlines()[-1].split()
                    if len(fields)>=6 and fields[-3].isdigit():
                        v=int(fields[-3])*1024
                        vm_min=v if vm_min is None else min(vm_min,v)
        def start(service, image, network, env=None, options=(), command=()):
            p=docker("run","-d","--pull","never","--name",name(service),
                     "--network",network,"--restart","no",
                     "--platform",manifest["installKit"]["selectedImagePlatforms"].get(service,"linux/arm64"),
                     "--label","com.docker.compose.project="+TARGET,
                     "--label","com.docker.compose.service="+service,
                     "--label","rehab.qa.transport="+runid,
                     *(("--env-file",str(env)) if env else ()),
                     *options,image,*command)
            ident=p.stdout.decode().strip()
            require(len(ident)==64,"TARGET_CONTAINER_ID")
            created.append((service,ident))
            measure()
            return ident
        def verify_topology(expect_core_running=True):
            ids=dict(created)
            rows={}
            fmt='{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{json .HostConfig.PortBindings}}|{{index .Config.Labels "rehab.qa.transport"}}'
            for s,ident in created:
                row=docker("inspect","--type","container","--format",fmt,ident).stdout.decode().strip().split("|")
                require(len(row)==6 and row[0]==ident and row[-1]==runid,"TARGET_IDENTITY_DRIFT")
                require(row[1]==(NODE if s=="owner" else images[s]),"TARGET_IMAGE_DRIFT")
                require(row[2]==("false" if s=="core" and not expect_core_running else "true"),"TARGET_STATE_DRIFT")
                require(row[3]==(TARGET_NETWORK if s in {"staff","core-db","hep-db","redis"} else "container:"+ids["staff"]),"TARGET_NAMESPACE_DRIFT")
                require(not json.loads(row[4]),"TARGET_HOST_PORT")
                rows[s]={"id":ident,"image":row[1],"running":row[2]=="true","namespace":row[3],"hostPorts":False}
            network=docker("network","inspect","--format","{{.Id}}|{{.Internal}}|{{json .Containers}}",network_id).stdout.decode().strip().split("|")
            require(network[0]==network_id and network[1]=="true" and
                set(json.loads(network[2]))=={ids[s] for s in ("staff","core-db","hep-db","redis") if s in ids},
                "TARGET_INTERNAL_NETWORK_MEMBERSHIP")
            return rows
        def nodecall(script, phase):
            return json.loads(docker("exec",name("owner"),"node","/qa/"+script,phase,
                                     timeout=45).stdout.decode())
        try:
            for d in ("tls","policy","keys","owner-data","runtime"):
                (tmp/d).mkdir(mode=0o700)
            tls=tmp/"tls"; pol=tmp/"policy"; keys=tmp/"keys"
            put(tmp/"ca.cnf","[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca_ext\n[dn]\nCN=R41 transport synthetic CA\n[ca_ext]\nbasicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n")
            put(tmp/"leaf.ext","basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n")
            stage="synthetic-tls"
            run(["/usr/bin/openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","2","-keyout",tmp/"ca.key","-out",tls/"ca.crt","-config",tmp/"ca.cnf"])
            run(["/usr/bin/openssl","req","-new","-newkey","rsa:2048","-nodes","-subj","/CN=127.0.0.1","-keyout",tls/"server.key","-out",tmp/"server.csr"])
            run(["/usr/bin/openssl","x509","-req","-in",tmp/"server.csr","-CA",tls/"ca.crt","-CAkey",tmp/"ca.key","-set_serial","1","-days","1","-extfile",tmp/"leaf.ext","-out",tls/"server.crt"])
            pin=hashlib.sha256(run(["/usr/bin/openssl","x509","-in",tls/"server.crt","-outform","DER"]).stdout).hexdigest()
            stage="synthetic-jwt-policy"
            # Fresh test-only policy using the established synthetic harness
            # convention. Never import, extend or renew the installed R4 policy.
            put(pol/"policy.json",json.dumps({"schema":"rehab.v6.maintenance/1","window":"R41_TRANSPORT_QA_"+runid,
                "revision":1,"mode":"NORMAL","expires_epoch":int(time.time())+3600,"tenant_id":"162","subjects":{},"events":[]},separators=(",",":")))
            run(["node","--input-type=module","-e",'''import {generateKeyPairSync,sign} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const root=process.argv[1], jwt=generateKeyPairSync('rsa',{modulusLength:3072}), p=generateKeyPairSync('ed25519')
writeFileSync(join(root,'keys/jwt.pem'),jwt.privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
writeFileSync(join(root,'policy/public.pem'),p.publicKey.export({format:'pem',type:'spki'}),{mode:0o600})
writeFileSync(join(root,'policy/policy.sig'),sign(null,readFileSync(join(root,'policy/policy.json')),p.privateKey).toString('base64'),{mode:0o600})
''',tmp])
            for d in (pol,keys,tls):
                d.chmod(0o755)
            for f in (keys/"jwt.pem",pol/"public.pem",pol/"policy.json",pol/"policy.sig",tls/"ca.crt",tls/"server.crt"):
                f.chmod(0o644)
            # Verify and copy exact Owner runtime bytes except the four named
            # source files. Runtime imports remain in original layout.
            for f in (args.kit/"owner-runtime").rglob("*"):
                if f.is_file():
                    rel=f.relative_to(args.kit)
                    require(str(rel) in inventory and sha(f)==inventory[str(rel)],"C5_OWNER_BYTE_MISMATCH")
                    dst=tmp/"runtime"/f.relative_to(args.kit/"owner-runtime")
                    dst.parent.mkdir(parents=True,exist_ok=True)
                    shutil.copyfile(f,dst)
            delta={}
            for n in DELTA:
                f=ROOT/"desktop/license-control"/n
                shutil.copyfile(f,tmp/"runtime/owner"/n)
                delta[n]=sha(f)
            tell("owner-runtime", unchangedBaseVerified=True, sourceDelta=delta)
            passwords={k:secrets.token_hex(24) for k in ("root","core","hep-root","hep","redis","provision","bridge","motion","onboard","patient","media")}
            trust_password=secrets.token_hex(20)
            stage="synthetic-hep-trust"
            run(["/usr/bin/keytool","-importcert","-noprompt","-alias","transport-ca","-file",tls/"ca.crt",
                "-keystore",tls/"trust.p12","-storetype","PKCS12","-storepass:file","/dev/stdin"],
                data=(trust_password+"\n").encode())
            (tls/"trust.p12").chmod(0o644)
            stage="internal-network"
            network_id=docker("network","create","--internal","--driver","bridge",
                "--label","rehab.qa.transport="+runid,TARGET_NETWORK).stdout.decode().strip()
            require(len(network_id)==64 and docker("network","inspect","--format","{{.Internal}}",network_id).stdout.strip()==b"true","TARGET_NETWORK_NOT_INTERNAL")
            # Only identifiers/status are recorded by this gateway log. Never
            # request bodies, machine tokens, passwords or response content.
            put(tmp/"nginx.conf",'''worker_processes 1;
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
}''',0o644)
            stage="staff-start"
            staff=start("staff",images["staff"],TARGET_NETWORK,options=("--memory","128m","--entrypoint","nginx",
                "-v",str(tls)+":/etc/nginx/tls:ro","-v",str(tmp/"nginx.conf")+":/qa-nginx.conf:ro"),
                command=("-c","/qa-nginx.conf","-g","daemon off;"))
            ns="container:"+staff
            staff_ip=docker("inspect","--format","{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",staff).stdout.decode().strip()
            ns_pin=docker("exec",staff,"readlink","/proc/self/ns/net").stdout.decode().strip()
            tell("internal-namespace",networkId=network_id,internal=True,staffAddress=staff_ip,namespace=ns_pin)
            stage="fresh-core-db"
            envfile(tmp/"db.env",{"MYSQL_ROOT_PASSWORD":passwords["root"],"MYSQL_DATABASE":"qa_core",
                "MYSQL_USER":"qa_core","MYSQL_PASSWORD":passwords["core"]})
            start("core-db",images["core-db"],TARGET_NETWORK,tmp/"db.env",options=("--memory","950m","--network-alias","core-db",
                "--tmpfs","/var/lib/mysql:rw,size=768m","-v",str(args.bootstrap)+":/docker-entrypoint-initdb.d/001-bootstrap.sql:ro"),
                command=("--character-set-server=utf8mb4","--collation-server=utf8mb4_unicode_ci"))
            wait("fresh-db-ready",lambda:docker("exec",name("core-db"),"mysqladmin","ping","-h","127.0.0.1","--silent",check=False,timeout=5).returncode==0,100)
            # Wait for the entrypoint's final server, not its init process.
            wait("fresh-db-init-complete",lambda:docker("exec",name("core-db"),"sh","-c",
                'test "$(cat /proc/1/comm)" = mysqld',check=False).returncode==0,100)
            stage="fresh-hep-db"
            hep_init=args.kit/"install-sources/hep/db/migrations"
            for n in ("V001__hep_core.sql","V002__hep_notifications.sql","V003__hep_rule_a_tenant_registry.sql"):
                f=hep_init/n
                require(sha(f)==inventory[f.relative_to(args.kit).as_posix()],"HEP_BASE_SCHEMA_MISMATCH")
            require(set(p.name for p in hep_init.iterdir())=={"V001__hep_core.sql","V002__hep_notifications.sql","V003__hep_rule_a_tenant_registry.sql"},
                "HEP_BASE_SCHEMA_EXTRA")
            envfile(tmp/"hep-db.env",{"MYSQL_ROOT_PASSWORD":passwords["hep-root"],"MYSQL_DATABASE":"qa_hep",
                "MYSQL_USER":"qa_hep","MYSQL_PASSWORD":passwords["hep"]})
            start("hep-db",images["hep-db"],TARGET_NETWORK,tmp/"hep-db.env",options=("--memory","950m","--network-alias","hep-db",
                "--tmpfs","/var/lib/mysql:rw,size=768m","-v",str(hep_init)+":/docker-entrypoint-initdb.d:ro"),
                command=("--character-set-server=utf8mb4","--collation-server=utf8mb4_unicode_ci"))
            wait("fresh-hep-db-ready",lambda:docker("exec",name("hep-db"),"mysqladmin","ping","-h","127.0.0.1","--silent",check=False,timeout=5).returncode==0,100)
            wait("fresh-hep-db-init-complete",lambda:docker("exec",name("hep-db"),"sh","-c",
                'test "$(cat /proc/1/comm)" = mysqld',check=False).returncode==0,100)
            stage="redis"
            put(tmp/"redis.conf","bind 0.0.0.0\nprotected-mode yes\nrequirepass "+passwords["redis"]+"\nsave \"\"\nappendonly no\n",0o644)
            start("redis",images["redis"],TARGET_NETWORK,options=("--memory","128m","--network-alias","redis","--tmpfs","/data:rw,size=64m",
                "-v",str(tmp/"redis.conf")+":/qa-redis.conf:ro"),command=("redis-server","/qa-redis.conf"))
            gate={"REHAB_V6_GATE_ENABLED":"true","REHAB_V6_GATE_DIRECTORY":"/qa-policy",
                  "REHAB_V6_GATE_PUBLIC_KEY_FILE":"/qa-policy/public.pem"}
            stage="core-start"
            envfile(tmp/"core.env",{**gate,"SPRING_PROFILES_ACTIVE":"internal","YUDAO_DEPLOYMENT_MODE":"saas",
                "DB_HOST":"core-db","DB_NAME":"qa_core","DB_USERNAME":"qa_core","DB_PASSWORD":passwords["core"],
                "REDIS_HOST":"redis","REDIS_PASSWORD":passwords["redis"],"DB_POOL_MAX_ACTIVE":"5",
                "YUDAO_PROVISIONING_ENABLED":"true","YUDAO_UNIFIED_REGISTRATION_A_ENABLED":"true",
                "YUDAO_PROVISIONING_TOKEN":passwords["provision"],"REHAB_HEP_BRIDGE_ENABLED":"true",
                "REHAB_HEP_BRIDGE_TOKEN":passwords["bridge"],"REHAB_HEP_INTERNAL_BASE_URL":"http://127.0.0.1:8088",
                "REHAB_HEP_JWT_ISSUER":"https://127.0.0.1:18443","REHAB_HEP_JWT_PRIVATE_KEY_FILE":"/qa-keys/jwt.pem",
                "HEP_ONBOARDING_TOKEN":passwords["onboard"],"REHAB_CORE_BRIDGE_TOKEN":passwords["motion"],
                "REHAB_ASSESSMENT_SERVICE_URL":"http://127.0.0.1:8806",
                "REHAB_ASSESSMENT_PUBLIC_URL":"https://127.0.0.1:8445",
                "YUDAO_REHAB_PATIENT_AUTH_INVITATION_SECRET":passwords["patient"],
                "OPENAI_ENABLE_AI_ANALYSIS":"false","SERVER_SERVLET_SESSION_PERSISTENT":"false"})
            core=start("core",images["core"],ns,tmp/"core.env",options=("--memory","1800m",
                "--tmpfs","/app/data/rehab:rw,size=128m,mode=1777","--tmpfs","/app/logs:rw,size=128m,mode=1777",
                "-v",str(pol)+":/qa-policy:ro","-v",str(keys)+":/qa-keys:ro"))
            def probe():
                require(docker("inspect","--format","{{.State.Running}}",core).stdout.strip()==b"true",
                        "TARGET_CORE_EXITED_BEFORE_READY")
                return docker("exec",staff,"curl","-fsS","--noproxy","*","--max-time","3",
                    "http://127.0.0.1:48080/actuator/health",check=False,timeout=5).returncode==0
            wait("core-ready",probe)
            stage="hep-start"
            issuer="https://127.0.0.1:18443"
            envfile(tmp/"hep.env",{**gate,"HEP_DB_URL":"jdbc:mysql://hep-db:3306/qa_hep?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&allowPublicKeyRetrieval=true&useSSL=false",
                "HEP_DB_USER":"qa_hep","HEP_DB_PASSWORD":passwords["hep"],"HEP_JWT_ISSUER":issuer,
                "HEP_JWT_JWKS_URI":issuer+"/admin-api/rehab/hep-auth/jwks","HEP_CORE_BASE_URL":issuer,
                "HEP_CORE_INTEGRATION_TOKEN":passwords["bridge"],"HEP_ONBOARDING_TOKEN":passwords["onboard"],
                "HEP_MEDIA_ROOT":"/app/media","HEP_MEDIA_TICKET_KEY":passwords["media"],
                "JAVA_TOOL_OPTIONS":"-Djavax.net.ssl.trustStore=/qa-tls/trust.p12 -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword="+trust_password})
            hep=start("hep",images["hep"],ns,tmp/"hep.env",options=("--memory","800m","--tmpfs","/app/media:rw,size=128m,mode=1777",
                "-v",str(pol)+":/qa-policy:ro","-v",str(tls)+":/qa-tls:ro"))
            stage="motion-start"
            envfile(tmp/"motion.env",{**gate,"REHAB_CORE_BRIDGE_TOKEN":passwords["motion"]})
            motion=start("motion",images["motion"],ns,tmp/"motion.env",options=("--memory","512m","--tmpfs","/data:rw,size=128m,mode=1777",
                "-v",str(pol)+":/qa-policy:ro"))
            def peer_probe(s,ident,url):
                require(docker("inspect","--format","{{.State.Running}}",ident).stdout.strip()==b"true","TARGET_"+s.upper()+"_EXITED_BEFORE_READY")
                return docker("exec",staff,"curl","-fsS","--noproxy","*","--max-time","3",url,check=False,timeout=5).returncode==0
            wait("hep-ready",lambda:peer_probe("hep",hep,"http://127.0.0.1:8088/health"))
            wait("motion-ready",lambda:peer_probe("motion",motion,"http://127.0.0.1:8806/api/health"))
            stage="owner-start"
            # Private synthetic Owner bootstrap only; no installed identity or
            # real vault is accessed, no test credentials are emitted.
            vault=secrets.token_urlsafe(32)
            envfile(tmp/"owner.env",{**gate,"REHAB_V6_GATE_DIRECTORY":"/qa/policy",
                "REHAB_V6_GATE_PUBLIC_KEY_FILE":"/qa/policy/public.pem","REHAB_OWNER_VAULT_KEY_B64":vault,
                "REHAB_OWNER_DB_PATH":"/qa/owner-data/owner.sqlite","REHAB_OWNER_TLS_CERT":"/qa/tls/server.crt",
                "REHAB_OWNER_TLS_KEY":"/qa/tls/server.key","REHAB_OWNER_PORT":"9444",
                "REHAB_OWNER_BROWSER_ORIGIN":"https://127.0.0.1:9444","REHAB_UNIFIED_REGISTRATION_A_ENABLED":"true",
                "REHAB_MAIN_PROVISIONING_ENABLED":"true","REHAB_MAIN_PROVISIONING_URL":"https://127.0.0.1:18443",
                "REHAB_MAIN_PROVISIONING_TOKEN":passwords["provision"],"REHAB_MAIN_PROVISIONING_PLAN_ID":"2",
                "REHAB_MAIN_PROVISIONING_PACKAGE_ID":"113","REHAB_MAIN_PROVISIONING_TIMEOUT_MS":"10000",
                "REHAB_R41_DETACHED_OWNER":"true","REHAB_R41_DETACHED_CA_FILE":"/qa/tls/ca.crt",
                "REHAB_R41_DETACHED_LEAF_SHA256":pin,"REHAB_R41_DETACHED_INTERNAL_IPV4":staff_ip,
                "REHAB_R41_DETACHED_NETNS":ns_pin})
            # The Owner mount contains ONLY this run's synthetic material.
            put(tmp/"enroll.mjs",'''import {OwnerLicenseStore} from './runtime/owner/store.mjs'
import {OwnerLicensingService} from './runtime/owner/service.mjs'
import {SecretVault} from './runtime/owner/security.mjs'
import {randomBytes} from 'node:crypto'
const store=new OwnerLicenseStore(process.env.REHAB_OWNER_DB_PATH)
try{
 const svc=new OwnerLicensingService(store,new SecretVault(Buffer.from(process.env.REHAB_OWNER_VAULT_KEY_B64,'base64url')))
 await svc.provisionOwner({username:'transportqa',password:randomBytes(24).toString('base64url'),nowMs:Date.now()})
}finally{store.close()}''')
            put(tmp/"driver.mjs",'''import https from 'node:https'
import {readFileSync,writeFileSync} from 'node:fs'
import {randomBytes,createHash} from 'node:crypto'
const phase=process.argv[2], path='/qa/owner-data/driver-state.json'
const prior=phase==='online'?{}:JSON.parse(readFileSync(path))
function id(key,scope){
 const b=createHash('sha256').update('rehab-owner-rule-a\\0'+scope+'\\0'+key).digest().subarray(0,16)
 b[6]=(b[6]&15)|128;b[8]=(b[8]&63)|128
 const s=b.toString('hex');return s.slice(0,8)+'-'+s.slice(8,12)+'-'+s.slice(12,16)+'-'+s.slice(16,20)+'-'+s.slice(20)
}
const key=phase==='online'||phase==='offline'?randomBytes(32).toString('base64url'):prior.key
const input=phase==='recovered'||phase==='duplicate'?prior.input:{
 organization:'Transport QA '+phase,applicationKind:'ORGANIZATION',contactName:'QA Contact',
 contactEmail:'qa@example.invalid',requestKey:key,
 credentials:{username:'transportadmin',password:randomBytes(9).toString('base64url')+'A1'}}
const r=await new Promise((resolve,reject)=>{
 const req=https.request({hostname:'127.0.0.1',port:9444,path:'/public/v1/applications',method:'POST',
 ca:readFileSync('/qa/tls/ca.crt'),rejectUnauthorized:true,agent:false,
 headers:{'content-type':'application/json'},signal:AbortSignal.timeout(15000)},res=>{
 let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(b)}))
 });req.on('error',reject);req.end(JSON.stringify(input))
})
const requestId=id(key,'application'),tenantId=id(key,'tenant')
if(phase==='offline'){
 if(r.status<400||r.body.error!=='CORE_CREDENTIAL_PREBIND_UNAVAILABLE')throw Error('OFFLINE_NOT_DENIED')
}else{
 if(r.status!==201||r.body.applicationId!==requestId||r.body.tenantId!==tenantId||
    (phase==='duplicate'&&r.body.idempotent!==true))throw Error('OWNER_RECEIPT_MISMATCH')
}
writeFileSync(path,JSON.stringify({key,input}),{mode:0o600})
console.log(JSON.stringify({phase,status:r.status,requestId,tenantId,error:r.body.error??null,
  accepted:r.status===201,idempotent:r.body.idempotent===true}))
''')
            put(tmp/"transport-negative.mjs",'''import {detachedCoreTransportFromEnvironment} from './runtime/owner/r4-detached-core-transport.mjs'
import {randomUUID} from 'node:crypto'
const id=randomUUID(), tenantUuid=randomUUID(), origin='https://127.0.0.1:18443'
const route='/admin-api/system/saas/internal/rule-a/credential-hash'
const opts={method:'POST',headers:{'content-type':'application/json',
 'x-rehab-provisioning-token':process.env.REHAB_MAIN_PROVISIONING_TOKEN,'x-rehab-request-id':id},
 body:JSON.stringify({idempotencyKey:id,tenantUuid,ruleVersion:'RULE_A_V1',adminPassword:'SyntheticA123!'}),
 signal:AbortSignal.timeout(5000)}
const transport=detachedCoreTransportFromEnvironment()
const wrong=detachedCoreTransportFromEnvironment({...process.env,REHAB_R41_DETACHED_LEAF_SHA256:'0'.repeat(64)})
const failures=[]
for(const [label,fn,code] of [
 ['leaf-pin',()=>wrong(origin+route,opts),'DETACHED_OWNER_LEAF_MISMATCH'],
 ['other-origin',()=>transport('https://127.0.0.1:9444'+route,opts),'DETACHED_OWNER_REQUEST_SCOPE'],
 ['other-route',()=>transport(origin+'/admin-api/system/auth/login',opts),'DETACHED_OWNER_REQUEST_SCOPE'],
 ['other-request',()=>transport(origin+route,{...opts,headers:{...opts.headers,'x-rehab-request-id':randomUUID()}}),'DETACHED_OWNER_REQUEST_ID']
]){
 let rejected=false
 try{await fn()}catch(e){rejected=e.message===code}
 if(!rejected)throw Error('NEGATIVE_CASE_NOT_DENIED')
 failures.push(label)
}
console.log(JSON.stringify({requestId:id,denials:failures}))
''')
            owner=start("owner",NODE,ns,tmp/"owner.env",options=("--memory","256m",
                "-v",str(tmp/"runtime")+":/qa/runtime:ro",
                "-v",str(tmp/"owner-data")+":/qa/owner-data:rw",
                "-v",str(tls)+":/qa/tls:ro","-v",str(pol)+":/qa/policy:ro",
                "-v",str(tmp/"enroll.mjs")+":/qa/enroll.mjs:ro",
                "-v",str(tmp/"driver.mjs")+":/qa/driver.mjs:ro",
                "-v",str(tmp/"transport-negative.mjs")+":/qa/transport-negative.mjs:ro"),
                command=("sh","-c","node /qa/enroll.mjs && exec node /qa/runtime/owner/cli.mjs serve"))
            def owner_probe():
                require(docker("inspect","--format","{{.State.Running}}",owner).stdout.strip()==b"true",
                        "TARGET_OWNER_EXITED_BEFORE_READY")
                return docker("exec",staff,"curl","-fsS","--noproxy","*","--cacert","/etc/nginx/tls/ca.crt",
                    "--max-time","3","https://127.0.0.1:9444/health",check=False,timeout=5).returncode==0
            wait("owner-ready",owner_probe,30)
            stage="online-request"
            tell("target-topology",containers=verify_topology(),leafSha256=pin,hostPorts=False,externalNetwork=False)
            online=nodecall("driver.mjs","online");tell("owner-online",**online)
            stage="transport-negative"
            negative=nodecall("transport-negative.mjs","negative");tell("transport-negative",**negative)
            stage="core-offline"
            docker("stop","-t","20",core,timeout=35)
            verify_topology(False)
            offline=nodecall("driver.mjs","offline");tell("owner-offline",**offline)
            stage="core-restart"
            docker("start",core)
            wait("core-restarted",probe)
            verify_topology()
            recovered=nodecall("driver.mjs","recovered");tell("owner-recovered",**recovered)
            duplicate=nodecall("driver.mjs","duplicate");tell("owner-duplicate",**duplicate)
            require(recovered["requestId"]==offline["requestId"]==duplicate["requestId"],"RETRY_SCOPE")
            stage="gateway-receipts"
            lines=docker("logs",staff).stdout.decode().splitlines()
            require(not any(l.startswith(negative["requestId"]+" ") for l in lines),"NEGATIVE_REQUEST_REACHED_GATEWAY")
            receipts={r["requestId"]:[l.split() for l in lines if l.startswith(r["requestId"]+" ")]
                      for r in (online,offline)}
            require(receipts[online["requestId"]]==[[online["requestId"],"200","200","127.0.0.1:48080"]],
                    "ONLINE_UPSTREAM_RECEIPT")
            offrows=receipts[offline["requestId"]]
            require(len(offrows)==2 and offrows[0][1:3]==["502","502"] and offrows[1][1:]==["200","200","127.0.0.1:48080"],
                    "OFFLINE_AND_RETRY_UPSTREAM_RECEIPT")
            measure()
            tell("transport-qualified",gatewayReceipts=receipts,coreContainer=core,ownerContainer=owner,
                leafSha256=pin,hostMinFreeBytes=host_min,scope="synthetic-credential-prebind",
                fullR4RestoreVerified=False,fullReleaseVerified=False,productionAdmitted=False)
            return 0
        except Exception as e:
            tell("failure",at=stage,code=str(e) if isinstance(e,(RuntimeError,ValueError)) else type(e).__name__)
            for service,ident in created:
                # Only status and exit metadata; logs can contain SQL or
                # synthetic credentials and must not be emitted.
                p=docker("inspect","--format","{{.State.Status}} {{.State.ExitCode}}",ident,check=False)
                tell("failure-container-state",service=service,state=p.stdout.decode().strip(),exitCode=p.returncode)
                if service=="owner":
                    raw=docker("logs",ident,check=False)
                    logs=(raw.stdout+raw.stderr).decode(errors="replace")
                    known=["DETACHED_OWNER_NAMESPACE_NOT_LOOPBACK_ONLY","DETACHED_OWNER_CA_INVALID",
                        "DETACHED_OWNER_EXTERNAL_ROUTE","DETACHED_OWNER_EXTERNAL_IPV6_ROUTE","DETACHED_OWNER_INTERFACE_PIN","DETACHED_OWNER_NAMESPACE_PIN",
                        "DETACHED_OWNER_CONFIG_SCOPE","DETACHED_OWNER_PIN_REQUIRED","ENOENT","ERR_MODULE_NOT_FOUND",
                        "V6 maintenance requires","Invalid owner vault","Owner MFA is not provisioned",
                        "INVALID_OWNER_USERNAME","INVALID_PASSWORD","EACCES","ERR_SQLITE_ERROR"]
                    tell("owner-failure-diagnostic",matched=[v for v in known if v in logs])
            return 1
        finally:
            for service,ident in reversed(created):
                # Remove only containers explicitly created in this run.
                label=docker("inspect","--format",'{{index .Config.Labels "rehab.qa.transport"}}',ident,check=False)
                if label.returncode==0 and label.stdout.decode().strip()==runid:
                    p=docker("rm","-f",ident,check=False,timeout=45)
                    tell("cleanup",service=service,exitCode=p.returncode)
            if network_id:
                label=docker("network","inspect","--format",'{{index .Labels "rehab.qa.transport"}}',network_id,check=False)
                if label.returncode==0 and label.stdout.decode().strip()==runid:
                    p=docker("network","rm",network_id,check=False)
                    tell("cleanup-network",exitCode=p.returncode)
            require(source_inventory()==before,"DAILY_SOURCE_IDENTITY_CHANGED")
            no_target()
            tell("cleanup-verified",sourceUnchanged=True,targetAbsent=True)


if __name__=="__main__":
    raise SystemExit(main())
