#!/usr/bin/env node
// Copyright (c) 2026 杨玺龙

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDir, '../..')
const defaultOutput = resolve(projectRoot, 'desktop/build/desktop-bootstrap.sql')
const cli = process.argv.slice(2)
const hasOutput = cli[0] === '--output' && Boolean(cli[1])
const baselineOnly = hasOutput && cli.length === 3 && cli[2] === '--baseline-only'
if (!((cli.length === 0) || (hasOutput && cli.length === 2) || baselineOnly)) {
  throw new Error('用法：build-sanitized-bootstrap.mjs [--output <path> [--baseline-only]]')
}
const output = hasOutput ? resolve(cli[1]) : defaultOutput
const temporaryOutput = `${output}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
const docker = process.env.DOCKER_CLI_PATH || 'docker'
const image = 'mysql:8.4.10@sha256:8dbcf531a03aade657e181b9cf2f1d1803ce621a1d55610cb44cb531ab7d7db6'
const container = `rehab-desktop-bootstrap-${process.pid}-${randomBytes(6).toString('hex')}`
const rootPassword = randomBytes(32).toString('base64url')
const database = 'ruoyi-vue-pro'
let containerStarted = false
// A fresh install baselines only immutable migrations 001-019 (baseline=1).
// Later additive migrations (020+) are actually executed below and only then
// registered with baseline=0, exactly like deploy/internal/migrate.sh apply.
const baselineVersionCount = 19
const manifestPath = 'deploy/internal/migrations.manifest'

function readManifest() {
  const rows = []
  let previous = 0
  for (const line of readFileSync(resolve(projectRoot, manifestPath), 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue
    const [version, checksum, relativePath, description] = line.split('|')
    if (!/^\d{3}$/.test(version) || Number(version) <= previous) {
      throw new Error(`迁移清单版本非法或乱序：${version}`)
    }
    previous = Number(version)
    if (!/^[0-9a-f]{64}$/.test(checksum || '')) throw new Error(`迁移清单校验和非法：${version}`)
    if (!description || /['\\]/.test(description) || /['\\]|\.\./.test(relativePath || '')) {
      throw new Error(`迁移清单路径或说明非法：${version}`)
    }
    rows.push({ version, checksum, relativePath, description })
  }
  return rows
}

const manifestRows = readManifest()
const incrementalMigrations = manifestRows.filter((row) => Number(row.version) > baselineVersionCount)
if (manifestRows.length - incrementalMigrations.length !== baselineVersionCount) {
  throw new Error('迁移清单中的初始化基线必须恰好为 001-019')
}
for (const row of incrementalMigrations) {
  if (!row.relativePath.startsWith('sql/mysql/') || !row.relativePath.endsWith('.sql')) {
    throw new Error(`增量迁移只允许 sql/mysql/*.sql：${row.relativePath}`)
  }
  const path = resolve(projectRoot, row.relativePath)
  if (!existsSync(path)) throw new Error(`增量迁移文件不存在：${row.relativePath}`)
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (actual !== row.checksum) throw new Error(`增量迁移校验和漂移：${row.relativePath}`)
}
// A private 001-019 fixture is required to test *real* 020+ upgrades. Never
// ship it as the current desktop bootstrap or replace the default output.
const selectedMigrations = baselineOnly ? [] : incrementalMigrations
const expectedSchemaHistoryCount = baselineVersionCount + selectedMigrations.length


const initializationScripts = [
  'sql/mysql/ruoyi-vue-pro.sql',
  'sql/mysql/quartz.sql',
  'sql/mysql/rehab-init-v1.sql',
  'sql/mysql/rehab-step2-v1.sql',
  'sql/mysql/rehab-step3-v1.sql',
  'sql/mysql/rehab-step4-v1.sql',
  'sql/mysql/rehab-step5-v1.sql',
  'sql/mysql/rehab-step6-v1.sql',
  'sql/mysql/rehab-step7-v1.sql',
  'sql/mysql/rehab-step8-assessment-type-v2.sql',
  'sql/mysql/rehab-crm-member-bootstrap-v1.sql',
  'sql/mysql/rehab-crm-member-bridge-v1.sql',
  'sql/mysql/rehab-step9-tenant-v1.sql',
  'sql/mysql/rehab-disable-optional-module-menus-v1.sql',
  'deploy/internal/disable-ai.sql',
  'deploy/internal/internal-hardening.sql',
  'deploy/internal/clean-demo-rehab-data.sql',
  'sql/mysql/rehab-step10-integrity-v1.sql',
  'sql/mysql/rehab-step11-auth-hardening-v1.sql',
  'sql/mysql/rehab-step12-internal-login-client-v1.sql',
  'sql/mysql/rehab-step13-disable-undelivered-menus-v1.sql',
  'deploy/internal/init-schema-history.sql'
]
const sanitizeScript = 'desktop/sql/sanitize-bootstrap.sql'

function run(args, options = {}) {
  const result = spawnSync(docker, args, {
    cwd: projectRoot,
    encoding: options.encoding ?? 'utf8',
    input: options.input,
    maxBuffer: 1024 * 1024 * 512,
    stdio: options.stdio
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const safeArgs = args
      .slice(0, 4)
      .map((value) => (String(value).startsWith('MYSQL_PWD=') ? 'MYSQL_PWD=[已脱敏]' : value))
    const detail = String(result.stderr || result.stdout || '')
      .replaceAll(rootPassword, '[已脱敏]')
      .trim()
      .slice(0, 2000)
    throw new Error(`Docker 操作失败：docker ${safeArgs.join(' ')}\n${detail}`)
  }
  return result
}

function removeContainer() {
  spawnSync(docker, ['rm', '--force', container], {
    cwd: projectRoot,
    stdio: 'ignore',
    timeout: 10_000
  })
}

function assertDockerDaemonReady() {
  // Probe before any container is created. A stale Docker Desktop Unix socket
  // can accept connections while the daemon never responds, hanging the build.
  const probe = spawnSync(docker, ['version', '--format', '{{.Server.Version}}'], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 12_000
  })
  if (probe.error || probe.status !== 0 || !String(probe.stdout || '').trim()) {
    throw new Error('DOCKER_DAEMON_UNAVAILABLE: Docker 服务未就绪，未执行任何初始化 SQL；请先恢复 Docker Desktop')
  }
}

function waitForMySql() {
  for (let attempt = 1; attempt <= 60; attempt += 1) {
    const result = spawnSync(
      docker,
      [
        'exec',
        '--env',
        `MYSQL_PWD=${rootPassword}`,
        container,
        'mysqladmin',
        '--user=root',
        '--host=127.0.0.1',
        'ping',
        '--silent'
      ],
      { cwd: projectRoot, stdio: 'ignore' }
    )
    if (result.status === 0) return
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
  }
  throw new Error('临时 MySQL 在 60 秒内未就绪')
}

function applySql(relativePath) {
  const path = resolve(projectRoot, relativePath)
  if (!existsSync(path)) throw new Error(`初始化脚本不存在：${relativePath}`)
  process.stdout.write(`应用 ${relativePath}\n`)
  run(
    [
      'exec',
      '--interactive',
      '--env',
      `MYSQL_PWD=${rootPassword}`,
      container,
      'mysql',
      '--user=root',
      '--database',
      database,
      '--default-character-set=utf8mb4',
      '--binary-mode'
    ],
    { input: readFileSync(path) }
  )
}

function applyIncrementalMigration(row) {
  const started = Date.now()
  applySql(row.relativePath)
  const elapsed = Date.now() - started
  runSqlText(
    `INSERT INTO internal_schema_history(version, checksum, script_path, description, installed_by, baseline, execution_ms) VALUES ('${row.version}','${row.checksum}','${row.relativePath}','${row.description}','desktop-bootstrap',b'0',${elapsed});`
  )
}

function runSqlText(sql) {
  run(
    [
      'exec',
      '--interactive',
      '--env',
      `MYSQL_PWD=${rootPassword}`,
      container,
      'mysql',
      '--user=root',
      '--database',
      database,
      '--default-character-set=utf8mb4'
    ],
    { input: sql }
  )
}

function assertSanitized(sql) {
  const forbidden = [
    /3TvrJ70gl2Gt6IBe7_IZT1F6i_k0iMuRtyEv4EyS/,
    /wd0tbVBYlp0S-ihA8Qg2hPLncoP83wyrIq24OZuY/,
    /AKIDAF6WSh1uiIjwqtrOsGSN3WryqTM6cTMt/,
    /LTAI5tEQLgnDyjh3WpNcdMKA/,
    /PVDONDEIOTW88LF8DC4U/,
    /18818260272/,
    /17321315478/,
    /15601691300/,
    /13900000001/,
    /13800000001/,
    /演示客户-康复01/,
    /演示会员01/,
    /13aoteman@126\.com/
  ]
  for (const pattern of forbidden) {
    if (pattern.test(sql)) throw new Error(`脱敏快照仍包含禁止内容：${pattern}`)
  }
  if (!sql.includes('internal_schema_history')) {
    throw new Error('脱敏快照缺少固定迁移账本 internal_schema_history')
  }
  if (!sql.includes('!desktop-runtime-sets-password!')) {
    throw new Error('脱敏快照缺少首次启动密码占位符')
  }
}

function verifyFreshImport(dump) {
  process.stdout.write('验证脱敏快照可在空数据库中恢复\n')
  run([
    'exec',
    '--env',
    `MYSQL_PWD=${rootPassword}`,
    container,
    'mysql',
    '--user=root',
    '--execute',
    `DROP DATABASE \`${database}\`; CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`
  ])
  run(
    [
      'exec',
      '--interactive',
      '--env',
      `MYSQL_PWD=${rootPassword}`,
      container,
      'mysql',
      '--user=root',
      '--database',
      database,
      '--default-character-set=utf8mb4',
      '--binary-mode'
    ],
    { input: dump }
  )
  const result = run([
    'exec',
    '--env',
    `MYSQL_PWD=${rootPassword}`,
    container,
    'mysql',
    '--user=root',
    '--database',
    database,
    '--batch',
    '--skip-column-names',
    '--execute',
    "SELECT CONCAT((SELECT COUNT(*) FROM system_users),'|',(SELECT COUNT(*) FROM rehab_patient),'|',(SELECT COUNT(*) FROM internal_schema_history),'|',(SELECT COUNT(*) FROM system_users WHERE username='admin' AND password='!desktop-runtime-sets-password!'),'|',(SELECT COUNT(*) FROM internal_schema_history WHERE baseline=b'1'));"
  ]).stdout.trim()
  const expected = `1|0|${expectedSchemaHistoryCount}|1|${baselineVersionCount}`
  if (result !== expected) {
    throw new Error(`脱敏快照恢复后验收失败，预期 ${expected}，实际 ${result}`)
  }
}

try {
  for (const relativePath of [...initializationScripts, sanitizeScript]) {
    if (!existsSync(resolve(projectRoot, relativePath))) {
      throw new Error(`构建输入缺失：${relativePath}`)
    }
  }
  // A failed generation must not leave the previous default snapshot available
  // for a later desktop package. Explicit --output paths are caller-managed.
  if (output === defaultOutput) rmSync(output, { force: true })
  assertDockerDaemonReady()
  run([
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    // Disposable synthetic bootstrap: never create an anonymous Docker data
    // volume or allow the SQL bootstrap to reach the outside network.
    '--network',
    'none',
    '--tmpfs',
    '/var/lib/mysql:rw,size=512m',
    '--tmpfs',
    '/tmp:rw,size=128m',
    '--env',
    `MYSQL_ROOT_PASSWORD=${rootPassword}`,
    '--env',
    `MYSQL_DATABASE=${database}`,
    image,
    '--character-set-server=utf8mb4',
    '--collation-server=utf8mb4_unicode_ci',
    '--default-time-zone=+08:00'
  ])
  containerStarted = true
  waitForMySql()
  for (const relativePath of initializationScripts) applySql(relativePath)
  // Fresh snapshots must remove upstream demonstration tenants and roles before
  // the checked additive migrations. In particular, immutable 040 validates
  // the sanitized baseline's exact legacy CRM and tenant-1 HEP grant counts.
  // This is the same baseline order exercised by the isolated upgrade suite.
  applySql(sanitizeScript)
  for (const row of selectedMigrations) applyIncrementalMigration(row)
  if (selectedMigrations.length > 0) applySql(sanitizeScript)

  const dump = run([
    'exec',
    '--env',
    `MYSQL_PWD=${rootPassword}`,
    container,
    'mysqldump',
    '--user=root',
    '--default-character-set=utf8mb4',
    '--single-transaction',
    '--routines',
    '--triggers',
    '--events',
    '--hex-blob',
    '--skip-comments',
    '--set-gtid-purged=OFF',
    '--column-statistics=0',
    database
  ]).stdout
  assertSanitized(dump)
  verifyFreshImport(dump)
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(
    temporaryOutput,
    `-- 康复管理系统 V1.0 桌面端脱敏初始化快照\n${baselineOnly ? '-- 构建输入：固定迁移账本 001-019；合成升级测试专用，不得作为当前桌面安装包' : `-- 构建输入：初始化基线 001-019 + 已实际执行并登记的增量迁移 020-${manifestRows[manifestRows.length - 1].version}；不包含患者、演示账号或云端密钥`}\n${dump}`,
    { mode: 0o644 }
  )
  renameSync(temporaryOutput, output)
  process.stdout.write(`已生成脱敏数据库快照：${basename(output)}\n`)
} finally {
  rmSync(temporaryOutput, { force: true })
  if (containerStarted) removeContainer()
}
