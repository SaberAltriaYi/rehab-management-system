#!/usr/bin/env bash
# MySQL 8.4 SQL-semantics check of the SaaS feature gate with two fake tenants.
# One ephemeral internal network, one tmpfs-only container, no bind mounts or ports.
set -euo pipefail
run="hep-gate-$$-$(date +%s)"
network="qa-$run"
container="qa-mysql-$run"
password="$(openssl rand -hex 24)"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || :
  docker network rm "$network" >/dev/null 2>&1 || :
}
trap cleanup EXIT
docker network create --internal "$network" >/dev/null
docker run -d --rm --name "$container" --network "$network" \
  --tmpfs /var/lib/mysql:rw,size=600m \
  --tmpfs /tmp:rw,size=64m \
  -e MYSQL_ROOT_PASSWORD="$password" -e MYSQL_DATABASE=synthetic_hep \
  mysql:8.4.10 --skip-log-bin >/dev/null
for attempt in {1..90};do
  if docker exec -e MYSQL_PWD="$password" "$container" mysql -uroot -e "SELECT 1" >/dev/null 2>&1;then break;fi
  sleep 1
done
docker exec -e MYSQL_PWD="$password" -i "$container" mysql -uroot synthetic_hep <<'SQL'
CREATE TABLE system_tenant (
  id BIGINT PRIMARY KEY,package_id BIGINT,status INT,deleted INT,
  registration_status VARCHAR(20),expire_time DATETIME
);
CREATE TABLE system_tenant_package (
  id BIGINT PRIMARY KEY,menu_ids VARCHAR(4096),status INT,deleted INT
);
CREATE TABLE system_menu (
  id BIGINT PRIMARY KEY,permission VARCHAR(100),status INT,deleted INT
);
CREATE TABLE tenant_subscriptions (
  tenant_id BIGINT PRIMARY KEY,plan_id BIGINT,status VARCHAR(20),
  start_time DATETIME,expire_time DATETIME
);
CREATE TABLE saas_plans (id BIGINT PRIMARY KEY,status INT);
INSERT INTO saas_plans VALUES (2,1);
INSERT INTO system_menu VALUES (98900,'rehab:hep:workspace:view',0,0);
INSERT INTO system_tenant_package VALUES (114,'[9000,98900]',0,0),
 (115,'[9000]',0,0);
INSERT INTO system_tenant VALUES
 (101,114,0,0,'active','2099-01-01'),
 (102,115,0,0,'active','2099-01-01');
INSERT INTO tenant_subscriptions VALUES
 (101,2,'active','2025-01-01',NULL),
 (102,2,'active','2025-01-01',NULL);
-- Same SELECT predicate as RehabHepTenantGate on the real MySQL dialect.
CREATE VIEW synthetic_hep_entitled AS
 SELECT t.id,COUNT(DISTINCT t.id) AS permitted FROM system_tenant t
 JOIN system_tenant_package p ON p.id=t.package_id AND p.status=0 AND p.deleted=0
 JOIN system_menu m ON m.permission='rehab:hep:workspace:view' AND m.status=0 AND m.deleted=0
 JOIN tenant_subscriptions s ON s.tenant_id=t.id AND s.status IN ('trialing','active')
 JOIN saas_plans pl ON pl.id=s.plan_id AND pl.status=1
 WHERE t.status=0 AND t.deleted=0 AND t.registration_status='active'
 AND t.expire_time>CURRENT_TIMESTAMP AND s.start_time<=CURRENT_TIMESTAMP
 AND (s.expire_time IS NULL OR s.expire_time>CURRENT_TIMESTAMP)
 AND JSON_CONTAINS(p.menu_ids,CAST(m.id AS CHAR))=1 GROUP BY t.id;
SELECT IF((SELECT permitted FROM synthetic_hep_entitled WHERE id=101)=1
 AND NOT EXISTS(SELECT 1 FROM synthetic_hep_entitled WHERE id=102),
 'PASS_A_ENTITLED_B_NOT_ENTITLED','FAIL') AS two_tenant_menu_gate;
UPDATE system_tenant SET package_id=114 WHERE id=102;
UPDATE tenant_subscriptions SET status='expired' WHERE tenant_id=102;
SELECT IF(NOT EXISTS(SELECT 1 FROM synthetic_hep_entitled WHERE id=102),
 'PASS_EXPIRED_SUBSCRIPTION_DENIED','FAIL') AS subscription_gate;
SQL
echo "SYNTHETIC_SQL_ISOLATION_COMPLETE image=mysql:8.4.10 ephemeral=true network=internal storage=tmpfs ports=none"
