# 运动康复评估与业务管理系统 V1.0：工作室内部部署手册

软件简称：康复管理系统；构建版本：`1.0.0`。

本方案用于单台可信 Mac 主机和少量工作室成员，不对公网开放：

- Nginx `1.30.4-alpine`：HTTPS 管理端及同源 `/admin-api` 代理
- Spring Boot `2.7.18` / Java 8 运行时：业务 API
- Tomcat `9.0.120`、Jackson `2.21.4`、Netty `4.2.16.Final`、MySQL Connector/J `9.7.0`
- MySQL `8.4.10`：业务数据
- Redis `7.4.10-alpine`：缓存、验证码和登录会话
- Vue 3、Vite、Element Plus：内部管理端

仅 Nginx 的 HTTP 跳转端口和 HTTPS 端口绑定到指定局域网 IP。MySQL、Redis、Java 后端均只在
Compose 内部网络通信。AI 在前端、后端和数据库菜单三处关闭，不需要任何模型密钥。

面向空数据库的新主机，优先使用仓库根目录的一键安装入口。它会自动生成基础设施密钥、
局域网证书和随机管理员密码，并在管理端对外提供前完成数据库加固：

```bash
# macOS / Linux
./install.sh

# Windows PowerShell
.\install.ps1
```

首次登录信息只写入本机 `deploy/lan/FIRST_LOGIN.txt`；使用后应立即修改密码并删除该文件。
以下手工流程用于维护现有部署或需要逐项控制的运维场景。

## 一、部署边界

- 使用部署机明确的局域网 IPv4 地址，禁止 `0.0.0.0`。
- 成员通过 `https://部署机IP:8443` 访问；`http://部署机IP:8080/ca.crt` 用于下载
  内部 CA，其余 HTTP 请求做 308 跳转。
- 成员设备必须安装并信任 `deploy/internal/certs/ca.crt`。
- 当前没有独立预约模块；可交付流程为患者、Episode、评估、报告、计划、任务、打卡、进度、
  复评、风险、随访和通知。
- 内部构建不包含 AI、商城、支付、IoT、BPM/表单设计器，也不加载外部统计、字体或图标服务。
- 患者字段不做数据库列级加密，安全边界由 FileVault、HTTPS、独立账号、最小权限和加密备份组成。

最低建议：2 核 CPU、2 GB 内存、20 GB 可用磁盘。附件增长后需监控 Docker 数据目录与
`rehab-data` 卷。

## 二、构建与自动检查

建议使用 JDK 17 LTS、Maven 3.9、Node.js 20/22 和项目锁定的 pnpm。

```bash
# 后端测试和隔离构建
mvn -pl yudao-module-rehab -am test
mvn -pl yudao-framework/yudao-spring-boot-starter-web \
  -am -Dtest=ApiAccessLogPrivacyTest,ApiAccessLogInterceptorTest,GlobalExceptionHandlerTest \
  -Dsurefire.failIfNoSpecifiedTests=false test
deploy/internal/build-server-isolated.sh

# 仓库敏感材料检查
script/rehab/check-repository-sensitive-materials.sh

# 内部前端
cd yudao-ui/yudao-ui-admin-vue3-app
corepack enable
pnpm install --frozen-lockfile
pnpm exec eslint src/views/rehab src/api/rehab src/utils/formatTime.ts
pnpm build:internal
pnpm audit:prod
cd ../../..
```

发布产物：

- `yudao-server/target/yudao-server.jar`
- `yudao-ui/yudao-ui-admin-vue3-app/dist-internal/`

后端发布脚本会在系统临时目录中复制源码并构建，再校验 JAR 中没有文件同步产生的
`* 2.class` 冲突副本。项目位于 iCloud、NAS 或其他同步目录时必须使用该脚本，不要直接把
工作区 `target/` 当作发布产物。

