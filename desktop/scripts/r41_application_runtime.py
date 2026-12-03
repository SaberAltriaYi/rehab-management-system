"""Native stopped application creation and lifecycle for R4.1 review.

No Core database creation/import, migration, credential or signing
generation, trust mutation, published ports, or identity enrollment.
The formal installation authority must supply actual verified inputs
and approve the creation/start/restart of the exact application resources.
"""
from __future__ import annotations
import json
import os
import re
import stat
import subprocess
from pathlib import Path
import time
from r41_stage_kit import check, HEX, sha256
from r41_fresh_install_inputs import NEW
from r41_fresh_continuation import digest

ORDER = ("staff", "core", "hep", "motion")
PORTS = {"core":48080,"hep":8088,"motion":8806}
HEALTH = {"core":"/actuator/health","hep":"/health","motion":"/api/health"}
LABEL = "com.saber.rehab.fresh-install"

# Fixed new-deployment paths. The legitimate material/configuration
# provider supplies their contents; this module never issues a license,
# creates a key or signs a policy. No input controls a Docker command.
COMMON_BINDS = (
    ("policy", "/run/r8-policy", True),
    ("v2-policy", "/run/r41-v2-policy", True),
    ("v2-policy-authority", "/run/r41-v2-policy-authority", True),
    ("v2-policy-peers", "/run/r41-v2-policy-peers", True),
    ("v2-public.pem", "/run/r41-v2-public.pem", True),
)
MATERIAL_MEMBERS = {
    "tls": {"ca.crt","server.crt","server.key"},
    "policy": {"policy.json","policy.sig","public.pem"},
    "core-key": {"jwt.pem"},
    "trust": {"trust.p12"},
}
SERVICE_ENV = {
    "core": {
        "SPRING_PROFILES_ACTIVE","YUDAO_DEPLOYMENT_MODE","DB_HOST","DB_NAME",
        "DB_USERNAME","DB_PASSWORD","REDIS_HOST","REDIS_PASSWORD","DB_POOL_MAX_ACTIVE",
        "YUDAO_PROVISIONING_ENABLED","YUDAO_UNIFIED_REGISTRATION_A_ENABLED",
        "YUDAO_PROVISIONING_TOKEN","REHAB_HEP_BRIDGE_ENABLED","REHAB_HEP_BRIDGE_TOKEN",
        "REHAB_HEP_INTERNAL_BASE_URL","REHAB_HEP_JWT_ISSUER","REHAB_HEP_JWT_PRIVATE_KEY_FILE",
        "HEP_ONBOARDING_TOKEN","REHAB_CORE_BRIDGE_TOKEN","REHAB_ASSESSMENT_SERVICE_URL",
        "REHAB_ASSESSMENT_PUBLIC_URL","YUDAO_REHAB_PATIENT_AUTH_INVITATION_SECRET",
        "SERVER_SERVLET_SESSION_PERSISTENT"},
    "hep": {
        "HEP_DB_URL","HEP_DB_USER","HEP_DB_PASSWORD","HEP_JWT_ISSUER",
        "HEP_JWT_JWKS_URI","HEP_CORE_BASE_URL","HEP_CORE_INTEGRATION_TOKEN",
        "HEP_ONBOARDING_TOKEN","HEP_MEDIA_ROOT","HEP_MEDIA_TICKET_KEY","JAVA_TOOL_OPTIONS"},
    "motion": {"REHAB_CORE_BRIDGE_TOKEN"},
}


def application_binds(root, service):
    check(service in ORDER,"APP_CREATE_UNKNOWN_SERVICE")
    if service=="staff":
        specs=(("tls","/etc/nginx/tls",True),
               ("nginx.conf","/etc/nginx/conf.d/default.conf",True))
    else:
        # The native V2 readers resolve authority and peers as siblings
        # of the policy directory. Every peer sees the same checkpoint
        # through a read-only view; only its own directory is writable.
        specs=COMMON_BINDS+((f"v2-policy-peers/{service}","/run/r41-v2-state",False),)
        if service=="core":
            specs+=(("core-key","/run/r8-key",True),)
        elif service=="hep":
            specs+=(("trust","/run/r8-tls",True),)
    return [{"source":str(root/n),"destination":dst,"readOnly":ro}
            for n,dst,ro in specs]


