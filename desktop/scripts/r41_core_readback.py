"""Read-only qualification of an independently installed fresh Core DB.

No migration, DDL, DML, account provisioning, or import authority. Do not
call against R4 or any existing clinical database. The approved installer
must already have provided a dedicated DB and its resource receipts.
"""
import json
import re
from pathlib import Path
from r41_stage_kit import check, sha256, HEX
from r41_fresh_install_inputs import ledger, NEW
from r41_fresh_continuation import digest

LABEL = "com.saber.rehab.fresh-install"
CLIENT = "/run/rehab-secrets/mysql-client.cnf"
REQUIRED_INDEXES = {
    ("internal_schema_history", "PRIMARY"): "version",
    ("internal_schema_history", "uk_internal_schema_history_path"): "script_path",
    ("system_tenant", "uk_system_tenant_uuid"): "tenant_uuid",
    ("saas_provisioning_requests", "uk_saas_provisioning_idempotency"): "idempotency_key",
    ("saas_provisioning_requests", "uk_saas_provisioning_tenant"): "tenant_uuid",
    ("rehab_owner_permission_ceiling", "PRIMARY"): "tenant_id,tenant_uuid,package_id,plan_id",
    ("rehab_patient_create_request", "PRIMARY"): "tenant_id,operator_user_id,request_key_hash",
    ("rehab_health_intake", "uk_health_request"): "tenant_id,patient_id,request_id",
    ("rehab_assessment_intake_snapshot", "PRIMARY"): "tenant_id,assessment_id",
    ("rehab_daily_checkin", "uk_rehab_clinic_session"): "tenant_id,plan_id,clinic_session_key",
    ("saas_staff_mobile_policy", "PRIMARY"): "tenant_id",
}
REQUIRED_COLUMNS = {
    ("saas_registrations","tenant_uuid"),
    ("saas_registrations","provisioning_status"),
    ("saas_provisioning_requests","rule_version"),
    ("saas_provisioning_requests","effective_package_id"),
    ("saas_provisioning_requests","admin_user_id"),
    ("rehab_daily_checkin","clinic_request_hash"),
    ("rehab_daily_checkin","patient_feedback"),
}

# Fixed SELECT-only queries; no SQL taken from a receipt, file or argument.
# The password column is never returned, only a count matching the existing
# builder's deliberately unusable placeholder. This is not a login test.
QUERIES = (
    "SELECT 'IDENTITY',DATABASE(),VERSION(),@@server_uuid",
    "SELECT 'LEDGER',version,checksum,script_path,CAST(baseline AS UNSIGNED) FROM internal_schema_history ORDER BY version",
    "SELECT 'EMPTY',(SELECT COUNT(*) FROM system_users),(SELECT COUNT(*) FROM rehab_patient),(SELECT COUNT(*) FROM system_users WHERE username='admin' AND password='!desktop-runtime-sets-password!')",
    "SELECT 'INDEX',TABLE_NAME,INDEX_NAME,GROUP_CONCAT(CASE WHEN SUB_PART IS NULL THEN COLUMN_NAME ELSE CONCAT(COLUMN_NAME,'(',SUB_PART,')') END ORDER BY SEQ_IN_INDEX SEPARATOR ',') FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND NON_UNIQUE=0 GROUP BY TABLE_NAME,INDEX_NAME ORDER BY TABLE_NAME,INDEX_NAME",
    "SELECT 'COLUMN',TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('saas_registrations','saas_provisioning_requests','rehab_daily_checkin') ORDER BY TABLE_NAME,COLUMN_NAME",
)


def validate_rows(raw, expected):
    groups={k:[] for k in ("IDENTITY","LEDGER","EMPTY","INDEX","COLUMN")}
    for line in raw.splitlines():
        key,*row=line.split("\t")
        check(key in groups,"CORE_READBACK_ROW_TYPE")
        groups[key].append(row)
    check(len(groups["IDENTITY"])==1 and len(groups["IDENTITY"][0])==3,
          "CORE_READBACK_IDENTITY_MISSING")
    database,version,uuid=groups["IDENTITY"][0]
    check(database=="rehab_core" and re.fullmatch(r"8\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9._+-]+)?",version)
          and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",uuid),
          "CORE_READBACK_DATABASE_IDENTITY")
    check(len(expected)==50 and [v for v,_,_ in expected]==[f"{i:03d}" for i in range(1,51)],
          "CORE_READBACK_EXPECTED_LEDGER")
    target=[[v,h,p,"1" if int(v)<=19 else "0"] for v,h,p in expected]
    check(groups["LEDGER"]==target,"CORE_READBACK_LEDGER_MISMATCH")
    check(groups["EMPTY"]==[["1","0","1"]],"CORE_READBACK_SANITIZATION_MISMATCH")
    observed={}
    for row in groups["INDEX"]:
        check(len(row)==3 and tuple(row[:2]) not in observed,"CORE_READBACK_INDEX_ROW")
        observed[tuple(row[:2])]=row[2]
    check(all(observed.get(k)==v for k,v in REQUIRED_INDEXES.items()),
          "CORE_READBACK_REQUIRED_UNIQUE_CONSTRAINTS")
    cols={tuple(row) for row in groups["COLUMN"]}
    check(REQUIRED_COLUMNS<=cols,"CORE_READBACK_REGISTRATION_COLUMNS")
    return {"database":database,"version":version,"serverUuid":uuid,
            "migrationRows":50,"baselineRows":19,"ledgerSha256":digest(target),
            "patientRows":0,"systemUserRows":1,
            "defaultAdminPlaceholderMatches":True,
            "requiredUniqueConstraints":len(REQUIRED_INDEXES),
            "requiredBusinessColumns":len(REQUIRED_COLUMNS),
            "scope":"fresh pre-application structural and sanitization readback only",
            "administratorLoginTested":False,"businessWriteTested":False,
            "installationVerified":False,"genesisAuthorized":False}