当前前端生产依赖审计为 0 个已知漏洞。四个容器镜像的操作系统包 High/Critical 为 0；
后端 Java 库扫描从 56 项降至 8 项条件型条目，均已完成适用性核对和补偿控制，详见
`deploy/internal/SECURITY_RISK_REGISTER.md`。可用固定 Trivy `v0.72.0` 复验：

```bash
TRIVY_BIN=/可信路径/trivy deploy/internal/security-scan.sh
```

预检还会扫描内部前端产物，拒绝已停用的
form-create/wangEditor 代码进入发布包。全仓库类型检查仍有上游存量问题，发布门禁为自定义康复
代码检查、内部生产构建、自动测试和真实浏览器回归。

## 三、首次配置

```bash
cp deploy/internal/.env.example deploy/internal/.env
chmod 600 deploy/internal/.env

# 分别生成 TLS 证书和备份密钥；已有文件默认不会被覆盖
deploy/internal/generate-tls.sh
deploy/internal/generate-backup-key.sh
```

三个基础设施密码必须彼此不同、至少 24 字符。不要提交或发送 `.env`、`*.key` 或备份密钥。

| 变量                  | 必需 | 说明                                                                                                                                                                          |
| --------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BIND_ADDRESS`        | 是   | 部署机明确的局域网 IPv4 或 `127.0.0.1`                                                                                                                                        |
| `LAN_HOSTNAME`        | 否   | 证书备用名称，默认 `rehab.local`，需局域网 DNS/hosts 解析                                                                                                                     |
| `APP_PORT`            | 否   | HTTP 跳转端口，默认 `8080`                                                                                                                                                    |
| `TLS_PORT`            | 是   | 当前固定为 `8443`（nginx 的 HTTP→HTTPS 跳转与 `smoke-test.sh` 的跳转检查都按 8443 写死；在其他端口做隔离联调时，preflight 的 TLS_PORT 检查和 smoke 的跳转检查会失败，属预期） |
| `DB_PASSWORD`         | 是   | MySQL 业务账号密码，至少 24 字符                                                                                                                                              |
| `MYSQL_ROOT_PASSWORD` | 是   | MySQL 管理密码，至少 24 字符                                                                                                                                                  |
| `REDIS_PASSWORD`      | 是   | Redis 密码，至少 24 字符                                                                                                                                                      |
| `DB_NAME`             | 否   | 默认 `ruoyi-vue-pro`                                                                                                                                                          |
| `DB_USERNAME`         | 否   | 默认 `yudao`                                                                                                                                                                  |
| `BACKUP_KEY_FILE`     | 是   | 加密备份密钥路径                                                                                                                                                              |
| `JAVA_OPTS`           | 否   | 默认 `-Xms256m -Xmx768m`                                                                                                                                                      |
| `TZ`                  | 否   | 默认 `Asia/Shanghai`                                                                                                                                                          |

TLS 证书包含部署时的 IP 和 `rehab.local`。部署机 IP 变化后需要轮换证书，并在成员设备
重新安装新的 CA；`rehab.local` 不会由安装脚本修改路由器或成员设备的 DNS。

## 四、首次启动

```bash
deploy/internal/preflight.sh
docker compose --env-file deploy/internal/.env \
  -f deploy/internal/docker-compose.yml up -d --build
deploy/internal/check-database.sh
deploy/internal/smoke-test.sh
```

全新数据卷会初始化基础表、Quartz 表、34 张康复表、41 个核心外键和完整迁移账本（001–019 初始化基线 + 实际执行的 020 起增量迁移），停用非本期
菜单、演示账号、演示租户、非登录 OAuth2 演示客户端和 AI，轮换弱演示 secret，并清除康复演示
数据。系统仅保留后台生成会话所需、且不具备外部授权类型的 `default` 内部客户端。首次登录后立即
修改初始管理员密码，为每位成员创建独立账号，按最小权限分配角色；日常工作不得共用管理员账号。

## 五、已有数据库升级

Docker 初始化目录只在 MySQL 数据卷为空时执行。已有数据库统一通过带固定 SHA-256 的迁移账本：

```bash
# 先创建加密配对备份
deploy/internal/backup.sh

