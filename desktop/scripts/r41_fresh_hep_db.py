"""HEP-only fresh DB phase, using the pinned MySQL image's official initdb.

No Core migration, application, tenant creation or clinical fixture.
"""
import json
import re
import secrets
import time
from r41_stage_kit import check, member, sha256
from r41_fresh_install_inputs import HEP_NAMES

DATABASE = "rehab_hep"
USER = "hep"


def expected_schema(init):
    tables, unique, checks = [], {}, {}
    for name in HEP_NAMES:
        sql = member(init, name).read_text()
        for table, body in re.findall(r"CREATE TABLE(?: IF NOT EXISTS)? (hep_[a-z_]+) \((.*?)\n\)", sql, re.S):
            tables.append(table)
            for key, cols in re.findall(r"UNIQUE KEY (\w+)\s*\(([^)]+)\)", body):
                unique[(table, key)] = ",".join(c.strip() for c in cols.split(","))
            for key, expr in re.findall(r"CONSTRAINT (\w+) CHECK \(([^)]+)\)", body):
                checks[(table, key)] = re.sub(r"[\s`()]", "", expr)
    check(len(tables) == 26 and len(set(tables)) == len(tables)
          and len(checks) == 2 and unique.get(("hep_sync_log","uq_sync_event")) ==
          "tenant_id,external_system,direction,event_id", "HEP_SCHEMA_SOURCE_SHAPE")
    return sorted(tables), unique, checks


def config_files(i):
    return {"hep-root-password": "/run/hep-root-password",
            "hep-user-password": "/run/hep-user-password",
            "hep-client.cnf": "/run/hep-client.cnf"}


def verify_topology(i):
    name = i.hep_db
    check(i.inspect("container", name, "{{.Image}}") == i.plan["images"]["hep-db"]
          and i.inspect("container", name, "{{.HostConfig.NetworkMode}}") == i.network
          and i.inspect("container", name, "{{json .HostConfig.PortBindings}}") in ("{}", "null")
          and i.inspect("container", name, "{{.HostConfig.RestartPolicy.Name}}") == "no",
          "HEP_DB_TOPOLOGY_DRIFT")
    mounts = json.loads(i.inspect("container", name, "{{json .Mounts}}"))
    expected = {**{"/docker-entrypoint-initdb.d/"+n: str(i.root/"hep-init"/n) for n in HEP_NAMES},
                **{v: str(i.root / k) for k,v in config_files(i).items()}}
    check(len(mounts) == len(expected)+1 and any(
        m["Type"] == "volume" and m["Name"] == i.project+"_hep-db"
        and m["Destination"] == "/var/lib/mysql" and m["RW"] for m in mounts),
        "HEP_DB_VOLUME_DRIFT")
    for dst, src in expected.items():
        check(any(m["Type"]=="bind" and m["Destination"]==dst and not m["RW"]
                  and m["Source"] in (src,"/host_mnt"+src) for m in mounts),
              "HEP_DB_BIND_DRIFT")
    check(all(sha256(member(i.root,n)) == h for n,h in i.state["hepConfigSha256"].items()),
          "HEP_DB_CONFIG_DRIFT")


def query(i, sql):
    # MySQL's normal authenticated TCP connection, credentials never passed
    # in the command or output. Only fixed non-sensitive metadata queries.
    return i.docker("exec", i.hep_db, "mysql",
                    "--defaults-extra-file=/run/hep-client.cnf",
                    "--batch", "--skip-column-names", "--raw", "-e", sql)