def private_material(path, root, *, directory=False):
    check(path.exists() and not path.is_symlink(),"APP_CREATE_MATERIAL_REQUIRED")
    s=path.lstat()
    check(path.resolve()==path and path.is_relative_to(root)
          and s.st_uid==os.getuid() and not s.st_mode & 0o022
          and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode)),
          "APP_CREATE_MATERIAL_SCOPE")
    if not directory:
        check(s.st_nlink==1 and 0<s.st_size<=16*1024*1024,
              "APP_CREATE_MATERIAL_FILE")


def configuration_files(i, *, allow_started_state=False):
    """Inventory only exact new-deployment configuration material.

    This is byte integrity, not signature, trust or startup authorization.
    The formal authority must validate the actual contents independently.
    Mutable per-service V2 state is deliberately excluded from the pins
    and must be empty before creation/initial startup.
    """
    root=i.root/"application-config"
    private_material(root,i.root,directory=True)
    check(not root.stat().st_mode & 0o077,"APP_CREATE_PRIVATE_CONFIG_ROOT")
    paths=set()
    for service in ORDER:
        for bind in application_binds(root,service):
            p=Path(bind["source"])
            if not bind["readOnly"]:
                private_material(p,root,directory=True)
                check(allow_started_state or not any(p.iterdir()),"APP_CREATE_STATE_NOT_EMPTY")
                continue
            rel=p.relative_to(root).as_posix()
            if rel=="v2-policy-peers":
                private_material(p,root,directory=True)
                check({c.name for c in p.iterdir()}=={"owner","core","hep","motion"},
                      "APP_CREATE_PEER_DIRECTORY_SET")
                for c in p.iterdir():
                    private_material(c,root,directory=True)
                    check(allow_started_state or not any(c.iterdir()),"APP_CREATE_STATE_NOT_EMPTY")
            elif rel=="v2-policy":
                private_material(p,root,directory=True)
                # The genuine coordinator creates commands.v2 and
                # publishes the first head only through verified genesis.
                check({c.name for c in p.iterdir()}<= {"commands.v2"},
                      "APP_CREATE_V2_PREGENESIS_POLICY")
                if (p/"commands.v2").exists():
                    private_material(p/"commands.v2",root,directory=True)
                    check(not any((p/"commands.v2").iterdir()),"APP_CREATE_V2_PREGENESIS_POLICY")
            elif rel=="v2-policy-authority":
                private_material(p,root,directory=True)
                check(not any(p.iterdir()),"APP_CREATE_V2_PREGENESIS_AUTHORITY")
            elif rel in MATERIAL_MEMBERS:
                private_material(p,root,directory=True)
                files=list(p.iterdir())
                expected=MATERIAL_MEMBERS.get(rel,set())
                check({f.name for f in files}==expected,"APP_CREATE_MATERIAL_MEMBERS")
                for child in files:
                    private_material(child,root)
                paths.update(files)
            else:
                private_material(p,root)
                paths.add(p)
        if service!="staff":
            p=root/(service+".env")
            private_material(p,root)
            check(not p.stat().st_mode & 0o077,"APP_CREATE_ENV_PRIVATE")
            paths.add(p)
    return {p.relative_to(root).as_posix():sha256(p) for p in sorted(paths)}