# 查看状态并应用尚未执行的版本
deploy/internal/migrate.sh status
deploy/internal/migrate.sh apply

deploy/internal/check-database.sh
deploy/internal/smoke-test.sh
```

只有在已逐项确认某个旧库已经执行相应 SQL、但尚未创建账本时，才可使用
`deploy/internal/migrate.sh baseline 015`（仅限 001-019）。不得猜测基线版本。当前发布清单以
`migrations.manifest` 为准（001-019 为初始化基线，020 起为增量迁移），数据库必须显示全部登记且校验和一致。

全新数据卷的账本路径：

1. `100-110` initdb 脚本执行 001-019 初始化 SQL，`110-schema-history` 将其登记为基线（`baseline=1`）；
2. `zz-incremental-migrations.sh`（`zz-` 前缀保证它在 C 与 en_US 排序下都排在所有 initdb 脚本之后，
   即 20-99 业务脚本全部执行完毕后才运行）先校验清单中 020+ 全部文件的 SHA-256，再逐个实际执行，
   每个版本执行成功后才登记（`baseline=0`，`installed_by=docker-init`）；任何失败都会中止 MySQL 初始化；
3. 首次启动后 `deploy/internal/migrate.sh status` 应显示全部版本已登记、无 PENDING。

增量迁移禁止再直接挂载到 `/docker-entrypoint-initdb.d`（`preflight.sh` 会拦截），否则会出现
“表已存在但账本未登记”，导致后续 `apply` 重复建表失败。桌面端快照
（`desktop/scripts/build-sanitized-bootstrap.mjs`）采用同样的“执行后登记”规则，`installed_by=desktop-bootstrap`。

### 旧数据卷修复（由旧版 Compose 直接挂载 020-023 初始化）

旧版 Compose 曾把 020-023 直接挂载到 initdb，这类数据库的 `status` 会显示 020-023 为 PENDING，但表已经存在，
直接 `apply` 会因重复建表失败。先备份，再按顺序逐个执行：

```bash
deploy/internal/backup.sh
CONFIRM_ADOPT=ADOPT-REHAB-INITDB deploy/internal/migrate.sh adopt 020
CONFIRM_ADOPT=ADOPT-REHAB-INITDB deploy/internal/migrate.sh adopt 021
CONFIRM_ADOPT=ADOPT-REHAB-INITDB deploy/internal/migrate.sh adopt 022
CONFIRM_ADOPT=ADOPT-REHAB-INITDB deploy/internal/migrate.sh adopt 023
deploy/internal/migrate.sh apply     # 执行其余真正未执行的迁移（例如 024 动作评估）
deploy/internal/migrate.sh status
```

`adopt` 不执行任何 SQL，只在同时满足以下条件时登记（`installed_by=adopt-verified`，`baseline=0`）：
版本为 020+；更早版本均已登记；脚本只包含 `CREATE TABLE`；数据库中每张表的列名与顺序与脚本完全一致。
任一条件不满足即失败且不写账本。包含 INSERT/ALTER 的迁移（如 024）不能 adopt，只能 `apply`。

候选清单为 001–044（以 `migrations.manifest` 为准；037 HEP 临床处方、038 患者邀请授权、039 CRM 与运动工作区权限隔离、040 撤销系统租户的历史 HEP 自动授权、041 独立复核范围与处方审计、042 Owner 机构不可变身份及开通幂等账本、043 授权同步版本控制、044 机构独立审批权限上限）。041 不自动分配复核员；042、043 使用原有 SaaS V3/V4 幂等结构脚本；044 仅创建空表，禁止把共享目录 113 当作机构审批。不自动开户或授予权限。当前仍为隔离验收候选，不能据此执行真实数据库升级。已有业务库执行任何增量迁移前，先在隔离副本核验数据库与附件备份、迁移和权限，再经独立维护批准使用 `migrate.sh apply`（或按上文的严格要求 `adopt`）；`migrate.sh status` 仍有 PENDING 或校验和不一致时，不得记为发布通过。

035 必须先于新后端启用。它只新增来源列、索引、约束和 `rehab:patient:data-governance` 权限登记，不给现有角色自动加权。已有资料仍归入业务统计，不能按姓名推断为模拟；标记完全虚构资料须由获授权管理员逐项确认。归档不删除业务行或附件，不更改治疗阶段。来源变化后的旧报告原件保留，但必须生成带模拟标识的新修订才能再次预览/导出。普通名单导入拒绝明确携带模拟来源的记录，不能作为来源降级通道。

036 启用可选报告 `requestKey`（UUID）契约前必须执行。成功结果与报告、审计同事务；同机构/评估/实际操作人/请求编号重试返回原结果，参数改变或原结果不可用时拒绝，不创建替代报告。新修订应明确使用新编号。账本只存编号/参数摘要和生成结果元数据，不存临床正文或原始请求编号，备份恢复须包含此表；不定时删除它来“释放”编号。旧客户端不传编号时保持每次生成新修订，不能声称旧客户端已具备安全重试。全部迁移需先在副本验证，再部署候选后端；不自动升级现用库。

不要对已有业务库手工执行 `clean-demo-rehab-data.sql` 或 `internal-hardening.sql`；这两个脚本只用于
全新内部部署初始化。

## 六、日常健康检查

```bash
script/rehab/internal_release_regression.sh

