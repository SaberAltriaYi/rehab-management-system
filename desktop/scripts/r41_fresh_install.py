"""Fixed-target R4.1 fresh installer: resource preparation and Redis phase.

The database phase fails closed pending approved full bootstrap and its
actual import qualification. No old runtime, database, identity, trust
or maintenance authority is opened or mutated. Daily installation remains
unavailable until the independent full installation is qualified.
"""
from __future__ import annotations
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
import uuid
sys.dont_write_bytecode = True
from r41_stage_kit import check, member, sha256, local_docker, verify_kit
from r41_fresh_install_inputs import NEW, HEP_NAMES, target_plan
import r41_fresh_hep_db as hep
import r41_core_bootstrap_intake as core_intake
import r41_fresh_continuation as continuation
import r41_core_readback as core_readback
import r41_application_runtime as application_runtime

LABEL = "com.saber.rehab.fresh-install"
EXTENDED_SERVICES = ("core-db", "staff", "core", "hep", "motion")
MIN_FREE = 8 * 1024**3
SCHEMA = "rehab.r41.install-journal/1"
PARENT_PIN = "fa6d7659d54470710f50c448f35df1b67da970afa2812e5707337269e7f14ec0"
C8_PIN = "556e51fd9ff37304b18d21a31fd52410894777a403db7eb4394c10094d96ddf5"
C9_PIN = "613328831d78f5670aa445431dd7a2ebbad30b14fb038c2539bd5c18de1bccbc"
C10_PIN = "76800568c15f295902ac46cbfbfd2a2ea57444af4a279357295c5a28e082b207"
C11_PIN = "5b2fca100071cb9f8438eb800639343f76922d1adf9f889d83849d3fada6360d"
STAGE_PIN = "19979ecb3924ce81966aa0cbe264dfe6157ab32aabcf4d61a76c5efeb3dbba9f"


def private_dir(path):
    s = path.lstat()
    check(stat.S_ISDIR(s.st_mode) and path.resolve() == path and
          s.st_uid == os.getuid() and s.st_mode & 0o077 == 0, "INSTALL_DIRECTORY_UNSAFE")