def validate_application_environment(i, service, deployment):
    """Check fixed routing/gate values without emitting credentials."""
    p=i.root/"application-config"/(service+".env")
    values={}
    for line in p.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        key,sep,value=line.partition("=")
        check(sep and re.fullmatch(r"[A-Z][A-Z0-9_]*",key) and key not in values
              and value and "\x00" not in value,"APP_CREATE_ENV_FORMAT")
        values[key]=value
    required={
        "REHAB_V6_GATE_ENABLED":"true",
        "REHAB_V6_GATE_DIRECTORY":"/run/r8-policy",
        "REHAB_V6_GATE_PUBLIC_KEY_FILE":"/run/r8-policy/public.pem",
        "REHAB_MAINTENANCE_V2_ENABLED":"true",
        "REHAB_MAINTENANCE_V2_DIRECTORY":"/run/r41-v2-policy",
        "REHAB_MAINTENANCE_V2_PUBLIC_KEY_FILE":"/run/r41-v2-public.pem",
        "REHAB_MAINTENANCE_V2_STATE_FILE":"/run/r41-v2-state/checkpoint.json",
        "REHAB_MAINTENANCE_V2_DEPLOYMENT":deployment,
        "OPENAI_ENABLE_AI_ANALYSIS":"false",
    }
    check(set(values)<=set(required)|SERVICE_ENV[service],"APP_CREATE_UNKNOWN_ENV_FIELD")
    if service=="core":
        required.update(SPRING_PROFILES_ACTIVE="internal",YUDAO_DEPLOYMENT_MODE="saas",
                        DB_HOST="core-db",DB_NAME="rehab_core",REDIS_HOST="redis",
                        YUDAO_PROVISIONING_ENABLED="true",YUDAO_UNIFIED_REGISTRATION_A_ENABLED="true",
                        REHAB_HEP_BRIDGE_ENABLED="true",
                        REHAB_HEP_INTERNAL_BASE_URL="http://127.0.0.1:8088",
                        REHAB_ASSESSMENT_SERVICE_URL="http://127.0.0.1:8806",
                        SERVER_SERVLET_SESSION_PERSISTENT="false",
                        REHAB_HEP_JWT_PRIVATE_KEY_FILE="/run/r8-key/jwt.pem")
    elif service=="hep":
        check(values.get("HEP_DB_URL","").startswith("jdbc:mysql://hep-db:3306/rehab_hep?"),
              "APP_CREATE_HEP_DATABASE_SCOPE")
        required.update(HEP_MEDIA_ROOT="/app/media")
    check(all(values.get(k)==v for k,v in required.items()),"APP_CREATE_GATE_OR_TARGET_DRIFT")
    check((SERVICE_ENV[service]-{"DB_POOL_MAX_ACTIVE"})<=set(values),
          "APP_CREATE_REQUIRED_ENV_MISSING")
    # Configuration is independently checked by the formal authority.
    # Do not accept environment-based executable/runtime injection here.
    check(not (set(values)&{"PATH","LD_PRELOAD","LD_LIBRARY_PATH","BASH_ENV","ENV",
                           "JAVA_OPTS","JDK_JAVA_OPTIONS","PYTHONPATH","PYTHONHOME"}),
          "APP_CREATE_UNEXPECTED_EXECUTION_ENV")
    if "JAVA_TOOL_OPTIONS" in values:
        check(service=="hep" and re.fullmatch(
            r"-Djavax\.net\.ssl\.trustStore=/run/r8-tls/trust\.p12 -Djavax\.net\.ssl\.trustStoreType=PKCS12 -Djavax\.net\.ssl\.trustStorePassword=[A-Za-z0-9_-]+",
            values["JAVA_TOOL_OPTIONS"]),"APP_CREATE_JAVA_OPTIONS_SCOPE")
    return values