def initialize(i):
    init = i.root / "hep-init"
    tables, unique, checks = expected_schema(init)
    check(set(p.name for p in init.iterdir()) == set(HEP_NAMES), "HEP_INIT_FILE_SET")
    files = config_files(i)
    if "hepConfigSha256" not in i.state:
        check(not any((i.root/n).exists() or (i.root/n).is_symlink() for n in files)
              and i.hep_db not in i.names("container"), "HEP_CONFIG_OCCUPIED")
        rootpw, userpw = secrets.token_hex(24), secrets.token_hex(24)
        contents = {"hep-root-password": rootpw+"\n", "hep-user-password": userpw+"\n",
                    "hep-client.cnf": "[client]\nprotocol=TCP\nhost=127.0.0.1\nuser=hep\npassword="+userpw+"\ndatabase=rehab_hep\n"}
        for n, body in contents.items():
            p = i.root/n
            with p.open("x") as f:
                f.write(body)
                f.flush()
                import os
                os.fsync(f.fileno())
            # The private parent directory remains mode 0700. MySQL's
            # official entrypoint reads the *_FILE inputs after switching uid.
            p.chmod(0o644)
        i.state["hepConfigSha256"] = {n:sha256(member(i.root,n)) for n in files}
        i.save()
    check(set(i.state["hepConfigSha256"])==set(files)
          and all(sha256(member(i.root,n))==h for n,h in i.state["hepConfigSha256"].items()),
          "HEP_CONFIG_DRIFT")
    args=["create","--name",i.hep_db,"--pull","never","--network",i.network,
          "--network-alias","hep-db","--restart","no","--memory","950m",*i.labels(),
          "--mount","type=volume,src="+i.project+"_hep-db,dst=/var/lib/mysql",
          "-e","MYSQL_DATABASE=rehab_hep","-e","MYSQL_USER=hep",
          "-e","MYSQL_ROOT_PASSWORD_FILE=/run/hep-root-password",
          "-e","MYSQL_PASSWORD_FILE=/run/hep-user-password"]
    for n,dst in files.items():
        args += ["--mount","type=bind,src="+str(i.root/n)+",dst="+dst+",readonly"]
    for n in HEP_NAMES:
        (init/n).chmod(0o644)
        args += ["--mount","type=bind,src="+str(init/n)+",dst=/docker-entrypoint-initdb.d/"+n+",readonly"]
    args += [i.plan["images"]["hep-db"],"--character-set-server=utf8mb4",
             "--collation-server=utf8mb4_unicode_ci"]
    i.resource("container",i.hep_db,args)
    verify_topology(i)
    i.state["phase"]="HEP_DATABASE_INITIALIZING"
    i.save()
    if i.inspect("container",i.hep_db,"{{.State.Running}}")!="true":
        i.docker("start",i.hep_db)
    for _ in range(100):
        try:
            # Temporary init server is socket-only, so a TCP login proves
            # the normal server has started, not merely the init process.
            row=query(i,"SELECT DATABASE(),VERSION(),@@server_uuid,CURRENT_USER()")
            if row:
                break
        except ValueError:
            pass
        time.sleep(2)
    else:
        raise ValueError("HEP_DB_TCP_READY_TIMEOUT")
    db,version,server_uuid,account=row.split("\t")
    check(db==DATABASE and version.startswith("8.") and
          re.fullmatch(r"[a-f0-9-]{36}",server_uuid) and account.startswith(USER+"@"),
          "HEP_DB_IDENTITY")
    # Official initdb has no Flyway ledger. Preserve actual native entrypoint
    # evidence: each exact script ran once and init finished. Do not invent
    # migration records in the application database.
    logs=i.docker("logs",i.hep_db)
    counts={n:len(re.findall(r"running /docker-entrypoint-initdb.d/"+re.escape(n)+r"(?:\s|$)",logs)) for n in HEP_NAMES}
    check(all(v==1 for v in counts.values()) and "MySQL init process done" in logs,
          "HEP_DB_INIT_RECEIPT_MISSING")
    actual=query(i,"SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME").splitlines()
    check(actual==tables,"HEP_DB_TABLE_SET")
    index_rows=query(i,"SELECT TABLE_NAME,INDEX_NAME,GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND NON_UNIQUE=0 AND INDEX_NAME<>'PRIMARY' GROUP BY TABLE_NAME,INDEX_NAME")
    observed={(t,k):c for t,k,c in (l.split("\t") for l in index_rows.splitlines())}
    check(observed==unique,"HEP_DB_UNIQUE_CONSTRAINTS")
    crows=query(i,"SELECT t.TABLE_NAME,t.CONSTRAINT_NAME,c.CHECK_CLAUSE,t.ENFORCED FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE t.CONSTRAINT_SCHEMA=DATABASE() AND t.CONSTRAINT_TYPE='CHECK'")
    cactual={(t,k):re.sub(r"[\s`()]", "",expr) for t,k,expr,enforced in (l.split("\t") for l in crows.splitlines()) if enforced=="YES"}
    # Accept only the exact observed rendering of the known literal.
    # Preserve case (the registry has a binary collation).
    k=("hep_rule_a_tenant_registry","ck_rule_a_prepared")
    if cactual.get(k) in ("state=_latin1'PREPARED'",r"state=_latin1\'PREPARED\'"):
        cactual[k]="state='PREPARED'"
    check(cactual==checks,"HEP_DB_CHECK_CONSTRAINTS")
    pk=query(i,"SELECT COUNT(DISTINCT TABLE_NAME) FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='PRIMARY KEY'")
    check(int(pk)==len(tables),"HEP_DB_PRIMARY_KEYS")
    counts_empty={t:int(query(i,"SELECT COUNT(*) FROM `"+t+"`")) for t in tables}
    check(not any(counts_empty.values()),"HEP_DB_NOT_EMPTY")
    receipt={"database":db,"version":version,"serverUuid":server_uuid,"account":account,
             "containerId":i.state["receipts"][i.hep_db]["id"],
             "volumeReceipt":i.state["receipts"][i.project+"_hep-db"],
             "migrationMethod":"official MySQL initdb, no Flyway ledger",
             "migrationRuns":counts,"migrationSha256":{n:sha256(init/n) for n in HEP_NAMES},
             "tables":actual,"uniqueConstraints":len(observed),"enforcedChecks":len(cactual),
             "primaryKeys":int(pk),"emptyTableCounts":counts_empty,
             "applicationVerified":False}
    check(i.state.get("hepDatabaseReceipt",receipt)==receipt,"HEP_DB_IDENTITY_OR_SCHEMA_CHANGED")
    i.state["hepDatabaseReceipt"]=receipt
    i.save()
    return receipt