def atomic(path, data):
    temp = path.with_name("." + path.name + "." + uuid.uuid4().hex)
    with temp.open("xb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def encode(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, indent=2) + "\n").encode()


def load_inputs(kit, stage, mode, candidate_pin):
    check(stage == kit / "install-inputs" and stage.resolve() == stage,
          "INSTALL_STAGE_NOT_IN_CANDIDATE")
    check(sha256(member(stage, "fresh-inputs.json")) == STAGE_PIN,
          "INSTALL_STAGE_PIN_MISMATCH")
    data = json.loads(member(stage, "fresh-inputs.json").read_text())
    check(data["parentManifestSha256"] == PARENT_PIN and data["coreBootstrap"] is None,
          "INSTALL_UNQUALIFIED_DATABASE_INPUT")
    for name, digest in data["stagedFiles"].items():
        check(sha256(member(stage, name)) == digest, "INSTALL_STAGE_BYTES_CHANGED")
    check(sha256(member(stage, "release-manifest.json")) == PARENT_PIN,
          "INSTALL_PARENT_PIN_MISMATCH")
    m = json.loads(member(stage, "release-manifest.json").read_text())
    candidate, _ = verify_kit(kit, candidate_pin)
    check(candidate["candidateId"] == "R4.1-20261203-C12" and
          candidate["parentCandidate"] == {"id": "R4.1-20261203-C11", "manifestSha256": C11_PIN}
          and candidate["releaseReady"] is False
          and candidate["installKit"]["freshInstallerPhase"] == "HEP_DB_ONLY",
          "INSTALL_CANDIDATE_SCOPE")
    # The executed installer and its two dependencies are the exact bytes
    # carried in the verified candidate, not an unrelated source checkout.
    for n in ("r41_fresh_install.py", "r41_fresh_install_inputs.py", "r41_stage_kit.py", "r41_fresh_hep_db.py", "r41_core_bootstrap_intake.py", "r41_fresh_continuation.py", "r41_core_readback.py", "r41_application_runtime.py"):
        check(sha256(Path(__file__).resolve().parent / n) ==
              sha256(member(kit, "installer/" + n)), "INSTALL_EXECUTED_CODE_MISMATCH")
    check(sha256(member(kit, "image-map.json")) == data["stagedFiles"]["image-map.json"]
          and candidate["installKit"]["selectedImagePlatforms"] ==
          m["installKit"]["selectedImagePlatforms"], "INSTALL_IMAGE_SELECTION_DRIFT")
    images = json.loads(member(stage, "image-map.json").read_text())
    plan = target_plan(mode, Path.home(), m, PARENT_PIN, images)
    check(plan == data["targets"][mode], "INSTALL_TARGET_PLAN_MISMATCH")
    plan["parentManifestSha256"] = PARENT_PIN
    plan["candidateId"] = candidate["candidateId"]
    plan["manifestSha256"] = candidate_pin
    return plan


class Installer:
    def __init__(self, kit, stage, mode, candidate_pin, *, interrupt=False, new_review=False):
        self.plan = load_inputs(kit, stage, mode, candidate_pin)
        self.candidate_pin = candidate_pin
        self.kit = kit
        self.new_review = new_review
        self.stage = stage
        self.root = Path(self.plan["runtime"])
        self.protected = Path(self.plan["protectedRoot"])
        self.project = self.plan["project"]
        self.volume_names = [v["name"] for v in self.plan["volumeSlots"]]
        self.network = self.plan["network"]["name"]
        self.redis = self.project + "-redis-1"
        self.hep_db = self.project + "-hep-db-1"
        self.interrupt = interrupt
        self.cmd, self.env = local_docker(
            "/Applications/Docker.app/Contents/Resources/bin/docker",
            str(Path.home() / ".docker/run/docker.sock"))
        self.state = None
        check(mode == "review", "INSTALL_DAILY_REQUIRES_QUALIFIED_REVIEW")

    def docker(self, *args):
        p = subprocess.run(self.cmd + list(args), env=self.env, capture_output=True,
                           text=True, timeout=60)
        check(p.returncode == 0, "INSTALL_DOCKER_" + args[0].upper() + "_FAILED")
        return p.stdout.strip()

    def names(self, kind):
        if kind == "container":
            return set(self.docker("ps", "-a", "--format", "{{.Names}}").splitlines())
        return set(self.docker(kind, "ls", "--format", "{{.Name}}").splitlines())

    def inspect(self, kind, name, fmt):
        return self.docker(kind, "inspect", "--format", fmt, name)

    def service_containers(self):
        return {self.project+"-"+s+"-1":s for s in self.plan["images"]}

    def extended_declarations(self):
        """Read-only topology declarations from the existing locked journal.

        A declaration is a description of resources, never an import,
        startup, signing or identity authorization. Only the future
        authorized provisioner may publish it before creating a resource.
        No external manifest or command-line switch can admit resources.
        """
        if self.state is None:
            return {}
        declarations=self.state.get("extendedResources",{})
        check(isinstance(declarations,dict),"INSTALL_EXTENDED_DECLARATIONS_INVALID")
        services=self.service_containers()
        check(set(declarations)<= {n for n,s in services.items() if s in EXTENDED_SERVICES},
              "INSTALL_EXTENDED_UNKNOWN_SERVICE")
        for name,d in declarations.items():
            s=services[name]
            check(isinstance(d,dict) and set(d)=={"operationId","manifestSha256","service","image","binds"}
                  and d["operationId"]==self.state["operationId"]
                  and d["manifestSha256"]==self.candidate_pin
                  and d["service"]==s and d["image"]==self.plan["images"][s],
                  "INSTALL_EXTENDED_DECLARATION_BINDING")
            step="core_import" if s=="core-db" else "applications"
            intent=self.state.get("continuation",{}).get("steps",{}).get(step,{})
            check(intent.get("status") in ("INTENT","OUTCOME_UNKNOWN","DONE")
                  and re.fullmatch("[a-f0-9]{64}",intent.get("requestId","")),
                  "INSTALL_EXTENDED_STAGE_INTENT_REQUIRED")
            check(self.state["intents"].get(name)=="container",
                  "INSTALL_EXTENDED_RESOURCE_INTENT_REQUIRED")
            check(isinstance(d["binds"],list),"INSTALL_EXTENDED_BIND_SET")
            destinations={v["destination"] for v in self.plan["volumeSlots"] if v["service"]==s}
            for b in d["binds"]:
                check(isinstance(b,dict) and set(b)=={"source","destination","readOnly"}
                      and isinstance(b["source"],str) and isinstance(b["destination"],str)
                      and type(b["readOnly"]) is bool,"INSTALL_EXTENDED_BIND_INVALID")
                src=Path(b["source"]); dst=Path(b["destination"])
                check(src.is_absolute() and src.resolve()==src and src.is_relative_to(self.root)
                      and src!=self.root and (src.is_file() or src.is_dir())
                      and dst.is_absolute() and str(dst)==b["destination"] and ".." not in dst.parts
                      and dst!=Path("/") and b["destination"] not in destinations,
                      "INSTALL_EXTENDED_BIND_SCOPE")
                # Topology admission cannot be used to mount the host's
                # Docker socket, devices, process filesystem or runtime root.
                check(not any(dst==Path(p) or dst.is_relative_to(Path(p))
                              for p in ("/proc","/sys","/dev","/var/run","/run/docker.sock")),
                      "INSTALL_EXTENDED_BIND_DESTINATION")
                check(not any(dst==Path(p) or dst.is_relative_to(Path(p))
                              or Path(p).is_relative_to(dst)
                              for p in ("/bin","/sbin","/usr","/lib","/lib64",
                                        "/docker-entrypoint.sh","/docker-entrypoint.d",
                                        "/app/app.jar","/app/hep.jar","/r41/app")),
                      "INSTALL_EXTENDED_EXECUTABLE_SHADOW")
                check(not any(dst.is_relative_to(Path(p)) or Path(p).is_relative_to(dst)
                              for p in destinations),"INSTALL_EXTENDED_OVERLAPPING_MOUNTS")
                destinations.add(b["destination"])
        return declarations

    def verify_extended_container(self, name, declaration, existing):
        """Inspect exact declared topology; never starts or creates anything."""
        service=declaration["service"]
        ident=self.inspect("container",name,"{{.Id}}")
        def field(fmt):
            return self.inspect("container",ident,fmt)
        check(re.fullmatch("[a-f0-9]{64}",ident) and field("{{.Name}}")=="/"+name
              and field("{{.Image}}")==self.plan["images"][service],
              "INSTALL_EXTENDED_IMAGE_OR_ID_DRIFT")
        expected_network=self.network
        if service in ("core","hep","motion"):
            staff=self.project+"-staff-1"
            check(staff in existing and staff in self.state["receipts"],
                  "INSTALL_EXTENDED_STAFF_ANCHOR_REQUIRED")
            staff_id=self.inspect("container",staff,"{{.Id}}")
            check(staff_id==self.state["receipts"][staff]["id"],
                  "INSTALL_EXTENDED_STAFF_ANCHOR_DRIFT")
            expected_network="container:"+staff_id
        check(field("{{.HostConfig.NetworkMode}}")==expected_network
              and field("{{json .HostConfig.PortBindings}}") in ("{}","null")
              and field("{{.HostConfig.PublishAllPorts}}")=="false"
              and field("{{.HostConfig.Privileged}}")=="false"
              and field("{{.HostConfig.RestartPolicy.Name}}")=="no",
              "INSTALL_EXTENDED_TOPOLOGY_DRIFT")
        attached=set(json.loads(field("{{json .NetworkSettings.Networks}}")) or {})
        check(attached<={self.network} if service in ("core-db","staff") else not attached,
              "INSTALL_EXTENDED_ADDITIONAL_NETWORK")
        if service in ("core-db","staff") and field("{{.State.Running}}")=="true":
            check(attached=={self.network},"INSTALL_EXTENDED_NETWORK_MISSING")
        for f in ("PidMode","IpcMode","UTSMode"):
            check(field("{{.HostConfig."+f+"}}")!="host","INSTALL_EXTENDED_HOST_NAMESPACE")
        for f in ("CapAdd","Devices","DeviceRequests"):
            check(field("{{json .HostConfig."+f+"}}") in ("[]","null"),
                  "INSTALL_EXTENDED_ADDED_PRIVILEGE")
        expected={v["destination"]:("volume",v["name"],True)
                  for v in self.plan["volumeSlots"] if v["service"]==service}
        expected.update({b["destination"]:("bind",b["source"],not b["readOnly"])
                         for b in declaration["binds"]})
        actual={}
        for m in json.loads(field("{{json .Mounts}}")):
            dst=m["Destination"]
            check(dst not in actual,"INSTALL_EXTENDED_DUPLICATE_MOUNT")
            if m["Type"]=="volume":
                actual[dst]=("volume",m["Name"],m["RW"])
            elif m["Type"]=="bind":
                actual[dst]=("bind",m["Source"].removeprefix("/host_mnt"),m["RW"])
            else:
                raise ValueError("INSTALL_EXTENDED_MOUNT_TYPE")
        check(actual==expected,"INSTALL_EXTENDED_MOUNT_DRIFT")
        # Do not accept replacement native executables or a command
        # override as a topology match. The DB's native command may be
        # configured by the formal import executor; its entrypoint may not.
        raw=self.docker("image","inspect","--platform",self.plan["platforms"][service],
                        "--format","{{json .Config.Entrypoint}}",self.plan["images"][service])
        check(json.loads(field("{{json .Config.Entrypoint}}"))==json.loads(raw),
              "INSTALL_EXTENDED_ENTRYPOINT_DRIFT")
        if service!="core-db":
            raw=self.docker("image","inspect","--platform",self.plan["platforms"][service],
                            "--format",'{{json (index .Config "Cmd")}}',self.plan["images"][service])
            cmd=json.loads(raw)
            check(json.loads(field("{{json .Config.Cmd}}")) in (cmd,[] if cmd is None else cmd),
                  "INSTALL_EXTENDED_COMMAND_DRIFT")
        # This also protects readback of partially created resources.
        # Configuration and signed-material validation remain separate
        # mandatory preconditions in the actual startup authority.
        return ident

    def check_host(self):
        check(self.root.parent.resolve() == self.root.parent and self.root.parent.is_dir()
              and not self.protected.exists() and not self.protected.is_symlink(),
              "INSTALL_TARGET_PATH_OCCUPIED")
        check(shutil.disk_usage(self.root.parent).free >= MIN_FREE, "INSTALL_HOST_SPACE_LOW")
        for service, image in self.plan["images"].items():
            actual = self.docker("image","inspect","--platform",self.plan["platforms"][service],
                                 "--format","{{.Id}} {{.Os}}/{{.Architecture}}",image)
            check(actual == image + " " + self.plan["platforms"][service],
                  "INSTALL_IMAGE_IDENTITY_MISMATCH")
        # Review publishes no ports and does not register host services.
        check(not self.plan["publishedPorts"] and self.plan["network"]["internal"],
              "INSTALL_REVIEW_NETWORK_SCOPE")
        # A non-target container can bind a target directory without sharing
        # its project name. Reject such consumers before writing any files.
        ids = self.docker("ps", "-aq", "--no-trunc").splitlines()
        for ident in ids:
            name = self.inspect("container", ident, "{{.Name}}").lstrip("/")
            mounts = json.loads(self.inspect("container", ident, "{{json .Mounts}}")) or []
            for mount in mounts:
                if mount["Type"] != "bind":
                    continue
                src = mount["Source"].removeprefix("/host_mnt")
                if Path(src)==self.root or Path(src).is_relative_to(self.root) or self.root.is_relative_to(Path(src)):
                    # Before the journal lock, only fixed names are
                    # potential members. Actual ownership/mount admission
                    # is mandatory in check_resources after the lock.
                    check(name in self.service_containers(),"INSTALL_TARGET_BIND_SHARED")

    def check_resources(self, new=False):
        declarations={} if new else self.extended_declarations()
        expected = {"volume": self.volume_names, "network": [self.network],
                    "container": [self.redis,self.hep_db,*declarations]}
        if not new:
            for name,kind in self.state["intents"].items():
                check(kind in expected and name in expected[kind],"INSTALL_UNKNOWN_RESOURCE_INTENT")
            for name,r in self.state["receipts"].items():
                check(self.state["intents"].get(name)==r.get("kind"),"INSTALL_UNKNOWN_RESOURCE_RECEIPT")
                if self.state["phase"] not in ("CLEANUP_INTENT","CLEANED"):
                    check(name in self.names(r["kind"]),"INSTALL_RESOURCE_DISAPPEARED")
        containers=self.names("container")
        recovered={}
        # No unknown target-owned resource even with a foreign name.
        if not new:
            for kind,names in expected.items():
                args=("ps","-a") if kind=="container" else (kind,"ls")
                owned=self.docker(*args,"--filter","label="+LABEL+"="+self.state["operationId"],
                                  "--format","{{.Names}}" if kind=="container" else "{{.Name}}")
                check(set(owned.splitlines())<=set(names),"INSTALL_UNKNOWN_OPERATION_RESOURCE")
        for kind, names in expected.items():
            existing = self.names(kind)
            if kind == "container":
                labeled = self.docker("ps", "-a", "--filter",
                    "label=com.docker.compose.project=" + self.project,
                    "--format", "{{.Names}}")
            else:
                labeled = self.docker(kind, "ls", "--filter",
                    "label=com.docker.compose.project=" + self.project,
                    "--format", "{{.Name}}")
            check(not (set(labeled.splitlines()) - set(names)),
                  "INSTALL_UNKNOWN_COMPOSE_RESOURCE")
            unexpected = {n for n in existing if
                          (n.startswith(self.project + "_") or n.startswith(self.project + "-"))
                          and n not in names}
            check(not unexpected, "INSTALL_UNKNOWN_TARGET_RESOURCE")
            for name in set(names) & existing:
                check(not new and self.state is not None, "INSTALL_TARGET_OCCUPIED")
                check(name in self.state["intents"], "INSTALL_RESOURCE_NOT_INTENDED")
                fmt = '{{json .Labels}}' if kind != "container" else '{{json .Config.Labels}}'
                labels = json.loads(self.inspect(kind, name, fmt)) or {}
                check(labels.get(LABEL) == self.state["operationId"] and
                      labels.get(LABEL + ".manifest") == self.candidate_pin,
                      "INSTALL_FOREIGN_RESOURCE")
                check(self.state["intents"][name] == kind, "INSTALL_INTENT_CONFLICT")
                receipt = self.state["receipts"].get(name)
                if receipt:
                    key = "createdAt" if kind == "volume" else "id"
                    fmt = "{{.CreatedAt}}" if kind == "volume" else "{{.Id}}"
                    check(receipt == {"kind": kind, "name": name,
                                      key: self.inspect(kind, name, fmt)},
                          "INSTALL_RESOURCE_CHANGED")
                if kind == "volume":
                    check(self.inspect(kind,name,"{{.Driver}}")=="local"
                          and self.inspect(kind,name,"{{json .Options}}") in ("{}","null"),
                          "INSTALL_VOLUME_DRIVER")
                    users = set(self.docker("ps", "-aq", "--no-trunc",
                                            "--filter", "volume=" + name).splitlines())
                    slot=next(v for v in self.plan["volumeSlots"] if v["name"]==name)
                    consumer=self.project+"-"+slot["service"]+"-1"
                    check(not users or (consumer in expected["container"] and consumer in containers and
                          users == {self.inspect("container", consumer, "{{.Id}}")}),
                          "INSTALL_VOLUME_IN_USE")
                if kind == "network":
                    check(self.inspect(kind, name, "{{.Internal}}") == "true",
                          "INSTALL_NETWORK_NOT_INTERNAL")
                    users = set(json.loads(self.inspect(kind, name, "{{json .Containers}}")) or {})
                    allowed = {self.inspect("container", c, "{{.Id}}")
                               for c in expected["container"] if c in containers
                               and self.service_containers()[c] in ("core-db","hep-db","redis","staff")}
                    check(users <= allowed,
                          "INSTALL_NETWORK_IN_USE")
                if kind == "container":
                    if name == self.redis:self.check_redis_topology()
                    elif name == self.hep_db:hep.verify_topology(self)
                    else:
                        ident=self.verify_extended_container(name,declarations[name],containers)
                        if not receipt:
                            # A lost create response can be reconciled as
                            # identity evidence only. No stage outcome is
                            # advanced, and no new container is created.
                            recovered[name]={"kind":"container","name":name,"id":ident}
        # Repeat the host bind boundary under the journal lock. Fixed
        # names alone are not sufficient membership.
        for ident in self.docker("ps","-aq","--no-trunc").splitlines():
            name=self.inspect("container",ident,"{{.Name}}").lstrip("/")
            if name in expected["container"]:
                continue
            for mount in json.loads(self.inspect("container",ident,"{{json .Mounts}}")) or []:
                if mount["Type"]=="bind":
                    src=Path(mount["Source"].removeprefix("/host_mnt"))
                    check(not (src==self.root or src.is_relative_to(self.root)
                               or self.root.is_relative_to(src)),"INSTALL_TARGET_BIND_SHARED")
        if recovered:
            check(not new,"INSTALL_EXTENDED_RECOVERY_SCOPE")
            self.state["receipts"].update(recovered)
            self.save()

    def check_redis_topology(self):
        check(self.inspect("container", self.redis, "{{.Image}}") == self.plan["images"]["redis"]
              and self.inspect("container", self.redis, "{{.HostConfig.NetworkMode}}") == self.network
              and self.inspect("container", self.redis, "{{json .HostConfig.PortBindings}}") in ("{}", "null")
              and self.inspect("container", self.redis, "{{.HostConfig.RestartPolicy.Name}}") == "no",
              "INSTALL_REDIS_TOPOLOGY_DRIFT")
        mounts = json.loads(self.inspect("container", self.redis, "{{json .Mounts}}"))
        # Docker Desktop canonicalizes host bind paths into its VM's
        # /host_mnt namespace. Only the exact expected path or that exact
        # translation is accepted; never accept arbitrary suffix matches.
        config_path = str(self.root / "redis.conf")
        allowed_sources = {config_path, "/host_mnt" + config_path}
        check(len(mounts) == 2 and any(
              m["Type"] == "volume" and m["Name"] == self.project + "_redis"
              and m["Destination"] == "/data" and m["RW"] for m in mounts)
              and any(m["Type"] == "bind" and m["Source"] in allowed_sources
              and m["Destination"] == "/run/redis.conf" and not m["RW"] for m in mounts),
              "INSTALL_REDIS_MOUNT_DRIFT")

    def save(self):
        atomic(self.root / "install-journal.json", encode(self.state))

    def new_state(self):
        return {"schema": SCHEMA, "operationId": uuid.uuid4().hex,
                "plan": self.plan, "stageSha256": STAGE_PIN, "intents": {},
                "receipts": {}, "phase": "PREPARING"}

    def begin_after_closed(self, previous):
        check(self.new_review and previous["schema"] == SCHEMA and
              previous["phase"] == "CLEANED" and previous["stageSha256"] == STAGE_PIN
              and re.fullmatch("[a-f0-9]{32}", previous["operationId"]),
              "INSTALL_CLOSED_REVIEW_REQUIRED")
        old = dict(previous["plan"])
        expected = dict(self.plan)
        expected["candidateId"] = old.get("candidateId")
        expected["manifestSha256"] = old.get("manifestSha256")
        if old.get("manifestSha256") == PARENT_PIN:
            expected.pop("parentManifestSha256")
            check(old["candidateId"] == "R4.1-20261202-C7", "INSTALL_CLOSED_CANDIDATE")
        elif old.get("manifestSha256") == C8_PIN:
            check(old["candidateId"] == "R4.1-20261202-C8", "INSTALL_CLOSED_CANDIDATE")
        elif old.get("manifestSha256") == C9_PIN:
            check(old["candidateId"] == "R4.1-20261203-C9", "INSTALL_CLOSED_CANDIDATE")
        elif old.get("manifestSha256") == C10_PIN:
            check(old["candidateId"] == "R4.1-20261203-C10", "INSTALL_CLOSED_CANDIDATE")
        elif old.get("manifestSha256") == C11_PIN:
            check(old["candidateId"] == "R4.1-20261203-C11", "INSTALL_CLOSED_CANDIDATE")
        else:
            check(old.get("manifestSha256") == self.candidate_pin and
                  old.get("candidateId") == self.plan["candidateId"],
                  "INSTALL_CLOSED_CANDIDATE")
        check(old == expected, "INSTALL_CLOSED_TARGET_MISMATCH")
        self.state = None
        self.check_resources(new=True)
        # Preserve the closed operation; remove only its own verified,
        # disposable generated Redis config, never a user-supplied file.
        config = self.root / "redis.conf"
        if config.exists() or config.is_symlink():
            check(sha256(member(self.root, "redis.conf")) ==
                  previous.get("redisConfigSha256"), "INSTALL_CLOSED_CONFIG_DRIFT")
            config.unlink()
        archived = self.root / ("closed-" + previous["operationId"] + ".json")
        if archived.exists():
            check(member(self.root, archived.name).read_bytes() == encode(previous),
                  "INSTALL_CLOSED_JOURNAL_CONFLICT")
        else:
            with archived.open("xb") as f:
                f.write(encode(previous))
                f.flush()
                os.fsync(f.fileno())
        self.state = self.new_state()
        self.save()

    def open(self):
        self.check_host()
        if not self.root.exists():
            check(not self.new_review, "INSTALL_NO_CLOSED_REVIEW")
            self.check_resources(new=True)
            self.root.mkdir(mode=0o700)
            self.state = self.new_state()
            self.save()
        private_dir(self.root)
        self.lock = os.open(self.root / "install.lock",
                            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.state = json.loads(member(self.root, "install-journal.json").read_text())
            if self.new_review:
                self.begin_after_closed(self.state)
            check(self.state["schema"] == SCHEMA and self.state["plan"] == self.plan
                  and self.state["stageSha256"] == STAGE_PIN and
                  re.fullmatch("[a-f0-9]{32}", self.state["operationId"]),
                  "INSTALL_JOURNAL_CONFLICT")
            self.check_resources()
        except BaseException:
            os.close(self.lock)
            raise

    def close(self):
        os.close(self.lock)

    def labels(self):
        return ["--label", LABEL + "=" + self.state["operationId"],
                "--label", LABEL + ".manifest=" + self.candidate_pin]

    def resource(self, kind, name, args):
        allowed={"network":[self.network],"volume":self.volume_names,
                 "container":[self.redis,self.hep_db]}
        service=self.service_containers().get(name) if kind=="container" else None
        creating_app=(service in application_runtime.ORDER and args is None
                      and getattr(self,"_application_creation",None) is not None
                      and self.state.get("applicationConfiguration")==self._application_creation)
        # Only the internal fixed native app creator may extend this
        # helper. Arbitrary create commands, Core DB creation/import and
        # unknown resources remain rejected.
        check(creating_app or (kind in allowed and name in allowed[kind]),
              "INSTALL_RESOURCE_CREATOR_UNBOUND")
        if creating_app:
            d=self.extended_declarations().get(name)
            check(d is not None,"APP_CREATE_DECLARATION_REQUIRED")
            self.check_resources()
            check(application_runtime.configuration_files(self)==self._application_creation["files"],
                  "APP_CREATE_CONFIGURATION_DRIFT")
            args=application_runtime.native_create_args(self,service,d)
        if name not in self.state["intents"]:
            check(name not in self.names(kind), "INSTALL_TARGET_OCCUPIED")
            self.state["intents"][name] = kind
            self.save()
        check(self.state["intents"][name] == kind, "INSTALL_INTENT_CONFLICT")
        if name not in self.names(kind):
            check(name not in self.state["receipts"], "INSTALL_RESOURCE_DISAPPEARED")
            self.docker(*args)
            if self.interrupt and kind == "volume":
                # Review-only qualification of loss after the actual create
                # and before receipt publication, never a production option.
                os._exit(73)
        fmt = '{{json .Labels}}' if kind != "container" else '{{json .Config.Labels}}'
        labels = json.loads(self.inspect(kind, name, fmt)) or {}
        check(labels.get(LABEL) == self.state["operationId"] and
              labels.get(LABEL + ".manifest") == self.candidate_pin, "INSTALL_FOREIGN_RESOURCE")
        receipt = {"kind": kind, "name": name}
        if kind != "volume":
            receipt["id"] = self.inspect(kind, name, "{{.Id}}")
        else:
            receipt["createdAt"] = self.inspect(kind, name, "{{.CreatedAt}}")
            check(self.inspect(kind, name, "{{.Driver}}") == "local", "INSTALL_VOLUME_DRIVER")
        check(self.state["receipts"].get(name, receipt) == receipt, "INSTALL_RESOURCE_CHANGED")
        if creating_app:
            check(self.verify_extended_container(name,d,self.names("container"))==receipt["id"]
                  and self.inspect("container",receipt["id"],"{{.State.Status}}")=="created",
                  "APP_CREATE_STOPPED_CONTAINER_REQUIRED")
            application_runtime.verify_created_environment(self,service,receipt["id"],
                                                            self.state["deployment"])
        self.state["receipts"][name] = receipt
        self.save()

    def prepare(self):
        check(not self.state.get("continuation",{}).get("steps"),
              "INSTALL_CONTINUATION_IN_PROGRESS_USE_CONTINUE_INSTALL")
        check(self.state["phase"] in ("PREPARING", "BLOCKED_DATABASE_INPUT",
              "HEP_DATABASE_INITIALIZING", "WAITING_CORE_BOOTSTRAP"),
              "INSTALL_OPERATION_CLOSED")
        self.resource("network", self.network,
                      ["network", "create", "--internal", *self.labels(), self.network])
        check(self.inspect("network", self.network, "{{.Internal}}") == "true",
              "INSTALL_NETWORK_NOT_INTERNAL")
        for v in self.volume_names:
            self.resource("volume", v, ["volume", "create", *self.labels(), v])
        # Copy exact HEP initialization files for the official MySQL entry.
        init = self.root / "hep-init"
        init.mkdir(mode=0o700, exist_ok=True)
        private_dir(init)
        for n in HEP_NAMES:
            src = member(self.stage, "hep-init/" + n)
            dst = init / n
            if not dst.exists():
                with dst.open("xb") as f:
                    f.write(src.read_bytes())
                    f.flush()
                    os.fsync(f.fileno())
            check(sha256(member(init, n)) == sha256(src), "INSTALL_HEP_INPUT_DRIFT")
        config = self.root / "redis.conf"
        if not config.exists():
            check(self.redis not in self.names("container"), "INSTALL_REDIS_CONFIG_MISSING")
            check("redisConfigSha256" not in self.state, "INSTALL_REDIS_CONFIG_DISAPPEARED")
            with config.open("x") as f:
                f.write("bind 0.0.0.0\nprotected-mode yes\nappendonly yes\nrequirepass " +
                        secrets.token_hex(24) + "\n")
                f.flush()
                os.fsync(f.fileno())
            self.state["redisConfigSha256"] = sha256(member(self.root, "redis.conf"))
            self.save()
        digest = sha256(member(self.root, "redis.conf"))
        check(self.state.get("redisConfigSha256") == digest, "INSTALL_REDIS_CONFIG_DRIFT")
        # No password in argv, container configuration environment, logs,
        # or evidence. Healthcheck uses a process-local environment only.
        # Redis requires a readable config within the isolated container.
        config.chmod(0o644)
        image = self.plan["images"]["redis"]
        self.resource("container", self.redis, ["create", "--name", self.redis,
                      "--pull", "never", "--network", self.network, "--restart", "no", *self.labels(),
                      "--mount", "type=volume,src=" + self.project + "_redis,dst=/data",
                      "--mount", "type=bind,src=" + str(config) + ",dst=/run/redis.conf,readonly",
                      image, "redis-server", "/run/redis.conf"])
        self.check_redis_topology()
        if self.inspect("container", self.redis, "{{.State.Running}}") != "true":
            self.docker("start", self.redis)
        for _ in range(30):
            result = self.docker("exec", self.redis, "sh", "-c",
                                 'export REDISCLI_AUTH="$(sed -n \'s/^requirepass //p\' /run/redis.conf)"; exec redis-cli PING')
            if result == "PONG":
                break
            time.sleep(1)
        else:
            raise ValueError("INSTALL_REDIS_HEALTH_FAILED")
        check("NOAUTH" in self.docker("exec", self.redis, "redis-cli", "PING"),
              "INSTALL_REDIS_AUTH_REQUIRED")
        parts = self.docker("exec", self.redis, "df", "-Pk", "/data").splitlines()[-1].split()
        check(len(parts) >= 6 and parts[-3].isdigit(), "INSTALL_VM_SPACE_UNKNOWN")
        self.state["dockerVmFreeBytes"] = int(parts[-3]) * 1024
        check(self.state["dockerVmFreeBytes"] >= MIN_FREE, "INSTALL_VM_SPACE_LOW")
        self.state["redisHealth"] = "AUTHENTICATED_PONG"
        self.state["phase"] = "HEP_DATABASE_INITIALIZING"
        self.save()
        hep.initialize(self)
        self.state["phase"] = "WAITING_CORE_BOOTSTRAP"
        self.save()
        return 3

    def read_core_database(self):
        """Read-only stage adapter entry, not an import or admission grant."""
        return core_readback.read_live(self)

    def prepare_application_resources(self, request, configuration):
        """Actual fixed create-only implementation, after formal admission.

        The existing stage driver calls this only on an independently
        observed READY_FOR_NATIVE_CREATE. No configuration receipt grants
        Core import, application startup, or V2/Owner authority.
        """
        application_runtime.review_scope(self)
        request_id=continuation.digest(request)
        entry=self.state["continuation"]["steps"].get("applications",{})
        check(request["stage"]=="applications" and entry.get("requestId")==request_id
              and entry.get("status") in ("INTENT","OUTCOME_UNKNOWN")
              and request["binding"]==self.state["continuation"]["binding"],
              "APP_CREATE_REQUEST_MISMATCH")
        check(not self.state.get("applicationStartIntents"),"APP_CREATE_AFTER_START_DENIED")
        check(isinstance(configuration,dict) and set(configuration)=={
                  "schema","requestId","deployment","files"}
              and configuration["schema"]=="rehab.r41.application-config/1"
              and configuration["requestId"]==request_id
              and isinstance(configuration["deployment"],str)
              and re.fullmatch(r"[A-Za-z0-9_-]{8,80}",configuration["deployment"]),
              "APP_CREATE_CONFIGURATION_BINDING")
        pins=application_runtime.configuration_files(self)
        check(pins==configuration["files"],"APP_CREATE_CONFIGURATION_DRIFT")
        deployment=configuration["deployment"]
        check(self.state.get("deployment",deployment)==deployment
              and self.state.get("applicationConfiguration",configuration)==configuration,
              "APP_CREATE_CONFIGURATION_CHANGED")
        application_runtime.validate_environment_set(self,deployment)
        application_runtime.validate_signed_material(self)
        self.check_resources()
        check(set(self.volume_names+[self.network])<=set(self.state["receipts"]),
              "APP_CREATE_PREPARED_STORAGE_REQUIRED")
        declarations=dict(self.state.get("extendedResources",{}))
        intents=dict(self.state["intents"])
        # Declare every application resource before any create. The
        # original journal, lock and receipt recovery own the operation.
        for service in application_runtime.ORDER:
            name=self.project+"-"+service+"-1"
            d={"operationId":self.state["operationId"],"manifestSha256":self.candidate_pin,
               "service":service,"image":self.plan["images"][service],
               "binds":application_runtime.application_binds(self.root/"application-config",service)}
            check(declarations.get(name,d)==d,"APP_CREATE_DECLARATION_CHANGED")
            if name not in declarations:
                check(name not in self.names("container"),"INSTALL_TARGET_OCCUPIED")
            declarations[name]=d
            check(intents.get(name,"container")=="container",
                  "INSTALL_INTENT_CONFLICT")
            intents[name]="container"
        # Validate the entire candidate journal before publishing any
        # declaration. A pre-create error must not leave half a plan.
        prior=self.state
        self.state={**prior,"extendedResources":declarations,"intents":intents,
                    "deployment":deployment,"applicationConfiguration":configuration}
        try:
            self.extended_declarations()
            self.save()
        except BaseException:
            self.state=prior
            raise
        # Preserve the shared journal reference held by advance().
        prior.update(self.state)
        self.state=prior
        self._application_creation=configuration
        try:
            for service in application_runtime.ORDER:
                # Revalidate the independently supplied private material
                # before each native mutation, not just once at admission.
                check(application_runtime.configuration_files(self)==pins,
                      "APP_CREATE_CONFIGURATION_DRIFT")
                self.resource("container",self.project+"-"+service+"-1",None)
        finally:
            self._application_creation=None
        self.check_resources()
        return {"status":"PREPARED_STOPPED","containerIds":{
                s:self.state["receipts"][self.project+"-"+s+"-1"]["id"]
                for s in application_runtime.ORDER},"configurationSha256":continuation.digest(configuration),
                "applicationStartupAllowed":False,"genesisAuthorized":False}

    def start_prepared_applications(self, authority, request):
        """Internal native lifecycle; not an independent CLI authorization.

        Requires the approved provisioner and authority. Recheck the
        declared topology and current resource receipts on every call.
        """
        self.check_resources()
        config=self.state.get("applicationConfiguration")
        if config is not None:
            check(application_runtime.configuration_files(self,
                    allow_started_state=bool(self.state.get("applicationStartIntents")))==config["files"],
                  "APP_CREATE_CONFIGURATION_DRIFT")
            application_runtime.validate_environment_set(self,config["deployment"])
            application_runtime.validate_signed_material(self)
            for service in application_runtime.ORDER:
                name=self.project+"-"+service+"-1"
                ident=self.state["receipts"][name]["id"]
                application_runtime.verify_created_environment(self,service,ident,config["deployment"])
        return application_runtime.start_next(self, authority, request)

    def continue_install(self):
        """Use native readback/lifecycle on independently admitted outcomes.

        No production Core import, provisioner, or identity authority is
        available yet. UnboundAuthority continues to reject those stages.
        """
        self.check_resources()
        def revalidate():
            d=self.state["coreDeliveryReceipt"]
            inbox=Path.home()/"my-project/rehab-runtime/rehab-r41-core-delivery"
            path=inbox/d["maintainerReceiptSha256"]
            check(d["deliveryPath"]==str(path),"CONTINUATION_STAGED_PATH_MISMATCH")
            core_intake.private_directory(inbox)
            core_intake.private_directory(path)
            observed=core_intake.receive(self.kit,path,d["bootstrap"]["sha256"],
                        d["maintainerReceiptSha256"],self.plan,self.state["operationId"])
            check(observed==d,"CONTINUATION_STAGED_RECEIPT_MISMATCH")
        return continuation.advance(self.state,self.save,
                    continuation.UnboundAuthority(),revalidate,
                    native_readback=self.read_core_database,
                    native_reconcile=lambda:core_readback.reconcile_import(self),
                    native_create=self.prepare_application_resources,
                    native_start=self.start_prepared_applications)

    def cleanup(self):
        # Only this review operation's resources; never force-remove volumes
        # or any project outside the immutable target.
        check(not self.state.get("continuation",{}).get("steps"),
              "INSTALL_CONTINUATION_REQUIRES_AUTHORITY_RECONCILIATION")
        check(not self.state.get("extendedResources"),"INSTALL_EXTENDED_CLEANUP_REQUIRES_AUTHORITY")
        self.check_resources()
        config = self.root / "redis.conf"
        if config.exists() or config.is_symlink():
            check(sha256(member(self.root, "redis.conf")) ==
                  self.state.get("redisConfigSha256"), "INSTALL_REDIS_CONFIG_DRIFT")
        self.state["phase"] = "CLEANUP_INTENT"
        self.save()
        for name in (self.hep_db,self.redis):
            if name in self.names("container"):
                ident = self.inspect("container", name, "{{.Id}}")
                if self.inspect("container", ident, "{{.State.Running}}") == "true":
                    self.docker("stop", ident)
                self.docker("rm", ident)
        for v in self.volume_names:
            if v in self.names("volume"):
                check(not self.docker("ps", "-aq", "--filter", "volume=" + v),
                      "INSTALL_VOLUME_IN_USE")
                self.docker("volume", "rm", v)
        if self.network in self.names("network"):
            check(not json.loads(self.inspect("network", self.network, "{{json .Containers}}")),
                  "INSTALL_NETWORK_IN_USE")
            self.docker("network", "rm", self.inspect("network", self.network, "{{.Id}}"))
        if config.exists() or config.is_symlink():
            check(sha256(member(self.root, "redis.conf")) ==
                  self.state.get("redisConfigSha256"), "INSTALL_REDIS_CONFIG_DRIFT")
            config.unlink()
        for n,h in self.state.get("hepConfigSha256",{}).items():
            check(n in hep.config_files(self),"HEP_CONFIG_SCOPE")
            p=self.root/n
            if p.exists() or p.is_symlink():
                check(sha256(member(self.root,n))==h,"HEP_CONFIG_DRIFT")
                p.unlink()
        self.state["phase"] = "CLEANED"
        self.save()

    def summary(self):
        ext={n:{"id":self.state["receipts"][n]["id"],
                "state":self.inspect("container",n,"{{.State.Status}}")}
             for n in self.extended_declarations() if n in self.names("container")
             and n in self.state["receipts"]}
        return {"project": self.project, "operationId": self.state["operationId"],
                "candidateId": self.plan["candidateId"],
                "manifestSha256": self.candidate_pin,
                "phase": self.state["phase"], "receipts": self.state["receipts"],
                "liveResources": {
                    "volumes": sorted(set(self.volume_names) & self.names("volume")),
                    "network": self.network in self.names("network"),
                    "redis": self.redis in self.names("container"),
                    "hepDb": self.hep_db in self.names("container"),
                    "extendedContainers":ext},
                "hepDatabaseReceipt": self.state.get("hepDatabaseReceipt"),
                "coreDeliveryReceipt": self.state.get("coreDeliveryReceipt"),
                "coreDatabaseReady": False,
                "applicationStartupAllowed": False,
                "ownerBootstrapAllowed": False,
                "redisHealth": self.state.get("redisHealth"), "installVerified": False,
                "dockerVmFreeBytes": self.state.get("dockerVmFreeBytes"),
                "genesisAuthorized": False, "releaseReady": False,
                "blockingCode": "AUTHORIZED_FULL_CORE_BOOTSTRAP_REQUIRED",
                "hostFreeBytes": shutil.disk_usage(self.root.parent).free}


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["prepare", "status", "cleanup", "stage-core", "receive-core", "continue-install"])
    p.add_argument("--kit", type=Path, required=True)
    p.add_argument("--manifest-sha256", required=True)
    p.add_argument("--mode", choices=NEW, required=True)
    p.add_argument("--review-interrupt-after-create", action="store_true")
    p.add_argument("--new-review-operation", action="store_true")
    p.add_argument("--core-delivery", type=Path)
    p.add_argument("--core-bootstrap-sha256")
    p.add_argument("--core-receipt-sha256")
    a = p.parse_args()
    check(not a.review_interrupt_after_create or
          (a.action == "prepare" and a.mode == "review"), "INSTALL_INTERRUPT_SCOPE")
    check(not a.new_review_operation or (a.action == "prepare" and a.mode == "review"),
          "INSTALL_NEW_OPERATION_SCOPE")
    inbox=Path.home()/"my-project/rehab-runtime/rehab-r41-core-delivery"
    if a.action=="stage-core":
        check(a.mode=="review","CORE_STAGE_REVIEW_ONLY")
        plan=load_inputs(a.kit,a.kit/"install-inputs",a.mode,a.manifest_sha256)
        check(a.core_delivery is not None,"CORE_DELIVERY_DIRECTORY_REQUIRED")
        result=core_intake.stage_delivery(a.kit,a.core_delivery,
                   a.core_bootstrap_sha256,a.core_receipt_sha256,plan,inbox)
        print(json.dumps(result,indent=2))
        return 3
    i = Installer(a.kit, a.kit / "install-inputs", a.mode, a.manifest_sha256,
                  interrupt=a.review_interrupt_after_create, new_review=a.new_review_operation)
    if a.action != "prepare":
        check(i.root.is_dir(), "INSTALL_NO_EXISTING_OPERATION")
    i.open()
    try:
        rc = 0
        if a.action == "prepare":
            rc = i.prepare()
        elif a.action == "cleanup":
            i.cleanup()
        elif a.action == "continue-install":
            result=i.continue_install()
            print(json.dumps({"operationId":i.state["operationId"],
                  "candidateId":i.plan["candidateId"],"continuation":result,
                  "installationVerified":False,"releaseReady":False},indent=2))
            return 3
        elif a.action == "receive-core":
            check(i.state["phase"]=="WAITING_CORE_BOOTSTRAP" and i.state.get("hepDatabaseReceipt"),
                  "CORE_RECEIVE_REQUIRES_HEP_READY")
            check(a.core_delivery is not None, "CORE_DELIVERY_DIRECTORY_REQUIRED")
            staged=core_intake.stage_delivery(i.kit,a.core_delivery,
                                  a.core_bootstrap_sha256,a.core_receipt_sha256,i.plan,inbox)
            r=core_intake.receive(i.kit,Path(staged["deliveryPath"]),a.core_bootstrap_sha256,
                                  a.core_receipt_sha256,i.plan,i.state["operationId"])
            check(i.state.get("coreDeliveryReceipt",r)==r,"CORE_DELIVERY_CONFLICT")
            i.state["coreDeliveryReceipt"]=r
            i.save()
            rc=3
        print(json.dumps(i.summary(), indent=2))
        return rc
    finally:
        i.close()


if __name__ == "__main__":
    raise SystemExit(main())