def validate_environment_set(i, deployment):
    values={s:validate_application_environment(i,s,deployment) for s in ORDER[1:]}
    core,hep,motion=(values[s] for s in ORDER[1:])
    issuer=core["REHAB_HEP_JWT_ISSUER"]
    check(re.fullmatch(r"https://127\.0\.0\.1(?::[0-9]{1,5})?",issuer)
          and hep["HEP_JWT_ISSUER"]==issuer and hep["HEP_CORE_BASE_URL"]==issuer
          and hep["HEP_JWT_JWKS_URI"]==issuer+"/admin-api/rehab/hep-auth/jwks"
          and re.fullmatch(r"https://127\.0\.0\.1(?::[0-9]{1,5})?",
                           core["REHAB_ASSESSMENT_PUBLIC_URL"]),
          "APP_CREATE_INTERNAL_ORIGIN_MISMATCH")
    check(core["REHAB_HEP_BRIDGE_TOKEN"]==hep["HEP_CORE_INTEGRATION_TOKEN"]
          and core["HEP_ONBOARDING_TOKEN"]==hep["HEP_ONBOARDING_TOKEN"]
          and core["REHAB_CORE_BRIDGE_TOKEN"]==motion["REHAB_CORE_BRIDGE_TOKEN"],
          "APP_CREATE_BRIDGE_CONFIGURATION_MISMATCH")


def validate_signed_material(i):
    """Verify supplied bytes with native crypto; never issue a policy/key.

    The existing provider's independent provenance and authorization are
    still required. Matching a supplied public key is not proof of trust.
    This check only admits cryptographic consistency and a restrictive
    pre-genesis V1 mode; V2 remains subject to its original coordinator.
    """
    root=i.root/"application-config"
    node=Path("/usr/local/bin/node").resolve()
    check(node.is_file() and node.name=="node","APP_CREATE_NATIVE_NODE_REQUIRED")
    # Same exact-byte Ed25519 format and bounds as v6-maintenance.mjs.
    # No provider-controlled code, arguments other than fixed file paths,
    # network requests, key generation or certificate trust changes.
    code=r"""
const {readFileSync:read}=require('node:fs');
const {createPublicKey,createPrivateKey,verify,X509Certificate}=require('node:crypto');
const {join}=require('node:path');
const root=process.argv[1];
function requireCheck(v){if(!v)throw Error('invalid')}
function key(path){
  const pem=read(join(root,path),'utf8');
  requireCheck(/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(pem));
  const k=createPublicKey(pem);
  requireCheck(k.asymmetricKeyType==='ed25519');
  return k;
}
try {
  const v1=key('policy/public.pem');
  key('v2-public.pem');
  const body=read(join(root,'policy/policy.json'));
  const text=read(join(root,'policy/policy.sig'),'ascii').trim();
  requireCheck(body.length>=100&&body.length<=16384&&/^[A-Za-z0-9+/]{86}==$/.test(text));
  const signature=Buffer.from(text,'base64');
  requireCheck(signature.length===64&&signature.toString('base64')===text&&verify(null,body,v1,signature));
  const policy=JSON.parse(body.toString('utf8')),now=Math.floor(Date.now()/1000);
  requireCheck(policy.schema==='rehab.v6.maintenance/1'&&policy.mode==='FROZEN'&&
    /^[A-Za-z0-9_-]{8,80}$/.test(policy.window??'')&&Number.isSafeInteger(policy.revision)&&
    policy.revision>0&&Number.isSafeInteger(policy.expires_epoch)&&
    policy.expires_epoch>now&&policy.expires_epoch<=now+7200);
  const ca=new X509Certificate(read(join(root,'tls/ca.crt')));
  const leaf=new X509Certificate(read(join(root,'tls/server.crt')));
  const valid=c=>Date.parse(c.validFrom)<=Date.now()&&Date.parse(c.validTo)>Date.now();
  requireCheck(ca.ca&&!leaf.ca&&valid(ca)&&valid(leaf)&&ca.verify(ca.publicKey)&&
    leaf.checkIssued(ca)&&leaf.verify(ca.publicKey)&&leaf.checkIP('127.0.0.1')&&
    leaf.checkHost('localhost')&&leaf.checkPrivateKey(createPrivateKey(read(join(root,'tls/server.key')))));
}catch{process.exit(1)}
"""
    env={k:os.environ[k] for k in ("HOME","PATH","TMPDIR","LANG","LC_ALL") if k in os.environ}
    p=subprocess.run([str(node),"-e",code,str(root)],env=env,capture_output=True,timeout=15)
    check(p.returncode==0,"APP_CREATE_SIGNED_MATERIAL_INVALID")