docker compose --env-file deploy/internal/.env \
  -f deploy/internal/docker-compose.yml ps
docker compose --env-file deploy/internal/.env \
  -f deploy/internal/docker-compose.yml logs --since=30m server
```

只读发布回归会执行：部署预检、数据库结构/数据完整性、迁移账本、HTTPS/安全头/鉴权、生产依赖审计
和前端高风险依赖产物扫描。数据库门禁要求 34 张康复表、41 个核心外键、InnoDB、utf8mb4、
租户字段与索引正确，且无重复业务编号、孤儿关系、跨租户关系、AI 启用记录、未交付模块菜单、
启用的非登录 OAuth2 客户端或弱演示 secret。

## 七、附件

- 允许：`pdf`、`jpg`、`jpeg`、`png`、`webp`、`heic`、`doc`、`docx`、`xls`、`xlsx`、`csv`、`txt`
- 单文件最大 16 MB
- Nginx 请求上限 32 MB，用于 multipart 开销
- 文件名会去除路径和控制字符并限制长度，失败上传会清理残留文件

数据库与附件必须作为同一恢复点成对备份。

### 智能动作评估（可选组件）

完整说明（官方对齐、安全、测试、临床验证计划）见 `docs/motion-assessment/`。

动作评估模块（菜单“康复管理 → 动作评估”，迁移 024）默认随 server 部署，但**分析引擎是可选服务**：
未启用时可以建档、上传、人工录入，但“开始处理”会以“引擎未配置”失败，不会伪造结果。

1. 在引擎仓库 `rehab-biomechanics-engine` 构建镜像：`docker build -t rehab-motion-engine:1.0.0 .`
2. `.env` 增加（令牌 ≥32 位随机串，不得复用其他密码，preflight 会校验）：
   ```
   MOTION_ENGINE_URL=http://motion-engine:8790
   MOTION_ENGINE_TOKEN=<openssl rand -hex 32>
   # 可选：由引擎直接拉取 OpenCap 会话（凭据只在引擎容器内）
   OPENCAP_API_TOKEN=
   # 可选：结果文件下载主机白名单（默认即 OpenCap 官方 S3 存储桶）
   OPENCAP_MEDIA_HOSTS=mc-mocap-video-storage.s3.amazonaws.com
   ```
   `OPENCAP_API_TOKEN` 是 OpenCap 账号的 API 令牌（与 opencap-processing `get_token()` 相同：向
   `https://api.opencap.ai/login/` 提交账号密码换取），只写入本机 `.env`，不要写入仓库或日志；
   账号密码本身不需要保存。模型文件与 `sessionMetadata.yaml` 位于会话的 neutral Trial，引擎下载时自动补齐。