def read_live(i):
    """Use the existing native MySQL client convention, no new credential.

    The future authorized import adapter must supply the DB receipt and
    the private client configuration at CLIENT. This function does not
    create either. Installer journal must already be locked by its caller.
    """
    p=i.plan
    project=NEW["review"]
    check(p["mode"]=="review" and p["project"]==project
          and i.project==project and i.root==Path.home()/"my-project/rehab-runtime"/project
          and i.state["plan"]==p
          and i.state["phase"]=="WAITING_CORE_BOOTSTRAP",
          "CORE_READBACK_REVIEW_TARGET_REQUIRED")
    name=project+"-core-db-1"
    volume=project+"_core-db"
    network=project+"_default"
    receipts=i.state["receipts"]
    check(i.state.get("continuation",{}).get("steps",{}).get("core_import",{}).get("status")=="DONE",
          "CORE_READBACK_IMPORT_OUTCOME_REQUIRED")
    check(name in receipts and volume in receipts and network in receipts,
          "CORE_READBACK_RESOURCE_RECEIPTS_REQUIRED")
    ident=receipts[name].get("id","")
    check(HEX.fullmatch(ident),"CORE_READBACK_CONTAINER_ID")
    check(i.inspect("container",ident,"{{.Name}}")=="/"+name
          and i.inspect("container",ident,"{{.Id}}")==ident
          and i.inspect("container",ident,"{{.Image}}")==p["images"]["core-db"]
          and i.inspect("container",ident,"{{.State.Running}}")=="true"
          and i.inspect("container",ident,"{{.HostConfig.NetworkMode}}")==network
          and i.inspect("container",ident,"{{json .HostConfig.PortBindings}}") in ("{}","null"),
          "CORE_READBACK_CONTAINER_SCOPE")
    for kind,n in (("container",ident),("volume",volume),("network",network)):
        fmt="{{json .Config.Labels}}" if kind=="container" else "{{json .Labels}}"
        labels=json.loads(i.inspect(kind,n,fmt)) or {}
        check(labels.get(LABEL)==i.state["operationId"]
              and labels.get(LABEL+".manifest")==p["manifestSha256"],
              "CORE_READBACK_RESOURCE_OWNER")
    check(i.inspect("volume",volume,"{{.CreatedAt}}")==receipts[volume]["createdAt"]
          and i.inspect("network",network,"{{.Id}}")==receipts[network]["id"]
          and i.inspect("network",network,"{{.Internal}}")=="true",
          "CORE_READBACK_RESOURCE_DRIFT")
    check(set(i.docker("ps","-aq","--no-trunc","--filter","volume="+volume).splitlines())=={ident},
          "CORE_READBACK_VOLUME_CONSUMER")
    check(project+"-core-1" not in i.names("container"),"CORE_READBACK_REQUIRES_PRE_APPLICATION_STATE")
    mounts=json.loads(i.inspect("container",ident,"{{json .Mounts}}"))
    check(sum(m["Destination"]=="/var/lib/mysql" and m["Type"]=="volume"
              and m["Name"]==volume for m in mounts)==1,"CORE_READBACK_VOLUME_MOUNT")
    # Reuse the project's native client file location only, with a
    # read-only bind from this new private runtime (no old secret path).
    client=[m for m in mounts if m["Destination"]==CLIENT and m["Type"]=="bind" and not m["RW"]]
    check(len(client)==1,"CORE_READBACK_CLIENT_MOUNT_REQUIRED")
    src=Path(client[0]["Source"].removeprefix("/host_mnt"))
    check(src.is_relative_to(i.root) and src.resolve()==src and src.is_file(),
          "CORE_READBACK_CLIENT_SCOPE")
    check(sha256(src)==i.state.get("coreReadbackClientSha256"),
          "CORE_READBACK_CLIENT_DRIFT")
    expected,manifest=ledger(i.kit)
    # One consistent read-only transaction; no arbitrary statement input.
    sql="START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;\n"+";\n".join(QUERIES)+";\nROLLBACK;"
    raw=i.docker("exec",ident,"mysql","--defaults-extra-file="+CLIENT,
                 "--protocol=TCP","--host=127.0.0.1","--database=rehab_core",
                 "--batch","--skip-column-names","--raw","-e",sql)
    result=validate_rows(raw,expected)
    # Recheck identity after the read. Never log raw query output.
    check(i.inspect("container",name,"{{.Id}}")==ident
          and i.inspect("volume",volume,"{{.CreatedAt}}")==receipts[volume]["createdAt"],
          "CORE_READBACK_TARGET_CHANGED")
    return {**result,"operationId":i.state["operationId"],
            "manifestSha256":p["manifestSha256"],"containerId":ident,
            "volumeReceipt":receipts[volume],"migrationManifestSha256":manifest}