def native_create_args(i, service, declaration):
    """Compile exact stopped container creation, without arbitrary flags."""
    check(service in ORDER and declaration["service"]==service,
          "APP_CREATE_UNKNOWN_SERVICE")
    name=i.project+"-"+service+"-1"
    root=i.root/"application-config"
    check(not any(c in str(root) for c in (",","\n","\r")),"APP_CREATE_MOUNT_PATH_FORMAT")
    check(declaration["binds"]==application_binds(root,service),
          "APP_CREATE_FIXED_BINDS_REQUIRED")
    namespace=i.network
    if service!="staff":
        staff=i.project+"-staff-1"
        receipt=i.state["receipts"].get(staff,{})
        ident=receipt.get("id","")
        check(HEX.fullmatch(ident) and i.inspect("container",staff,"{{.Id}}")==ident,
              "APP_CREATE_STAFF_RECEIPT_REQUIRED")
        namespace="container:"+ident
    args=["create","--name",name,"--pull","never","--platform",i.plan["platforms"][service],
          "--network",namespace,"--restart","no",*i.labels(),
          "--label","com.docker.compose.project="+i.project,
          "--label","com.docker.compose.service="+service]
    if service=="staff":
        # The exact C11 embedded nginx configuration references 'server'.
        args+=["--network-alias","server","--network-alias","staff","--memory","128m"]
    else:
        args+=["--memory",{"core":"1800m","hep":"800m","motion":"512m"}[service],
               "--env-file",str(root/(service+".env"))]
    for slot in i.plan["volumeSlots"]:
        if slot["service"]==service:
            args+=["--mount","type=volume,src="+slot["name"]+",dst="+slot["destination"]+",volume-nocopy"]
    for b in declaration["binds"]:
        args+=["--mount","type=bind,src="+b["source"]+",dst="+b["destination"]+
               (",readonly" if b["readOnly"] else "")]
    return args+[i.plan["images"][service]]


def verify_created_environment(i, service, ident, deployment):
    expected={} if service=="staff" else validate_application_environment(i,service,deployment)
    # Only the exact new operation's already-verified container is
    # inspected. Compare in memory; never output environment values.
    env=json.loads(i.inspect("container",ident,"{{json .Config.Env}}")) or []
    actual={}
    for item in env:
        k,sep,v=item.partition("=")
        check(sep and k not in actual,"APP_CREATE_ENV_DUPLICATE")
        actual[k]=v
    image_env=json.loads(i.docker("image","inspect","--platform",i.plan["platforms"][service],
                         "--format","{{json .Config.Env}}",i.plan["images"][service])) or []
    baseline={}
    for item in image_env:
        k,sep,v=item.partition("=")
        check(sep and k not in baseline,"APP_CREATE_IMAGE_ENV_FORMAT")
        baseline[k]=v
    baseline.update(expected)
    check(actual==baseline,"APP_CREATE_CONTAINER_ENV_DRIFT")