3. 启动：`docker compose --env-file deploy/internal/.env -f deploy/internal/docker-compose.yml --profile motion up -d`
4. 引擎容器：只读根文件系统、`/tmp` tmpfs 512 MB、`cap_drop: ALL`、`no-new-privileges`、不映射宿主端口；
   除 `/internal/v1/health` 外所有接口需 Bearer 令牌。镜像 ENTRYPOINT 是研究 CLI，Compose 已覆盖为
   `python -m rehab_biomechanics.motion.service`。

5. **宿主机开了 fake-IP 代理（Shadowrocket/Clash 等）时**：容器里 `api.opencap.ai`、S3 域名会被解析到
   `198.18.0.0/15`，引擎的 SSRF 防护会返回 `UNSAFE_URL`。这是防护按设计生效，**不要放宽校验**；在本机
   Compose 覆盖文件里给 `motion-engine` 指定真实 DNS（如 `dns: [223.5.5.5, 1.1.1.1]`），或在代理中对这些域名直连。
6. 迁移 025（`rehab-motion-audit-columns-v1.sql`）把动作评估表的 `creator/updater` 改为可空：后台 worker 没有
   登录用户，MyBatis-Plus 自动填充会写 NULL。已执行 024 的库必须同时执行 025，否则处理任务会卡在“解析”。

上传限制（与附件一致，不单独放宽）：`.mot/.trc/视频` 单文件 16 MB、`.osim` 8 MB、`sessionMetadata.yaml`
256 KB，Nginx 请求 32 MB。前端“选择 OpenCap 文件夹”会按服务端策略自动筛选（跳过 pkl/vtp/OutputMedia/
图片/日志；未取得视频授权时跳过全部视频），并**逐个串行上传**，网络错误/5xx/429 自动重试 3 次。
如确需提高上限，必须同时修改三处并重新构建：Spring `spring.servlet.multipart.max-file-size/max-request-size`、
Nginx `client_max_body_size`、`MotionFileRules` 的对应单文件上限（`MAX_VIDEO_BYTES` 等），并同步
`yudao-module-rehab/src/test/resources/motion/upload-policy.json`（前后端一致性测试会检查）。

AI 解释默认关闭（`yudao.rehab.motion.ai-enabled=false`，Compose 同时强制 `OPENAI_ENABLE_AI_ANALYSIS=false`）。
关闭或失败时系统生成不含 AI 内容的模板草稿，评分、审核、签署、PDF 均不受影响；AI 永远不能修改分数。

## 八、备份、恢复和演练

```bash
# 创建 AES-256-CBC + PBKDF2-SHA256 加密备份，并签名校验清单
deploy/internal/backup.sh

# 只验证，不修改数据库；无 CONFIRM_RESTORE 时返回码为 2
deploy/internal/restore.sh backups/rehab-YYYYMMDD-HHMMSS

# 在完全独立的 Compose 项目进行破坏性恢复演练，结束后自动清理
deploy/internal/rehearse-restore.sh backups/rehab-YYYYMMDD-HHMMSS
```

生产恢复必须先安排停机窗口：

```bash
CONFIRM_RESTORE=RESTORE-REHAB-INTERNAL \
  deploy/internal/restore.sh backups/rehab-YYYYMMDD-HHMMSS
```

恢复脚本会先备份当前状态，然后恢复数据库和附件，最后运行冒烟测试。数据库迁移不假设可逆；
涉及结构变更的回滚必须恢复同一个加密备份目录。

