"""Real Docker metadata qualification of Installer.open/check_resources.

Only stopped containers, empty disposable volumes, and an internal
network in a unique TEST-only project. No database process, SQL, app
process, license, signing material or actual installation journal.
"""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid
from unittest.mock import patch
from r41_fresh_install import Installer, LABEL, C11_PIN
from r41_stage_kit import check, sha256
from r41_application_runtime import application_binds, native_create_args, verify_created_environment


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--c11-kit",type=Path,required=True)
    args=p.parse_args()
    manifest=args.c11_kit/"release-manifest.json"
    check(sha256(manifest)==C11_PIN,"TEST_IMAGE_SOURCE_PIN")
    m=json.loads(manifest.read_text())
    inventory=args.c11_kit/m["artifactInventory"]["path"]
    check(sha256(inventory)==m["artifactInventory"]["sha256"],"TEST_INVENTORY_PIN")
    # Only verify the image map used by this focused test.
    pins={n:h for line in inventory.read_text().splitlines() for h,n in [line.split("  ",1)]}
    image_map=args.c11_kit/"image-map.json"
    check(sha256(image_map)==pins["image-map.json"],"TEST_IMAGE_MAP_PIN")
    images=json.loads(image_map.read_text())
    parent=Path.home()/"my-project/rehab-runtime"
    project="qa-r41-ownership-"+uuid.uuid4().hex[:12]
    with tempfile.TemporaryDirectory(prefix=project+"-",dir=parent) as tmp:
        root=Path(tmp)/"runtime"
        services=("staff","core-db","core")
        pin="a"*64  # TEST-only identity, never a real release manifest pin.
        plan={"candidateId":"INERT_OWNERSHIP_TEST","manifestSha256":pin,
              "mode":"review","project":project,"runtime":str(root),
              "protectedRoot":str(Path(tmp)/"absent-protected"),
              "images":{s:images[s] for s in services},
              "platforms":{s:m["installKit"]["selectedImagePlatforms"][s] for s in services},
              "network":{"name":project+"_default","internal":True},"publishedPorts":[],
              "volumeSlots":[{"service":s,"name":project+"_"+slot,"destination":dst}
                  for s,slot,dst in (("core-db","core-db","/var/lib/mysql"),
                    ("core","core-files","/app/data/rehab"),("core","core-logs","/app/logs"))]}
        # Inject only the TEST namespace/manifest selection. All resource
        # checks, native Docker calls, journal locking and recovery below
        # are the existing production installer methods.
        with patch("r41_fresh_install.load_inputs",return_value=plan):
            i=Installer(args.c11_kit,args.c11_kit/"install-inputs","review",pin)
        created={}
        net_id=None
        locked=False
        op=None
        passed=[]
        def reopen():
            nonlocal locked
            if locked:
                i.close()
                locked=False
            i.open()
            locked=True
        def expect(code,fn):
            try:
                fn()
            except ValueError as exc:
                check(str(exc)==code,"TEST_UNEXPECTED_REFUSAL:"+str(exc))
                passed.append(code)
            else:
                raise ValueError("TEST_EXPECTED_REFUSAL:"+code)
        try:
            reopen()
            op=i.state["operationId"]
            i.resource("network",i.network,["network","create","--internal",*i.labels(),i.network])
            net_id=i.state["receipts"][i.network]["id"]
            for v in i.volume_names:
                i.resource("volume",v,["volume","create",*i.labels(),v])
            i.state["phase"]="WAITING_CORE_BOOTSTRAP"
            i.state["continuation"]={"steps":{
                "core_import":{"status":"INTENT","requestId":"b"*64},
                "applications":{"status":"INTENT","requestId":"c"*64}}}
            i.state["extendedResources"]={}
            # Exercise the new real create-command compiler for Staff
            # using the exact non-secret C11 source config, never a
            # generated authorization or signature. TLS is absent and
            # the test container remains stopped. No production creator
            # admission or test grant enters the actual install journal.
            config=root/"application-config"
            config.mkdir(mode=0o700)
            (config/"tls").mkdir(mode=0o700)
            nginx=config/"nginx.conf"
            nginx.write_bytes(subprocess.check_output([
                "git","-C",str(Path(__file__).resolve().parents[2]),"show",
                m["components"]["staff"]["sourceRevision"]+":deploy/internal/nginx.conf"]))
            check(sha256(nginx)==m["components"]["staff"]["contentVerification"]["nginxConfigSha256"],
                  "TEST_STAFF_CONFIG_PIN")
            for service in services:
                name=project+"-"+service+"-1"
                binds=application_binds(config,"staff") if service=="staff" else []
                d={"operationId":op,"manifestSha256":pin,"service":service,
                   "image":plan["images"][service],"binds":binds}
                i.state["intents"][name]="container"
                i.state["extendedResources"][name]=d
                i.save()
                expect("INSTALL_RESOURCE_CREATOR_UNBOUND",lambda:i.resource("container",name,[]))
                # Deliberate test-only creation of stopped fixtures, not
                # the production creation path. Never call docker start.
                ns=i.network if service!="core" else "container:"+created[project+"-staff-1"]
                cmd=["create","--name",name,"--pull","never","--platform",
                     plan["platforms"][service],"--network",ns,"--restart","no",*i.labels()]
                for slot in plan["volumeSlots"]:
                    if slot["service"]==service:
                        cmd+=["--mount","type=volume,src="+slot["name"]+",dst="+slot["destination"]]
                for b in binds:
                    cmd+=["--mount","type=bind,src="+b["source"]+",dst="+b["destination"]+",readonly"]
                if service=="staff":
                    # Test the same compiler used by Installer.resource;
                    # do not feed this fixture to the formal authority.
                    created[name]=i.docker(*native_create_args(i,service,d))
                    verify_created_environment(i,service,created[name],"TEST_ONLY")
                    passed.append("native-staff-create-and-environment-readback")
                else:
                    created[name]=i.docker(*cmd,d["image"])
                check(i.inspect("container",created[name],"{{.State.Status}}")=="created",
                      "TEST_CONTAINER_MUST_NOT_RUN")
                reopen()  # Lost-create response: recover only actual ID.
                check(i.state["receipts"][name]["id"]==created[name],"TEST_RECOVERY_FAILED")
                check(i.state["continuation"]["steps"]["core_import"]["status"]=="INTENT",
                      "TEST_IMPORT_MUST_NOT_ADVANCE")
                passed.append("recovered-stopped-"+service)
            before=json.dumps(i.state["receipts"],sort_keys=True)
            reopen()
            check(json.dumps(i.state["receipts"],sort_keys=True)==before,"TEST_RECEIPT_DRIFT")
            passed.append("same-receipts-on-reopen")
            name=project+"-staff-1"
            d=i.state["extendedResources"][name]
            original_destination=d["binds"][0]["destination"]
            d["binds"][0]["destination"]="/etc/nginx/different"
            expect("INSTALL_EXTENDED_MOUNT_DRIFT",i.check_resources)
            d["binds"][0]["destination"]=original_destination
            d["operationId"]="d"*32
            expect("INSTALL_EXTENDED_DECLARATION_BINDING",i.check_resources)
            d["operationId"]=op
            r=i.state["receipts"][name]
            actual=r["id"]
            r["id"]="e"*64
            expect("INSTALL_RESOURCE_CHANGED",i.check_resources)
            r["id"]=actual
            i.check_resources()
            expect("INSTALL_CONTINUATION_REQUIRES_AUTHORITY_RECONCILIATION",i.cleanup)
            # Unknown foreign resource using same TEST operation label.
            foreign=project+"-unexpected-1"
            created[foreign]=i.docker("create","--name",foreign,"--pull","never",
                "--network","none",*i.labels(),plan["images"]["staff"])
            expect("INSTALL_UNKNOWN_OPERATION_RESOURCE",i.check_resources)
            # Test-only missing delivery still blocks the normal method;
            # no SQL or production continuation can be invoked.
            i.docker("rm",created[foreign]);del created[foreign]
            r=i.continue_install()
            check(r["reason"]=="AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED","TEST_IMPORT_MUST_BLOCK")
            passed.append("continue-install-blocks-missing-material")
            print(json.dumps({"scope":"TEST-only stopped Docker resource metadata",
                              "testProject":project,"passed":passed,
                              "testCount":len(passed),"databaseExecuted":False,
                              "applicationStarted":False,"installationVerified":False},
                             indent=2),flush=True)
        finally:
            if locked:
                i.close()
            # Exact test objects only. Never invoke production cleanup,
            # force removal, prune or any action on a running container.
            for name,ident in reversed(list(created.items())):
                check(i.inspect("container",ident,"{{.Name}}")=="/"+name
                      and i.inspect("container",ident,"{{.State.Running}}")=="false"
                      and json.loads(i.inspect("container",ident,"{{json .Config.Labels}}")).get(LABEL)==op,
                      "TEST_CLEANUP_SCOPE")
                i.docker("rm",ident)
            if op:
                for v in i.volume_names:
                    if v in i.names("volume"):
                        check(json.loads(i.inspect("volume",v,"{{json .Labels}}")).get(LABEL)==op
                              and not i.docker("ps","-aq","--filter","volume="+v),
                              "TEST_VOLUME_CLEANUP_SCOPE")
                        i.docker("volume","rm",v)
                if net_id:
                    check(i.inspect("network",i.network,"{{.Id}}")==net_id
                          and json.loads(i.inspect("network",net_id,"{{json .Labels}}")).get(LABEL)==op
                          and not json.loads(i.inspect("network",net_id,"{{json .Containers}}")),
                          "TEST_NETWORK_CLEANUP_SCOPE")
                    i.docker("network","rm",net_id)
            print("TEST_ONLY_RESOURCES_REMOVED",flush=True)


if __name__=="__main__":
    os.umask(0o077)
    main()