def native_images(i):
    """Inspect actual image metadata only; no container or secret access."""
    rows={}
    for service in ORDER:
        image=i.plan["images"][service]
        platform=i.plan["platforms"][service]
        raw=i.docker("image","inspect","--platform",platform,"--format",
            '{{json .Id}} {{json .Os}} {{json .Architecture}} {{json .Config.Entrypoint}} {{json (index .Config "Cmd")}}',
            image)
        # Adjacent JSON fields, rather than splitting shell command text.
        parts=[]
        decoder=json.JSONDecoder()
        while raw.strip():
            obj,end=decoder.raw_decode(raw.lstrip())
            parts.append(obj)
            raw=raw.lstrip()[end:]
        check(len(parts)==5,"APP_IMAGE_OBSERVATION")
        ident,osname,arch,entry,cmd=parts
        check(ident==image and osname+"/"+arch==platform,"APP_IMAGE_IDENTITY")
        if service=="staff":
            check(entry==["/docker-entrypoint.sh"] and cmd==["nginx","-g","daemon off;"],
                  "APP_STAFF_NATIVE_ENTRY")
        else:
            check(isinstance(entry,list) and len(entry)==3 and entry[:2]==["sh","-c"]
                  and all(s in entry[2] for s in (
                      "REHAB_V6_GATE_ENABLED","/policy.json","/policy.sig",
                      "REHAB_V6_GATE_PUBLIC_KEY_FILE","exit 78;")),
                  "APP_NATIVE_SIGNED_GATE_REQUIRED")
        rows[service]={"imageId":ident,"platform":platform,"entrypoint":entry,"cmd":cmd,
                       "requiresLegacySignedFiles":service!="staff"}
    return rows


def review_scope(i):
    p=i.plan
    project=NEW["review"]
    check(p["mode"]=="review" and i.project==p["project"]==project
          and i.root==Path.home()/"my-project/rehab-runtime"/project
          and p["publishedPorts"]==[] and p["network"]["internal"]
          and i.state["plan"]==p and i.state["phase"]=="WAITING_CORE_BOOTSTRAP",
          "APP_REVIEW_SCOPE")
    steps=i.state.get("continuation",{}).get("steps",{})
    check(all(steps.get(s,{}).get("status")=="DONE" for s in ("core_import","core_readback")),
          "APP_VERIFIED_DATABASE_OUTCOMES_REQUIRED")
    check(i.state.get("hepDatabaseReceipt",{}).get("database")=="rehab_hep"
          and i.state.get("redisHealth")=="AUTHENTICATED_PONG","APP_DEPENDENCIES_REQUIRED")