建议每天备份，保留至少 7 个日备份和 4 个周备份。备份目录与 `backup.key` 必须存放在不同的
受控加密介质，至少每季度执行一次隔离恢复演练。

## 九、更新、停止与回滚

```bash
# 更新
deploy/internal/backup.sh
docker compose --env-file deploy/internal/.env \
  -f deploy/internal/docker-compose.yml up -d --build
script/rehab/internal_release_regression.sh

# 停止但保留所有数据卷
docker compose --env-file deploy/internal/.env \
  -f deploy/internal/docker-compose.yml stop
```

生产环境禁止执行 `docker compose down -v`，该命令会删除数据库、Redis、附件和日志卷。

## 十、上线人工门禁

自动化不能替代以下真实责任确认：

1. 安装成员设备 CA，确认浏览器无证书警告。
2. 修改初始管理员密码，为每位成员建立独立最小权限账号。
3. 在路由器确认没有公网端口转发；在 macOS 启用应用防火墙并复核可信局域网访问。
4. 将最新加密备份复制到部署机外，将 `backup.key` 单独保管。
5. 至少两名工作室成员完成真实设备核心流程验收。
6. 由业务负责人、发布负责人和备份保管人完成上线签字。
7. 发布负责人阅读并接受 `SECURITY_RISK_REGISTER.md` 中的 Java 8/Spring Boot 2 限定边界，
   将 JDK 17 / Spring Boot 3 迁移列入下一技术周期。

可直接使用 `deploy/internal/manual/` 中的表单，不得用自动测试结果代替人员姓名、日期和签字。

### 系统拥有者租户总览（迁移 030）

迁移 030 为系统租户的 `system_owner` / `super_admin` 提供跨租户运营指标接口
`GET /system/tenant/owner/overview`。该接口固定校验登录用户的系统租户身份和拥有者角色，
不会接受请求头伪造租户范围；启用前须先执行 030 并通过 `migrate.sh status` 校验清单与校验和。


**版本 039 的安全边界：** 031 迁移创建部门客户工作台 CRM 菜单 id9718；032 错误复用了相同 ID，覆盖了权限但没有更新父级、导航信息或两个既有 CRM 岗位授权。严禁直接将 id9718 的父级改为运动评估 9700，否则历史 CRM 成员可能获得独立运动学权限。039 在数据库单事务和严格校验下恢复原 CRM 菜单 id9718 的全部有效导航元数据及岗位关系，并用全新 id99718、type3、父级9700 单独设置 rehab:motion:workspace 权限。039 不给任何租户套餐或角色自动授予新按钮，临床审核不扩大。上线前必须在现行 C1 加密备份恢复副本上确认历史 031–038 的 SHA、CRM 原菜单/角色数据、039 新 ID 空闲状态和失败即停门禁，再由独立维护授权进行真实迁移；不允许把 QA 合成岗位授权复制到真实数据库。

**版本 040 的 test-only 增权边界（新增独立审批前不得对真实数据库运行）：** 官方 037 在引入全新 HEP 菜单 98900–98909 时自动给系统租户 1 的 `super_admin` 和 `rehab_therapist` 增加共 18 条角色菜单授权；该授予与受限于租户 162 的本地 `test` 试用授权不符。040 保留 037/038/039 的旧文件与摘要，在严格验证 037 确实生成相同的 18 条迁移授权、031 CRM 9718 原两条岗位关系与 039 工作区 99718 正常的前提下，只将租户 1 这 18 条菜单关系标记为软删除并留下 updater 审计标记。**严禁**在 037–040 尚未全部完成且验证通过之前将 Core、Owner 或 HEP 写入入口放回线上；如果 040 失败，数据库可能停在 037–039 并存在临时越权，此时必须维持维护隔离、禁止应用放行，另行评估恢复，不能简单切回旧应用继续接入用户。040 不对任何机构或试点套餐自动授予 HEP/运动学权限，正式 test 业务授权须另外按岗位审批。
