"""Native lifecycle for an already provisioned, authorized R4.1 review.

No creation of containers, migration, credentials, policy, trust, ports,
or identity. The formal installation authority must provision resources
and approve the start/restart of the exact containers. Not a CLI bypass.
"""
from __future__ import annotations
import json
from pathlib import Path
import time
from r41_stage_kit import check, HEX
from r41_fresh_install_inputs import NEW
from r41_fresh_continuation import digest

ORDER = ("staff", "core", "hep", "motion")
PORTS = {"core":48080,"hep":8088,"motion":8806}
HEALTH = {"core":"/actuator/health","hep":"/health","motion":"/api/health"}
LABEL = "com.saber.rehab.fresh-install"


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