def inspect_prepared(i, images):
    """Validate the four pre-created containers, including native commands."""
    review_scope(i)
    p=i.plan
    project=i.project
    receipts=i.state["receipts"]
    net=p["network"]["name"]
    check(i.inspect("network",net,"{{.Internal}}")=="true"
          and i.inspect("network",net,"{{.Id}}")==receipts[net]["id"],
          "APP_NETWORK_DRIFT")
    rows={}
    for service in ("core-db","hep-db","redis",*ORDER):
        name=project+"-"+service+"-1"
        r=receipts.get(name,{})
        ident=r.get("id","")
        check(HEX.fullmatch(ident) and r.get("kind")=="container" and r.get("name")==name,
              "APP_CONTAINER_RECEIPT_REQUIRED")
        def field(fmt):
            return i.inspect("container",ident,fmt)
        check(field("{{.Id}}")==ident and field("{{.Name}}")=="/"+name
              and field("{{.Image}}")==p["images"][service],
              "APP_CONTAINER_IDENTITY")
        labels=json.loads(field("{{json .Config.Labels}}")) or {}
        check(labels.get(LABEL)==i.state["operationId"]
              and labels.get(LABEL+".manifest")==p["manifestSha256"],
              "APP_CONTAINER_OWNER")
        check(field("{{json .HostConfig.PortBindings}}") in ("{}","null")
              and field("{{.HostConfig.PublishAllPorts}}")=="false"
              and field("{{.HostConfig.Privileged}}")=="false",
              "APP_REVIEW_NO_EXTERNAL_ACCESS")
        state=field("{{.State.Status}}")
        if service not in ORDER:
            check(state=="running" and field("{{.HostConfig.NetworkMode}}")==net,
                  "APP_DATABASE_OR_REDIS_NOT_RUNNING")
            continue
        expected=images[service]
        check(json.loads(field("{{json .Config.Entrypoint}}"))==expected["entrypoint"]
              and json.loads(field("{{json .Config.Cmd}}")) in (expected["cmd"], [] if expected["cmd"] is None else expected["cmd"]),
              "APP_NATIVE_ENTRYPOINT_CHANGED")
        check(field("{{.HostConfig.NetworkMode}}")==(
              net if service=="staff" else "container:"+rows["staff"]["id"]),
              "APP_STAFF_NAMESPACE_DRIFT")
        check(field("{{.HostConfig.RestartPolicy.Name}}")=="no",
              "APP_UNEXPECTED_RESTART_POLICY")
        for f in ("PidMode","IpcMode","UTSMode"):
            check(field("{{.HostConfig."+f+"}}")!="host","APP_HOST_NAMESPACE")
        for f in ("CapAdd","Devices","DeviceRequests"):
            check(field("{{json .HostConfig."+f+"}}") in ("[]","null"),
                  "APP_ADDED_PRIVILEGE")
        mounts=json.loads(field("{{json .Mounts}}"))
        expected_slots={v["destination"]:v["name"] for v in p["volumeSlots"] if v["service"]==service}
        actual_slots={}
        for mount in mounts:
            if mount["Type"]=="volume":
                check(mount["Destination"] not in actual_slots and mount["RW"],
                      "APP_VOLUME_MOUNT_SCOPE")
                actual_slots[mount["Destination"]]=mount["Name"]
            else:
                check(mount["Type"]=="bind","APP_UNEXPECTED_MOUNT_TYPE")
                src=Path(mount["Source"].removeprefix("/host_mnt"))
                check(src.resolve()==src and src.is_relative_to(i.root)
                      and src!=i.root,"APP_FOREIGN_BIND")
        check(actual_slots==expected_slots,"APP_VOLUME_SLOT_DRIFT")
        for volume in expected_slots.values():
            check(i.inspect("volume",volume,"{{.CreatedAt}}")==receipts[volume]["createdAt"]
                  and set(i.docker("ps","-aq","--no-trunc","--filter","volume="+volume).splitlines())=={ident},
                  "APP_VOLUME_RECEIPT_DRIFT")
        if service!="staff":
            # Filter at the daemon: do not return or log the entire Env.
            flags={"REHAB_V6_GATE_ENABLED":"true","REHAB_MAINTENANCE_V2_ENABLED":"true"}
            if service in ("core","motion"):
                flags["OPENAI_ENABLE_AI_ANALYSIS"]="false"
            for key,value in flags.items():
                # A duplicate or contradictory setting must also fail.
                fmt='{{range .Config.Env}}{{if eq (index (split . "=") 0) "'+key+'"}}{{json .}}{{end}}{{end}}'
                check(field(fmt)==json.dumps(key+"="+value),"APP_NATIVE_GATE_OR_AI_SETTING_DRIFT")
        rows[service]={"id":ident,"imageId":expected["imageId"],"state":state}
    return rows


def probe(i, rows, service, deployment, now_ms=None):
    """Existing loopback health/status readback, not authentication or genesis."""
    check(rows[service]["state"]=="running","APP_SERVICE_NOT_RUNNING")
    staff=rows["staff"]["id"]
    if service=="staff":
        i.docker("exec",staff,"nginx","-t")
        i.docker("exec",staff,"curl","-fsS","--noproxy","*","--max-time","4",
                 "--cacert","/etc/nginx/tls/ca.crt","-o","/dev/null","https://127.0.0.1/login")
        return {"service":service,"ready":True}
    base="http://127.0.0.1:"+str(PORTS[service])
    i.docker("exec",staff,"curl","-fsS","--noproxy","*","--max-time","4",
             "-o","/dev/null",base+HEALTH[service])
    raw=i.docker("exec",staff,"curl","-fsS","--noproxy","*","--max-time","4",
                 base+"/internal/v6/maintenance/local-status")
    check(len(raw.encode())<=8192,"APP_STATUS_SIZE")
    s=json.loads(raw)
    now_ms=int(time.time()*1000) if now_ms is None else now_ms
    check(s.get("scope")=="LOCAL_EVIDENCE_ONLY" and s.get("schema")=="rehab.maintenance/2"
          and s.get("deployment")==deployment and s.get("mode")=="FROZEN"
          and s.get("trusted") is False and s.get("revision")==0
          and s.get("digest") is None
          and type(s.get("observed_at_ms")) is int and abs(now_ms-s["observed_at_ms"])<=5000
          and s.get("active_mutations")==0 and s.get("active_jobs")==0
          and (service!="hep" or s.get("active_deliveries")==0),
          "APP_NATIVE_PREGENESIS_STATE_REQUIRED")
    return {"service":service,"ready":True,"mode":"FROZEN","revision":0,
            "trusted":False,"deployment":deployment}


def start_next(i, authority, request):
    """Start only a pre-created exact ID through an approved internal caller.

    The authority must independently revalidate real DB receipts, complete
    provisioned config, scoped license, signed V1 compatibility material,
    and the V2 pre-genesis deployment before each actual start. There is
    no production binding until those prerequisites are available.
    """
    review_scope(i)
    images=native_images(i)
    rows=inspect_prepared(i,images)
    # Must be a real internal implementation, not a receipt-derived flag.
    deployment=authority.require_application_start(request,rows)
    check(isinstance(deployment,str) and len(deployment)>=8 and deployment==i.state.get("deployment"),
          "APP_AUTHORITY_DEPLOYMENT_MISMATCH")
    intent=i.state.setdefault("applicationStartIntents",{})
    check(set(intent)<=set(ORDER),"APP_UNKNOWN_START_INTENT")
    for service in ORDER:
        ident=rows[service]["id"]
        prev=intent.get(service)
        if prev is not None:
            check(prev["id"]==ident,"APP_START_INTENT_CHANGED")
        if rows[service]["state"]=="running":
            check(prev is not None,"APP_RUNNING_WITHOUT_START_INTENT")
            try:
                evidence=probe(i,rows,service,deployment)
            except ValueError as error:
                # A not-yet-ready or failed probe never restarts a running
                # service and never starts its downstream dependency.
                reason=str(error)
                return {"service":service,"status":"WAITING_FOR_NATIVE_READBACK",
                        "reason":reason if reason in ("APP_STATUS_SIZE","APP_NATIVE_PREGENESIS_STATE_REQUIRED",
                                    "INSTALL_DOCKER_EXEC_FAILED") else "APP_READBACK_UNAVAILABLE"}
            prev.update(status="READY",readback=evidence)
            i.save()
            continue
        check(rows[service]["state"] in ("created","exited"),"APP_START_STATE")
        if prev is not None or rows[service]["state"]=="exited":
            authority.require_reconciled_restart(request,service,ident,rows[service]["state"])
        # Persist before native start, do not override entrypoint or
        # execute compose up/build/upgrade, and never re-create a DB.
        intent[service]={"id":ident,"status":"INTENT"}
        i.save()
        # Reconfirm the whole prepared target just before the mutation.
        current=inspect_prepared(i,images)
        check(current==rows,"APP_RUNTIME_CHANGED")
        check(authority.require_application_start(request,current)==deployment,
              "APP_AUTHORITY_DEPLOYMENT_MISMATCH")
        i.docker("start",ident)
        return {"service":service,"status":"AWAITING_READBACK"}
    final=inspect_prepared(i,images)
    check(all(final[s]["id"]==rows[s]["id"] and final[s]["state"]=="running" for s in ORDER),
          "APP_RUNTIME_CHANGED")
    return {"status":"READY_PREGENESIS","runtimeDigest":digest(
            {s:{"id":final[s]["id"],"imageId":final[s]["imageId"]} for s in ORDER}),
            "ownerInitialized":False,"genesisAuthorized":False,"installationVerified":False}
