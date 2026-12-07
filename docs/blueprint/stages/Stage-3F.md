# Stage-3F — 修复阶段执行契约

## 需要老板准备

| 最迟何时 | 准备什么 | 用在哪一步 |
|---|---|---|
| 阶段联验前 | 产品侧给出接上引擎 Agent 列表、选择和官方重登的桌面开发版，能看岗位信箱、派单、草稿及老板事项。调度方备同源候选、上一健康版、可丢弃的世界和业务目录。 | 老板在桌面选 RAW 的 Agent 后开始真实干活。协调 378 已定操作入口。 |
| 联验的 30 分钟窗口 | 老板本人、Mac 和原生 Windows 开发实例，三家官方程序、可用的测试身份和既有双账号组合。Claude、agy 沿用本设备的官方登录，Codex 在 RawDesk 专用目录官方登录一次。本人操作确认与重登。 | 第 10 节重走原现场，核对原单、原会话、授权和换退版。调度先把两个版本、设备和样例备好。 |

产品取舍已有结论。研发建议沿用现有三项刹车和原号核对、显式放弃的控制入口。厂商没有给出送达、身份或余额证据时，界面显示已知步骤和未知项。到 F 仍缺桌面或本人窗口时，调度记清待验场景和版本，阶段保留待验。

## 1. Authority

产品以产品主管工作树 `~/rawdesk/docs/product/{Product-Definition.md,Product-Atoms.md,引擎原则.md}` 和 `~/rawdesk/对齐记录.md` 的最新定稿为准。Atom-127 定名「世界」，Atom-128 定工作配置与官方登录。平台提供工具，岗位决定如何工作。同一世界按产品既定可见性读记录。预算、隐私与凭据、不可逆动作是三个刹车。老板有权看原始证据和接管。工程依照架构目录的事务、身份、托管、兼容与验证约定。施工须知 17–19 约束每一个 Task 的老接口、无参调用、邻接用例和正式启动参数。[架构入口](../../architecture/README.md) · [工程规范](../../architecture/ENGINEERING_STANDARDS.md) · [Stage-3 契约](../../architecture/stages/Stage-3.md)

施工起点为 `184d375`。第 6 节和账本保留 `f9093e7` 的诊断行号，i17 结论更新至协调 391。用 `git diff --name-status -M --diff-filter=R 1eada77 184d375` 对照 16 个改名路径，再用 `git show 184d375:<新路径>` 读取施工版本。过程证据留任务目录。[缺陷账本](Stage-3F-缺陷账本.md)

## 2. Objective

老板在桌面选好 Agent 后，RAW 能建业务，跨范围派给 PM，PM 能叫 Worker 干活，交货能沿原单回到老板。老板能在说话、等待、恢复、重登和换版过程中看到究竟走到了哪一步。合入时能发现曾经漏到现场的问题，包括稳定复现的性能倒退。每天分别看新增、同根再现、修后复发和核心链的真实成功次数。

## 3. Entry State

1. **施工起点。** i17 已由 `1eada77` 合入，含 015→016 迁移、岗位任命、官方登录去向和与 ichain 的联调。`184d375` 完成 Atom-127 的世界改名，旧开发与测试数据已作废。当前工作树由 `016667f` 合入该起点。第一波直接从 `184d375` 派工。新旧混跑取世界命名后的健康发布作为参照。i17 的两条末审遗留由 F04 处理。
2. **从现状接。** 已有世界唯一写线程、命令回执、按岗逐信的投递水位、原号对账、遗留绑定和提醒迁移、驱动检查点、三家流式适配、只读重放、失联放弃和 13 文件 B 常跑集。`slice-ichain/chain.test.ts` 已走真实引擎、树代理、SDK 与模拟厂商。F 欠桌面和真实账号证据。#3、#14 的最近参考机读数为 256 ms、66 ms。真机原问题仍需重走。
3. **来源边界。** 早期部分审查原件和时间已丢，账本给出可辨认条数、缺号、未证实状态及各条定位。没有根因或效果证据的记录进入对应 Task 复现。同一故障已获修复时只补缺少的常跑断言或真实重跑。

## 4. Target State

| 能力 | 退出时可核对的事实 |
|---|---|
| 岗位任命与开工 | 同一岗位不传范围的查询、开轮、恢复、派工和提醒指向同一个任命及版本。显式指定范围能准确查空。一项工作从开始到结算始终属于原世界、业务和原单。 |
| 等待与接管 | 对每个在途原号能查持有者、最后一项证据和下一种合法动作。剪断任一已登记等待的触发源，重启或一次只读核对能推进有证据的项。结果未知仍可见、可接管，其他独立工作可继续。 |
| 会话接续与工具 | 显示方式变化允许原会话继续。执行身份或授权语义变化有明确拒绝和处置证据。旧进程没有新轮权限，原不可逆动作的执行次数至多一次。 |
| 消息、交货和显示 | 岗位可读自己收发的正文，送达、消费、已提交的发言和暂存草稿各有证据。收件、成果、金额按原号只入账一次。重连后能读回原水位。 |
| 合入与真实使用 | 每个可辨认的现场项有唯一登记和固定断言。零选中、静默跳过、丢失旧断言均可在门槛发现。两项速度有阈值和全样本。F 留下三家真实运行与人可看懂的交货结果。 |

## 5. Scope

四个 Slice 覆盖开源引擎、守护/驱动、契约/领域、公开 CLI/MCP 接口、原生安装边界及验证。闭源桌面由产品侧接上既有公开接口并参与 F。保留现有产品约定，包括桌面预算单改、设置一次保存的人机确认差别，以及老板收件箱只收 Agent 发起的卡。兼容方向、所有权、恢复顺序、测速取样是本阶段的工程决定。不引入 Agent 行为规则、运行上限、熔断、程序化隔离、新外部服务或依赖。遗留记录的原业务范围、预算、凭据与审计仍以原记录为准。

## 6. Traceability

本节原始诊断按 `f9093e7` 定位。名称按第 1 节的 Git 改名清单对照，i17 合入补证另列。

| 根因及判定 | `f9093e7` 核查、修正与证据 | 收口责任 |
|---|---|---|
| 等待与恢复 · 架构 | `apps/engine/src/execution/prepare-round.ts:81` 已检查安全保留边界，`:173` 写待复查。`account-recovery.ts:38,330` 要原会话和同一任命才能解开，`account-probes.ts:14,74` 的在途探测随进程消失。`runtime/final-collection.ts:133` 接归档，`memory/consume-final.ts:288` 区分缺段和读失败。`execution/peer-mail.ts:185,234,309` 已能按原号查证和逐信停发。各处已有局部出口，缺的是每种持久等待和重启、晚到及人为处置的一致对应。PM 的现场等待另有任命根因。见 K048a、K056、K195a/d、K214、K300c、R-s3-overall-03、U19b。 | F05、F07 |
| 岗位任命与登录 · 架构 | `execution/account-config.ts:40,96,117,134` 读旧档、登记项与执行参数。`packages/domains/occupancy/src/accounts.ts:91` 是范围绑定。`packages/command-runtime/src/organization-commands.ts:32,44` 记录旧式继承。`execution/role-agent.ts:19` 按岗位归属回查，`agent-commands.ts:48,63` 另做了一遍。`placement.ts:59`、`round-config.ts:25` 依赖其结果。i17 已合入的 `016-role-agents.sql:3,14,23,30` 将旧写入投影为任命和登录去向。登录、额度只说明可用性。原轮快照证明当时实际使用者。五种输入承担不同职责。见 U07a、U11、U17、U19b、U20、R-ichain-r1-01/02/04、R-ichain-r2-02、R-i17-r1-02、R-i10-r1-02。 | F04、F05 |
| 接续、版本与契约 · 架构 | `apps/driver-host/src/claude-host.ts:210` 对程序、目录、模型、认证方式及 `launch.args` 求摘要。`packages/driver-claude/src/sdk.ts:150,167` 只采集特定的设置参数，流式开关已从证据参数剔除。`apps/supervisor/src/runtime/session-version.ts:310` 还核实际程序、驱动、账号、执行环境等。i16、i17 先后把展示/未验证开关写进旧兼容身份证据。固定持钥服务另有旧取消返回、单项签注与可加字段的兼容问题。见 R-i16-r1-01、R-i17-r1-01、R-i13-r2-01/02/03、K100。 | F02、F06、F09 |
| 改一处牵动多处 · 架构 | 以 12-04 00:00 洛杉矶时间起算，沿基线可达的非合并提交，`apps/engine/src/main.ts` 32 次、`execution/prepare-round.ts` 18 次、`apps/engine/src/server.ts` 13 次、`apps/engine/src/mcp/server.ts` 6 次、`apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts` 10 次。入口已有组装，`main.ts:82,105` 与 `server.ts:83,243` 仍会因无关业务登记/编排同改。协调 362、377、382/384 记录 ichain 三次冲突。`packages/contracts/schema/organization.json:145` 已去掉对 harness 的反引。同机 234→381→256 ms，不能归为数据库变慢。见 H362、K057、R-ichain-r2-01。 | F01、F02、F10、F11 |
| 测试与门槛 · 测试体系设计，夹具失真属施工质量 | `scripts/test.mjs:90` 的按改动选测排除 `.slice.test.ts`，`scripts/test-common.mjs:1` 有固定集，包含 SQLite 故障重放。切片已接正式树代理、真 SDK 和三家脱敏协议样本。部分样本为缩小构造，近期本机验收缺真实账号闭环。12-04 四轮夹具盖住真实终态、连接代次、接手和单停。i14 测速见 `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts:5`。两项都未强制进 B。见 K195b、K201a、K201j、K203a、K205、K209a、Ggit1、Gfault、Gspeed。 | F03、F10、F11、F12 |
| 消息与事务 · 架构边界，局部映射属施工质量 | `packages/command-runtime/src/assignment-commands.ts:160,233` 固定实际收件岗位。`apps/engine/src/execution/peer-mail.ts:234` 区分握手前后。`packages/domains/owner-inbox/src/system-messages.ts:44` 与 `015-system-messages.sql:78` 的双写曾在同一事务冲突。外部成果、原命令和回执必须在唯一写者处关联。见 U19a、K296b、K298a、K300a、R-i10-r1-02。 | F04、F07 |
| 授权与身份 · 权威边界属架构，处理器漏校验属施工质量 | `execution/peer-approval.ts:60`、`runtime/device-routes.ts:28`、`packages/system-integrations/src/native-owner/settings-review.ts:124`。撤配对、原轮终止与旧宿主迟到时，以原调用与当下授权共同判定。见 K204b、K300b、R-s3-overall-04、R-s3-19-0049-02、R-i13-r1-02。 | F06、F07、F09 |
| 投影与控制入口 · 架构边界与施工质量 | `apps/engine/src/mcp/tool-schema.ts:145`、`runtime/company-views.ts:125`、`runtime/round-updates.ts:117`、`packages/command-runtime/src/inbox-commands.ts:365`。错误定位、发起者、订阅水位和草稿曾按不同来源推断。见 U04a/b、U05、U07c、U09～U11、U15、U18、Gi10、R-i16-r1-02。 | F07、F08 |
| 厂商协议 · 施工质量 | `packages/driver-claude/src/events.ts:212`、`apps/driver-host/src/vendor-adapter.ts:119,171` 和 `vendor-session.ts:137` 的消费、段落终态和批准顺序各需该厂商证据。见 U12、U16、K195a/b、R-s3-19-01、R-i16-r1-03。 | F06、F08、F10 |
| 平台与安装 · 施工质量 | `scripts/package-macos.mjs` 的桌面组装、`RawDeskUpdater/main.swift` 的发布封存、`key-agent/install.sh` 的续装，以及 `apps/supervisor/src/inventory.ts:106` 的候选目录属于不同系统边界。见 U01、U02、U06a/c、U07b、G22、R-s3-overall-08～17。 | F09、F10 |
| 性能与资源 · 契约依赖属架构，重复计算和竞争属施工质量 | `scripts/gen-contracts.mjs` 生成校验器，`apps/engine/src/server.ts:152,358` 管首读，`apps/engine/src/execution/open-round.ts:113`、树代理时间戳贯穿热交接。归档和写队列不能互等。见 U03、U14、K189、K208a、K214、R-i14-r1-02/03、R-ichain-r2-01。 | F01、F02、F05、F11 |

**逐行派工规则。** 调度方按主类别派工。等待归 F05、任命 F04、兼容 F06、模块边界 F01、测试 F10、投影 F08、平台 F09、授权与消息 F07、厂商 F08、性能 F11。契约反引转 F02，门槛缺编号转 F03，原生本人确认转 F09。每个作者领本类全部行，先核极高、很高、架构警报及真实卡死。对已合入项复用其回归。对在修项核合入提交。未修项按第 9 节写面复现。早期原文缺失、状态不确定的项先只读比对源码、已有断言和合入证据。能证实的更新账本，其余保留具体缺证理由。若证实现行缺陷且修复涉及任务写面外的文件，列明原输入、实际路径和责任人，按第 11 节 BLOCKED 申请独占写窗。F12 核对每行的归属与处置。

## 7. Slices

| Slice | 交付给下游的东西 | Task | 收口场景 |
|---|---|---|---|
| 1 接口和写入责任 | 小的组装入口、有方向的契约依赖、旧版仍可调用的端口 | F01、F02 | 同一旧请求在拆分前后得到同样的回执与副作用，旧读者读新写者。 |
| 2 任命、开轮、恢复与接续 | 唯一任命解析、每种等待的证据和出口、三家会话兼容判据 | F04、F05、F06 | 同岗不同范围的来信在重启、重登、换版后沿原号继续。 |
| 3 派单、可见性和系统边界 | 岗位信箱、原单交货、轮内推送与本人确认、可恢复安装 | F07、F08、F09 | 从岗位 MCP 建业务到交货，断开一次订阅并核对老板看见的内容。 |
| 4 测试体系 | 常跑现场回归集、真程序对齐、稳定测速和每日账本 | F03、F10、F11、F12 | 用无关包改动验证门槛仍完整运行，随后在 F 重走真实现场。F03 提前开工，各片自第一波起使用登记机制。 |

## 8. Execution Graph

起点 `184d375`。同波可并行，前置为直接依赖。关键写权、公共接口、跨版接续交 Astra max。各单首审由 Neon 承担，调度方核实合入证据。

| 波次 | Task | Slice | 前置 Task | 关键度 | 建议作者 | 审查 | 交付内容 |
|---|---|---|---|---|---|---|---|
| 1 | F01 | 1 | — | Critical | Astra max | Neon | 引擎装配与原号端口 |
| 1 | F02 | 1 | — | Critical | Astra max | Neon | 契约与驱动声明形状 |
| 1 | F03 | 4 | — | 常规 | Astra high | Neon | 分状态登记、测速调用约定 |
| 2 | F04 | 2 | F01/F02/F03 | Critical | Astra max | Neon | 岗位任命、登录、提醒 |
| 2 | F06 | 2 | F01/F02/F03 | Critical | Astra max | Neon | 驱动、守护和引擎的接续 |
| 2 | F09 | 3 | F02/F03 | 常规 | Sol high | Neon | 本人确认与安装 |
| 2 | F10 | 4 | F01/F03 | 常规 | Astra high | Neon | 公共夹具和 200 步回放 |
| 3 | F05 | 2 | F04/F06 | Critical | Astra max | Neon | 持久等待与恢复 |
| 3 | F07 | 3 | F01/F02/F04 | Critical | Astra max | Neon | 派单、交货与授权事务 |
| 3 | F11 | 4 | F01/F02/F03/F10 | 常规 | Astra high | Neon | 参考机快测与每片完整测速 |
| 4 | F08 | 3 | F04/F05/F06/F07 | 常规 | Astra high | Neon | 投影和老板事项 |
| 5 | F12 | 4 | F03/F05/F06/F07/F08/F09/F10/F11 | 常规 | Sol high | Neon | 核对全部回归与每日趋势 |

### 公共文件的唯一写入者

| 文件或文件组（以 `184d375` 为准，新建项已标注） | 唯一写入者及交接 |
|---|---|
| `apps/engine/src/{main,server}.ts`、`apps/engine/src/mcp/server.ts`、`runtime/{operation-groups,writer-commands}.ts`、`execution/prepare-round.ts` | 只给 F01。先保留所有既有导出、首写等待、身份传递及事务边界，把任命、恢复和投影交给所属模块。F04/F05/F07/F08 从已接通的模块写。如缺登记，退交 F01 单独合入一个短窗。 |
| `packages/contracts/schema/`、`packages/contracts/generated/`、`packages/contracts/src/agent-profile.ts`、契约出口及生成器 | F02 独占。冻结登录观察能力与接续证据的声明形状后，给 F04/F06 消费。整阶段只读 `packages/sqlite-store/migrations/`，含 015/016。确需新迁移按第 11 节 BLOCKED 指定写者、序号与混跑验证。 |
| 新建 `apps/engine/src/runtime/{world-runtime,mail-routes}.ts`、`apps/engine/src/execution/{round-preparation,round-admission,pending-recovery}.ts` | 第一波均由 F01 建。之后 world-runtime 由 F01 留管，F08 仅读其提交后通知。mail-routes 移交 F07，round-preparation 移交 F04，round-admission 移交 F05。pending-recovery 的原号登记和处置签名由 F01 冻结，F05/F07 各自登记所属域，仅 F01 可改签名。 |
| `scripts/test.mjs`、`scripts/test-common.mjs`、常跑清单格式、`scripts/test-field-regressions.mjs`、`docs/architecture/ENGINEERING_STANDARDS.md` | F03 建门槛和命名，F10 交测试与采样夹具，F11 交独立可调用脚本和测试，F12 在第 5 波独占收齐清单条目。F03 为每个 U 建独立条目，第 10 节列出的责任 Task 只接手自己的条目，随其用例回填状态。同一编号同一波只有一名写者。 |
| `apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`、该目录共用模拟进程和树夹具 | 只给 F10。F10 同时负责 `apps/engine/test/stage-3/slice-8/remote-replay.slice.test.ts`、`packages/sqlite-store/test/task-2/fault-replay.test.ts`，定位证明需要时独占 `packages/sqlite-store/src/world-db.ts` 的迁移扫描优化。先保留旧导出和调用方式，再引出可供 F11 使用的薄入口。其他 Task 在独立目录增加样例。 |
| `apps/engine/src/execution/{role-agent,account-config,agent-commands,placement,round-config,round-preparation}.ts`、`apps/{supervisor,driver-host}/src/account-probe.ts`、`packages/command-runtime/src/organization-commands.ts` | F04 独占（round-preparation 由 F01 交入），交付任命快照、原身份读取和冷探测结果。 |
| `apps/engine/src/execution/account-recovery.ts` | 第二波 F04 独占任命、官方观察及撤提醒。两处 account-probe.ts 与三家新建的 login-observation.ts 归 F04。接口与用例通过后，第三波移交 F05 接等待出口。F04 的观察合并语义留原断言。 |
| `execution/account-probes.ts`、`runtime/final-collection.ts`、`memory/consume-final.ts` | F05 独占。提交后以原身份通知 F08。 |
| `execution/peer-mail.ts`、`packages/command-runtime/src/{assignment-commands,peer-outbox,peer-inbox}.ts`、审批及设备撤权事务 | F07 独占。F01 固定原号处置接口，F05 和 F07 分别处理开轮与投递。 |
| `apps/driver-host/src/{claude-host,vendor-session}.ts`、三家启动与检查点、`apps/supervisor/src/runtime/session-version.ts`、`apps/supervisor/src/version-resume.ts`、`apps/engine/src/execution/round-boundary.ts` | F06 独占。F08 用驱动事件和 `vendor-adapter.ts` 做输出适配。若须改同一宿主文件，回交 F06。 |
| `runtime/{world-views,readers,round-updates}.ts`、`execution/round-activity.ts`、`mcp/tool-schema.ts`、读侧 SQL 与 `command-runtime/src/inbox-commands.ts` | F08 独占。F07 交消息与审批的数据接口。F08 保持持久水位与权限读快照一致。 |
| `packages/system-integrations` 本人/发布代码、原生安装器、`scripts/package-{macos,target}.mjs`、`scripts/build-owner-proof.mjs` | F09 独占。F10 的 Git/平台夹具和 F11 的计时只写测试及独立验证工具。 |
| 两项测速夹具、测试阶段的负载控制、阶段账本 | F11 独占 `slice-i14/performance*` 与新测速入口。F12 独占本账本的阶段结论和每日汇总定义。架构定稿按第 9 节分文件写。锁文件无计划改动。 |

合入顺序由调度方掌握。同一文件跨波也须交回其表定作者，写完再交下游。合并冲突核对双方语义，契约从源重生，重跑两侧原用例及两项测速。施工者不自行合并集成分支。

## 9. Tasks

各 Task 写面包含第 10 节分给该 Task 的具体短断言、D 用例及其登记条目。每张施工单带账本编号、施工基线 `184d375`、下列写面及相邻调用方。A 层证明进所属包 `test/stage-3/task-3f-<号>/`。进程场景进 `test/slice-3f-<号>/*.slice.test.ts`。测试用例引用现场编号，可共享启动夹具，各有独立的失败条件。已有对应断言直接登记。中央格式由 F03 冻结。每个 U 编号在 fixtures/field-regressions 下只有一个同名 JSON。责任 Task 接手该文件，F12 在第五波统一收口。每个现场项先保留脱敏的原操作与证据，在最后可复现版本或最小历史输入上执行同一断言得红，再在候选上得绿。不能复现的逐条留待核实。旧测试报错先修新实现。确需改变已发布行为或守着它的老断言，按第 11 节交调度方裁定。正式参数及对外能力说明须有沙箱实跑证据。

### Task-F01 — 拆开引擎入口与开轮的公共写面

Slice 1 · Critical · Astra max · Neon 首审。

- **目标**　让新增一个读口、恢复条件或岗位选项只改负责该行为的模块。解决 H362、K057。
- **写面**　`apps/engine/src/{main,server}.ts`、`mcp/server.ts`、`runtime/{operation-groups,writer-commands,writer-config}.ts`、`execution/prepare-round.ts`。在 `runtime/` 新建 `world-runtime.ts`、`mail-routes.ts`，在 `execution/` 新建 `round-admission.ts`、`round-preparation.ts`。另建 `apps/engine/src/execution/pending-recovery.ts`，只定义内部原号登记与处置端口。架构分工写入 `docs/architecture/PROJECT_STRUCTURE.md`。独占表内入口。
- **动作**　按真实调用提取世界打开/重开、首读等待、信箱命令注册和单次开轮编排。保留 `startEngine`、已有公开导出和原事务。给开轮模块一个任命读取位置、一个待核对位置，保留既有发布/订阅端口。冻结开轮与投递公用的登记输入（世界、域、原号、原身份/代次、已有证据及版本）和只读核对结果（已收、明确未发、仍未知、可按原操作处置）。各域自己提交带版本的决定。未知不得触发外部重发。F05/F07 只实现各自域适配器，无须相互调用未合入的实现。双方按原方法、参数、调用线程、回执、首次就绪和关闭顺序签收。MCP 只认证、校验、排队，已有工具说明辨别器继续工作。以一封普通岗位来信演练增加读口所需的文件清单。
- **本地证明与完成标志**　旧请求无可选参数、重试首装时同时五读、重复命令、读线程创建失败后恢复、岗位 MCP 默认派单各核相同回执或结构化失败。用两套最小域适配器分别编译并执行同一端口，重复回报只结算原号一次，未知不发起第二次外部动作。在 F05/F07 开工前交付类型、用例与导入位置。用既有 i14 首读片和 ichain 链证明提取前后没有改变副作用。F04～F08 可依第 8 节独立修改所属模块。
- **依赖**　冻结基线。

### Task-F02 — 固定契约依赖方向及新旧协商

Slice 1 · Critical · Astra max · Neon 首审。

- **目标**　阻止组织字段扯进整套执行校验器，给后续接续语义一个对旧读者安全的表示。解决 R-ichain-r2-01、K100、R-i13-r2-03。
- **写面**　`packages/contracts/{schema,src,generated}/`、该包现有导出、`scripts/gen-contracts.mjs` 和新增契约依赖/混跑用例、`fixtures/upgrades/` 的无认证历史样本。含 `packages/contracts/src/agent-profile.ts`。F02 冻结登录观察能力声明，交 F04/F06 并行消费。已发布迁移只读，新增迁移走 BLOCKED。
- **动作**　导出每组实际可达的 schema 与惰性编译入口，只在用到时加载。登录探测结果声明随已支持的证据返回，保留旧输入字段及缺省行为。组织层的任命输入引用较低层共享值或复用已有小类型。把旧严格读者、未知可选项、旧写者再写、新旧对端能力协商冻结成样本。为 F06 冻结可选、带版本的接续证据，并在既有契约包导出新旧证据的纯比较函数，连同旧摘要测试向量交守护与引擎复用。已有私有声明足够时沿用。只有对端声明支持才发送新增的严格字段。旧处理者遇见会改变语义的新输入应明确拒绝。
- **本地证明与完成标志**　组织层回指执行层的最小变更能使依赖用例失败。修正后再生成无差异，建世界五读的闭包恢复基线，导出仍可独立加载。旧读新写、新读旧写、退回旧写者各验证一次。旧接口和断言原样通过。把闭包大小、测速与签收版本交 F06/F11。
- **依赖**　冻结基线。

### Task-F03 — 把现场编号接入每次门槛

Slice 4 · 常规 · Astra high · Neon 首审。

- **目标**　给 29 个现场编号逐项建档。第一波硬拦已具备短断言的项，公布其余项的责任人。覆盖 Greg，并为 Gspeed 冻结调用方式。
- **写面**　`scripts/{test,test-common}.mjs`、新建 `scripts/test-field-regressions.mjs`、`fixtures/field-regressions/` 和对应门槛脚本测试、`docs/architecture/ENGINEERING_STANDARDS.md` 的执行说明。
- **动作**　每项登记 U 编号、原操作、状态、责任 Task、B 路径和用例名、D 场景、F 证据与适用版本。三态按第 10 节逐行初始化。enforced 每次 B 执行，失败、跳过、零断言或定位失效均报编号并阻止合入。pendingOwner 每次列出缺口和责任 Task，普通并行单可交付。责任单须交旧版红、新版绿及短断言，随该单原子升为 enforced。externalProductPending 单列产品负责人、公开边界用例和外仓证据，边界已具备时每次 B 检查，产品侧结果保持待验。禁止把 enforced 降级掩盖失败。新发现先登记再转态。F03 建好一号一文件的 29 个条目。后续作者仅更新自己认领的原文件，每个条目的更改与用例在同一提交。中央索引与运行器由 F03 留管至 F12。
- **本地证明与完成标志**　用同一份清单跑仅改文档、无关包和返工的选择。对 enforced 故意删路径、改名、植入失败、零选中和跳过，每项都应报编号。另证未到责任窗口的 pendingOwner 单列、责任单留缺则失败、外部未回证显示待验。F03 在自己的测试目录用受控耗时和样本 JSON 核对下述测速协议、各段预算与退出码，不需要尚未交付的 F11 实现。
- **依赖**　冻结基线。

**F03 与 F11 的测速约定。** F03 的 B 入口向 `node scripts/test-3f-performance.mjs` 传 `--mode quick|confirm|slice --revision <sha> --artifact <候选路径> --output <json>`。confirm 另传 `--reference <健康产物路径>`。F11 交付前调度清单显式标记 pendingOwner F11，第一波用测试替身核验协议。F11 随该单提交脚本、自己的激活条目及实际捕获的 JSON，启用后缺脚本、缺结果或版本不符直接失败。输出含模式、提交、平台/机号、产物摘要、每批冷值和热样本、事件完整性、P50/P99/最大、用时与状态。退出码 0 为有效通过，1 为确认超标或证据错误，2 为快测需复核或对照环境失准。2 保留候选待判及原读数，单独安排复核，不作绿色。每片 C/D 收口由调度方调 slice，与 B 共用输出格式。

### Task-F04 — 统一岗位任命与官方登录状态的读取

Slice 2 · Critical · Astra max · Neon 首审。

- **目标**　消除「列表有、开工找不到」及旧提醒挂着，支持 RAW、业务岗位、新岗位和临时 Worker。覆盖 U07a、U11、U17、U19b、U20 及两轮 ichain。
- **写面**　`apps/engine/src/execution/{role-agent,account-config,agent-commands,placement,round-config,account-recovery,round-preparation}.ts`，最后一项由 F01 移交。`apps/supervisor/src/{agent-inventory,agent-discovery,account-probe}.ts`、`apps/driver-host/src/account-probe.ts`、`packages/command-runtime/src/{organization-commands,account-commands}.ts`、`packages/domains/occupancy/src/{accounts,account-status}.ts`、`packages/domains/owner-inbox/src/system-messages.ts`、`docs/architecture/EXTERNAL_SERVICES.md`。登录观察声明形状由 F02 定稿，F04 在 `packages/driver-{claude,codex,agy}/src/login-observation.ts` 新建各自的登录观察声明，各包 package.json 只加对应子路径导出。两处 account-probe.ts 读取声明并随探测结果传递，F02 先冻结可选字段及旧探测结果的读取语义。F06 独占接续声明文件。迁移窗口见第 8 节。
- **动作**　复用 i17 任命与登录去向，返回实际命中的范围、显式/继承/旧式来源、版本和执行设备。省略范围先取当前有效任命，符合既有回查条件再找岗位归属。显式 scope 精确查该处。历史开轮用冻结快照。建岗/派 Worker 时同事务写继承。保留旧调用写入、行域与预算引用。让列表、开轮、放置、重新查找、恢复均消费这一结果。官方观察按同一登录主体、代次、时间和已知字段合并。额度耗尽与失登可分别恢复，身份不明保留未知。每条状态变化只有一个写者，提醒按同一岗位、原因、工作范围和原版本撤销一次，提交后才通知。将 discoveryObservation 中按 agy/Claude 名字判断的两项信任语义移到驱动声明，缺声明时保留未知。冷探测、活轮观察和重新登录走同一声明。F04 冻结原快照核查接口与测试后，把 account-recovery.ts 交 F05。
- **本地证明与完成标志**　无参/显式查询 × 世界来信/业务任命 × 旧档/016。另测新岗位/Worker 继承、冷查找/重登、额度单独恢复、同时绑岗和撤提醒、迟到观察与两身份同厂商。真实 SQLite 演练旧写→016→旧命令、新写→旧读，原轮/预算/授权和目录仍属原工作。清单断言核对查出的任命与真正开轮相同，未配置时公开原因可见。按 R-i17-r2-01、R-i17-r2-02 先复现，再用同一输入验证。活轮上报后保持登录徽标与证据一致，Windows 同一旧配置路径的大小写与尾斜杠变体只识别为一个登录。
- **依赖**　F01、F02、F03。

### Task-F05 — 给持久等待补齐原号核对和退出

Slice 2 · Critical · Astra max · Neon 首审。

- **目标**　进程提前退出、守护重启、换代或回执晚到后，原工作有可验证的去向。覆盖 K048a、K056、K195d、K214、K300c 与 U19b 的恢复边界。
- **写面**　`apps/engine/src/execution/{account-recovery,account-probes,wake,schedule,round-admission}.ts`、`runtime/final-collection.ts`、`execution/reconnect-actions.ts`、`memory/consume-final.ts`。消费 F01 已冻结的 `execution/pending-recovery.ts`，等待域在本 Task 的模块内登记。account-recovery.ts 由 F04 交入。用例归 F05。`round-admission.ts` 由 F01 拆出后移交。
- **动作**　逐域登记已有待定行的原号、归属、事务内证据、外部观察、触发事件、可证明的终态和原有控制动作。开机、换代、观察提交、老板来信/接管触发同一个按原号重读的调度入口。保留、安全未发、对端已收、已结束、结果未知分别收束。用原行版本和代次保护提交。未知外部动作只能只读查原号或按既有语义显式放弃。迟到证据只补原账。未取得原身份不得重开有副作用的轮。归档有坏段保留缺口及连续水位，其他可独立读取的记录可推进。技术读错由读端恢复，不能把整段标成已归档或已丢失。每个可见等待能说明谁能做什么。
- **本地证明与完成标志**　按域用同一张用例表覆盖开轮失败、宿主退出、探测进程消失、守护重启、常驻子项、老板来信、迟到回执，每例一个断点。旧版本少字段、同一事件两次、两路同时恢复各验证一次。检查原消息/原预留/原轮、水位、无新执行和邻岗仍可前进。重启后的持久行无需等下一封无关邮件才能核对。
- **依赖**　F04、F06。

### Task-F06 — 由驱动声明原会话的接续条件

Slice 2 · Critical · Astra max · Neon 首审。

- **目标**　展示变化不破坏原轮，执行身份或审批语义变化不会冒充原会话。覆盖 R-i16-r1-01、R-i17-r1-01、K101a、K204a/b。
- **写面**　`apps/driver-host/src/{claude-host,vendor-session,checkpoint}.ts`、三家 `packages/driver-{claude,codex,agy}/src/` 的启动、能力声明与接续部分、`apps/supervisor/src/{runtime/session-version,driver-declaration,version-host}.ts`。另含 `apps/engine/src/execution/round-boundary.ts`、`apps/supervisor/src/version-resume.ts`。架构语义记 `docs/architecture/stages/Stage-2.md` 的接续小节。
- **动作**　引擎 verifiedResume 与守护 session-version 使用共享的版本化兼容判据。version-resume 的 legacySettings 摘要识别和 round-boundary 的观察/接回/重开校验逐点对齐。对同一连接的真实身份、授权和代次仍须严格相等。每家驱动区分执行语义（程序/版本、实际设备/身份、配置根、模型、有效工具与审批路径等）和显示/传输方式。驱动产出可检验的版本化证据，守护继续核实原树、原会话、代次、检查点与持有者。旧边界保留旧摘要算法和字节，双方有声明才使用新证据。语义不同、未验证或身份不明时沿既有保留/待核路径办理。Claude 流式开关的实参仍能生效。不借放宽摘要或增加未经实跑的开关解决接续。
- **本地证明与完成标志**　用同一组旧/新证据逐个调用守护准备、守护判定和引擎 verifiedResume 的公开上游，要求三处给出一致的接受或拒绝，再走端到端接回。同一原树在「旧启→新接→旧版接回」「新启→旧接」「新→新仅改显示」下记录会话号、消费号、审批回调和元数据。另逐项改变身份、模型、工作配置或授权证明必须按既有语义拒绝/交接。三家用真树代理、真实可用 SDK 加协议夹具。无法在免登录环境证明的启动方式只登记待实测。原 i16 退版测试及上代固定样本照跑。
- **依赖**　F01、F02、F03。

### Task-F07 — 使派单、交货、授权决定都有同一笔权威提交

Slice 3 · Critical · Astra max · Neon 首审。

- **目标**　PM 能在自己的信箱看到派单，子单与原单各收一次成果。一封不确定的信或批准不会重复执行、堵住其他工作。覆盖 U19a、R-s3-overall-03～06、K296b、K300a/b。
- **写面**　`packages/command-runtime/src/{assignment-commands,peer-inbox,peer-outbox}.ts`、`packages/domains/{assignments,conversations}/src/` 中领取、投递与收件逻辑。`apps/engine/src/execution/{peer-mail,peer-mail-read,peer-delivery,peer-approval,approval-commands}.ts`、`runtime/device-routes.ts`。接收 F01 移交的 `apps/engine/src/runtime/mail-routes.ts`，用 F01 的 pending-recovery 端口登记投递域。与 F05 接同一原号处置契约，避免跨写者补账。
- **动作**　省略会话号时由实际发件/收件岗位解析专属会话。显式旧调用仍按契约返回。正文、点名、唤醒、派单/子单、版本和回执在世界写者的事务内相互引用。跨设备各写自己一笔、用稳定来源号核对。发出前失败可保留，可能已发时按原号只读查远端，旧对端查不了则保留未知并提供现有控制。单信冲突只影响该信。批准核对原调用身份、当前配对/授权与许可。撤权同时关在途放行，外部查询不占写事务。把已证实的原成果、预算预留和原号回执连回原单。
- **本地证明与完成标志**　无会话号、旧显式会话号、无范围、另业务岗位、跨设备、撤配对后迟到批准、对端拒收与断线丢回执分别验证。两次交同一原号只有一次效果。Mac 两实例按原句从 RAW 经 PM/Worker 交货，核岗位正文、领单号、原实物/回执、余额与老板收信。迟到上报和重启不唤醒无关会话。
- **依赖**　F01、F02、F04。

### Task-F08 — 用已提交事实推送岗位活动与老板事项

Slice 3 · 常规 · Astra high · Neon 首审。

- **目标**　解决发言重复、状态晚到、草稿截断、系统卡误投、MCP 错误提示误导。覆盖 U04a/b、U05、U07c/d/f、U08～U12、U15、U16、U18、Gi10。
- **写面**　引擎 `runtime/{world-views,readers,round-updates}.ts`、`execution/round-activity.ts`、`mcp/tool-schema.ts`。`packages/command-runtime/src/inbox-commands.ts`、`packages/domains/owner-inbox/src/notifications.ts`、`packages/sqlite-store/src/role-activity-read.ts`、`apps/driver-host/src/vendor-adapter.ts` 和三家驱动输出事件解析（F06 负责启动/接续）。
- **动作**　为排队、写入厂商、厂商确认、轮内活动和结算各取对应的证据。按原输入关联。正式发言用来源号区分回复、主动发信、活动。草稿用会话/轮/段关联，打断先保存厂商已说部分。重复通知、断线重连从同一提交水位读，按既定可见性过滤。系统报错、提醒、通知与 Agent 发起的卡按原因/发起者路由。MCP 按目标和输入变体解释校验错误，给岗位能执行的最小建业务样例。已有头像、群成员、通知与预算读写采用真实版本和时间。闭源界面复制问题以公开数据和产品仓固定断言交叉验。
- **本地证明与完成标志**　读写与订阅针对同一提交、新旧严格订阅者、断开后追平、草稿交错/中断、多段同文本、未发生与厂商未给、无参列表/可读范围逐一断言。让岗位 MCP 创建「Skill实验室」，非法字段定位到实际分支，合法请求成功且权限不变。三家按实际协议回执验证，说话只落一次。只拥有写入 stdin 证据时不能显示模型已消费。
- **依赖**　F04、F05、F06、F07。

### Task-F09 — 验证安装、跨平台入口与本人确认的旧调用

Slice 3 · 常规 · Sol high · Neon 首审。

- **目标**　覆盖 U01、U02、U06a/c、U07b/g、U13 与两轮 i13，保留发布、取消、重登及设置的实际语义。
- **写面**　`packages/system-integrations/{src/native-owner,src/darwin,native/owner,native/macos}/` 中设置审核、本人模块、安装/续装与更新器。`apps/supervisor/src/{inventory,runtime/first-install}.ts`、`apps/cli/src/owner-service.ts`、`scripts/{package-macos,package-target,build-owner-proof}.mjs`。`packages/command-runtime/src/owner-settings.ts` 和 `packages/domains/budget/src/limits.ts`。产品侧接线单交调度方。
- **动作**　复用同一挑战与原目标给三平台审核，冻结旧取消响应与 v1 单项设置签注。桌面单改预算沿现有约定，设置批量保存用一次本人确认。新字段仅由能处理的版本产生。以开源单仓、开发桌面装配、无桌面、重复首装/中断续做、原生程序及目标路径组成平台样本。旧账户和实例由官方入口处理。用户安装路径只做规定的安装/兼容检查，耗时研发实验留在工程门槛。产品仓验证界面变量生成和可读错误映射，回传锁定版本和固定用例名。
- **本地证明与完成标志**　临时实例、测试身份后端及本机可执行组件测试封存/续装、开发原生模块、正确/畸形/取消挑战、单项清上限、仅改一个设置。Windows、Linux 在可用的交叉编译和目标路径样本复核，Windows 原生运行进 F，Linux 实机按原阶段安排。无法在开源树还原的闭源故障在清单标记产品责任及产品门槛证据。
- **依赖**　F02、F03。

### Task-F10 — 让测试夹具遵守正式进程和协议，并归位重测试

Slice 4 · 常规 · Astra high · Neon 首审。

- **目标**　处理 K195b 等夹具失真、Ggit1～4、Gfault/Gfault2 和 G344。保住固定种子的全部 200 步故障与重试。
- **写面**　`apps/supervisor/test/stage-2/task-wire/` 的公共夹具、`fixtures/provider-streams/{claude,codex,agy}/`、三家的驱动协议测试，`apps/supervisor/test/stage-3/task-13/{git-transfer,git-clean-update}.test.ts`、`apps/engine/test/stage-3/task-13/workspaces.test.ts`、`packages/sqlite-store/test/task-2/fault-replay.test.ts`、`apps/engine/test/stage-3/slice-8/remote-replay.slice.test.ts` 及本 Task 新的局部/切片用例。计时定位到生产开库扫描后，窄写面含 `packages/sqlite-store/src/world-db.ts`。F03 提前把固定集登记口接好。
- **动作**　生产可用处使用编译的树代理、真实 SDK 和同样的解码器。记录厂商样本的来源、协议/程序版本、真实或合成、未知之处。从允许保存的脱敏记录提取成功/打断/取消/拒绝/断线终态。人工造的负例标明用途。夹具严格检查连接代次、对端身份、调用号、事件次序。正式程序会拒绝的样本夹具也拒绝。复用已编译夹具和进程就绪信号。把三份 Git 测试的真实建仓、进程、搬工作区部分移入 D。B 保留短小的版本、内容和冲突断言。固定种子 200 步随机故障重放始终在 B 常跑集，保留每次真实关闭重开、故障注入、事务、去重、事件/发件箱/回执核对。先在同机单跑及正常并行负载下复现并分段计时，记录重开次数、`openWorldDatabase` 扫迁移目录与校验、实际 I/O 的次数和用时，再决定如何加速。若重复扫描属主因，允许在 `packages/sqlite-store/src/world-db.ts` 优化同一不可变发布内迁移计划的复用，每次开库仍核对实际库版本、世界身份、迁移顺序及落盘设置，换发布不得沿用旧计划。只有测试准备重复才只改测试夹具。G344 的远端重放等待改为按原请求和连接代次观察进度，保留挂死保护及数据/重放断言。把 mailbox-proof.ts 的 delivery-timing 分支改用平台布局、平台厂商进程入口及数据库寻址，覆盖 Windows 路径。把可复用的轻量采样入口交给 F11。不得通过放宽规范完成任务。
- **本地证明与完成标志**　保存同命令、同输入的故障前后输出，区分 G344 在推进与确实停滞的反例。原故障种子重复执行 200 步，核完整回执与表计数，局部文件 ≤5 秒、常跑集合计 ≤20 秒。给三份 Git 用例的 B/D 搬迁对照。单跑、正常并行都保留读数。让三家夹具把打断/取消误报完成时红测，核真代理回收。对非 Darwin 平台具名验证路径和时间戳，通过所支持的本地进程证明取数。原生 Windows 交 F。需改 200 步、覆盖、层级或预算时按第 11 节 BLOCKED 交裁定。
- **依赖**　F01、F03。

### Task-F11 — 把首屏和发话时间纳入合入判定

Slice 4 · 常规 · Astra high · Neon 首审。

- **目标**　每次 B 能发现 234→381 ms 这类回归。能说明老板的时间花在引擎、厂商还是界面。覆盖 U03、U14、Gspeed。
- **写面**　`apps/supervisor/test/stage-3/slice-i14/performance{,.slice.test}.ts`、新增 `scripts/test-3f-performance.mjs` 及短测入口。`apps/engine/src/execution/open-round.ts`、`apps/tree-proxy/src/delivery_timing.rs` 仅可补缺失的既有分段计时。F01/F10 接好的装配通过函数调用复用。
- **动作**　实现 F03 冻结的 quick、confirm、slice 接口。F10 把 delivery-timing 的平台布局和模拟厂商入口交付后，F11 移除 performance.slice.test.ts 的 Darwin 单平台跳过条件。每个平台检查真实入口可执行，缺原生证据明确登记待验。参考机快测只用一批，一次全新世界创建及五读、一次明确预热后五次空闲常驻树交接。独占时隙 ≤15 秒。以原消息号关联引擎接收和树代理写完输入。冷读从 organization.create 接收到 firstWorldPage 的五个首次查询全部返回为止。单批冷值 >300 ms、热值 P50 >100 ms 或波动超过健康版本稳定区间进入复核。波动区间在启用前按同机健康样本冻结并随产物登记，不能用当次数据重定阈值。各批报告所有原值和分段，合法回执、五读、同号时间戳缺一即报证据错误。D 每片收口测三批，每批 1 冷 + 20 热。遇到快测超标或明显波动才在独立复核时隙测候选和健康版各三批，产物来自调度方先前通过门槛、同平台同配置的归档，按提交与摘要核对，B 内不编译第二份版本。单次 B 不等待全矩阵占机，待判的候选在复核返回前不得合入。
- **本地证明与完成标志**　快测跑实际两项业务，构造准确过线、明显退化、对照失准、缺证四类输出验证调用方。三批以三个冷值中位及各批热 P50 的中位对 300/100 ms 判定，报 P99、最大和全部失败。健康对照失准时保存两版结果，排队重校一次，持续失准报调度。快测和每片三批均取同一可核身份和时钟。用已知契约反引退化验证能挡合入。在核心包改动上量出 B 各段和总耗时。F 在原 Claude 常驻空闲岗位另核「引擎收到→厂商入队」100 ms。只有回显或缺入队证据时如实列待验。
- **依赖**　F01、F02、F03、F10。

### Task-F12 — 逐条验收、维护账本并出每日趋势

Slice 4 · 常规 · Sol high · Neon 首审。

- **目标**　给老板一份能区分新增、遗留、修后复发与真实工作完成率的记录，确保无现场项悬空。
- **写面**　`fixtures/field-regressions/` 最终清单、`scripts/test-field-regressions.mjs` 的覆盖核对、`docs/blueprint/stages/Stage-3F-缺陷账本.md`。仅本 Task 在本波改这些文件。真实运行证据留验收目录。
- **动作**　核对账本全部编号的归属、状态和本阶段处置。逐个 U 编号对账，含 #1～17 的拆项、产品端两项、RAW 原现场。每项登记原动作、最后复现版本、独立失败断言、修复提交、所属 B/D、F 场景及证据位置。一个长链可以验证多个编号，但每项要能单独制造旧错误、指出哪个断言失败。外仓故障锁定产品测试版本，B 调其可分发的定向测试/小型公开边界样本，产品侧原断言单列。只有边界样本时保留界面待验。每次合入、返工及 F 更新同一编号。每天按本地发现日和来源聚合，后补日期用实际发现日，未载单列。保留首次发现数、重复发现次数、确认修后再现数、仍开数量。核心四场景逐家列通过/尝试、失败步骤和最近成功版本。零次尝试列未测。审查量与现场漏出分别画趋势，附各期运行/任务数作分母。
- **本地证明与完成标志**　最终收口要求 pendingOwner 为零。选择只改文档和无关包各跑一次，全部 enforced 和两项外部边界断言必须实际执行。对 U07f/U07g 核产品仓锁定版本、用例名和结果，缺任一项就保留 externalProductPending，产品验收继续待验。齐证才转 enforced 并保留两侧结果。删除条目、用例改名、跳过、故意退回原缺陷均能在 B 指出责任项。恢复原状后核查账本总数、分布和去重可重算。调度归集四片 C/D 和 F，不用门槛用例通过数代替现场验收。
- **依赖**　F03、F05、F06、F07、F08、F09、F10、F11。

## 10. Verification

### 每次合入和每片收口

| 层级 | 执行与读数 |
|---|---|
| A / G | 施工者增量 `pnpm build`，运行改动相关用例，A ≤3 分钟。现场 issue 按 G ≤10 分钟跑修前失败、修后同一条通过和 B。并发/压力故障先在两棵树或单个 1 GiB 附件等对应缩小规模复现。单个局部文件 ≤5 秒，起进程文件 ≤30 秒。 |
| B | 每次交付/返工执行选测、原常跑集、现场清单及单独时隙的两项测速。入口为 `node scripts/test.mjs --built --changed <基线>`。总计 ≤2 分钟，快测只占一批。超标/波动在独立时隙复核，报告待判。报告选中与实际完成数、缺失断言及两项读数。 |
| C / D / E | 每片最后一次合入冷构建后 C 整仓 ≤5 分钟。D 只跑该片的正式调用链，以模拟厂商、本机真 SDK/树代理、至多两独立实例为主，合计 ≤8 分钟、每场景 ≤60 秒。E 每 Task ≤1 分钟定向核证。每片分配 2～4 个 Task，B ≤8、C ≤5、D ≤8、E ≤4，合计 ≤25 分钟。预算超出先拆夹具或合并重复准备。保留原断言和正常业务规模。构建单独计。 |
| F | 统一在已联验的同一提交，整仓与 `test:compat` 10 分钟、仅重跑有后续变更的 D 15 分钟、压力与背压 20 分钟、容量 10 分钟、老板在场的真实联验 30 分钟、余量 5 分钟，共 90 分钟。沿用 50 树/世界主机、20 树/低配执行机、单个 1 GiB 续传一次，三个场景分开。报 P99/最大/失败原因，正常规模的数据错丢、越权、控制失灵挡退出。 |

### B 层 120 秒预算

| 分段 | 上限 | 检查内容 |
|---|---:|---|
| 既有常跑集及静态检查 | 20 秒 | commonChecks 与 commonTests，保留固定种子 200 步。 |
| 按改动选测 | 60 秒 | 合并相同文件/用例的调用，保留每项结果。 |
| 已登记现场的 B 轻量断言 | 20 秒 | 只选精确用例，与前两段重复的只执行一次并回填编号。U03、U14 共用测速段的实测结果，耗时只计下一段。 |
| 两项单批快测 | 15 秒 | 固定参考机独立串行时隙，快测执行文件独立于多进程 Slice。 |
| 登记核对与汇总 | 5 秒 | 核选中数、实跑数、平台、版本与用时。 |
| **总计** | **120 秒** | F03 在核心包和仅文档两种改动实测。超预算先优化测试准备和重复运行。 |

多进程 `*.slice.test.ts` 的能力验证归 D，B 的现场清单只收短断言，实进程用例另列。C 仍按工程规范跑整仓。F11 交付后，每片 C/D 收口在参考机独立跑三批完整测速，计入 D 的 8 分钟。更早完成的 Task 可先合入，Slice 正式收口需补齐本片同一候选的全量读数。异常复核归单独的 G/复核窗口，保留 B 待判状态和开始/结束时间。

测速参考机按 F11 出全部分段。首屏计至五次读实际返回。100 ms 的自动阈值计至树代理写完输入。另给厂商确收可观测的实际耗时，未观测写未知。负载失准整批连基线保留。Windows 原生证明用开发实例，Linux 原生联验沿原阶段安排。开始每个进程证明用独立临时实例，结束核实仅本次 PID、套接字、目录全部回收。

### 原现场如何变成永久回归

B 列标「已有」时，从账本回归栏的具名文件选中本行对应的独立断言。F03 须核实执行到该断言。标「新增」时，责任 Task 在所属包的 `test/stage-3/task-3f-<号>/field.test.ts` 中用此 U 编号命名短用例。按 `184d375` 登记 16 条 enforced、11 条 pendingOwner 和 2 条 externalProductPending。F03 逐项留基线执行记录，状态不以文件后缀推定。下列 D 场景可共用一次启动，每项各自核对结果。

| D 组 | 实进程入口与责任人（对已有入口补齐所列断言） |
|---|---|
| 安装 | F09 新建 `packages/system-integrations/test/slice-3f-09/install.slice.test.ts`，用临时实例调用正式打包、安装或更新器。开发本人模块复用 `packages/system-integrations/test/slice-2/owner-proof-dev.slice.test.ts`，单项预算使用 `packages/system-integrations/test/stage-3/slice-i13/review.slice.test.ts`。U01 另跑已有 Swift XCTest。 |
| 登录 | F04 复用 `apps/engine/test/slice-i17/agents.slice.test.ts`，缺少的无参、失登和重登交界在同片补证。 |
| 派单 | F07 复用 `apps/supervisor/test/slice-ichain/chain.test.ts` 的真引擎、树代理、SDK 与受控厂商。该文件沿用旧的 .test.ts 后缀。F03 在 B 按实进程清单排除它，D 显式运行，保留 C 的整仓覆盖。 |
| 读侧 | F08 新建 `apps/engine/test/slice-3f-08/views.slice.test.ts`，从正式命令/订阅接口写入、重开并核提交水位。 |
| 厂商 | F08 复用 `apps/supervisor/test/slice-i16/{claude,codex,agy}.slice.test.ts`，每家核原输入、草稿、正式段落与终态。 |
| 回收 | F10 复用 `apps/supervisor/test/stage-2/task-wire/mailbox-recycle.slice.test.ts`，核回收、换代与下一封信。 |
| 测速 | F11 复用 `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts`，每片三批完整读数。 |
| 产品 | F09 核安装和开发包，F08 核公开读口。产品侧以同一开发版启动桌面重跑，回传提交、用例名与结果。 |

| 现场编号 | 第一波状态 / 责任 | B 轻量断言 | D 实进程验证 |
|---|---|---|---|
| U01 | pendingOwner / F09 | 新增，给发布及续封的真实文件操作端口注入记录器，断言改名落位后才封顶层。 | 安装，在临时目录实际发布并续封，已封目录重开可读。 |
| U02 | pendingOwner / F09 | 新增，开源单仓输入产生的打包计划不含未安装的桌面清单路径。 | 安装，实际无桌面组件的包能生成并被安装器接受。 |
| U03 | pendingOwner / F11 | 新增，快测一冷，验证真实五读均完成且总耗时 ≤300 ms。 | 测速，每批新世界对照五种返回和分段时刻。 |
| U04a | enforced / F08 | 已有，组织摘要给出变动和明细引用，正文没有展开内部记录。 | 读侧，经正式接口建业务，读到摘要并可打开原修订。 |
| U04b | enforced / F08 | 已有，老板自己的组织变更已解决，待办不增加。 | 读侧，办理变更后重开，核待办和已办列表。 |
| U05 | enforced / F08 | 已有，收件项创建时间在重读后保持首次提交时间。 | 读侧，建项后重启并核相同创建时间。 |
| U06a | pendingOwner / F09 | 新增，正式首装计划只调用兼容自检，整仓研发测试调用数为零。 | 安装，记录更新器实际子进程参数并完成首装。 |
| U06b | pendingOwner / F10 | 新增，进展事件推进回收，只有对应代次的回收回执才可完成。 | 回收，换代后原信只读一次，退出时按 PID 清理。 |
| U06c | pendingOwner / F09 | 新增，用半安装状态重算同一实例的步骤，缺项继续、已完成项复用。 | 安装，中断后以同一实例目录重跑正式安装器。 |
| U07a | enforced / F04 | 已有，用已发现档案绑定 RAW，第一封信开轮取得对应 Agent。 | 登录，实际发现、选择、发送首信并验证所开岗位。 |
| U07b | pendingOwner / F09 | 新增，开发安装布局解析出可加载的本人模块及对应架构。 | 安装，跑已有 owner-proof-dev.slice.test.ts 加载实际模块，验证挑战。 |
| U07c | enforced / F08 | 已有，同一来源的正式发言只显示一次，来源不同的同文保留。 | 厂商，让轮末回复和活动同时抵达，重连后只出现一份。 |
| U07d | enforced / F08 | 已有，用读口给出的设置版本改通知，合法操作提交一次。 | 读侧，从实际读取到保存再订阅，钉住同一版本。 |
| U07f | externalProductPending / F08 | 新增公开边界，身份不符返回稳定错误码及定位字段。 | 产品，用开发桌面触发对端身份不符，核用户可读文案。 |
| U07g | externalProductPending / F09 | 新增公开边界，检查产品交付的组件清单具备声明的样式输入。 | 产品，锁定产品版本完成资源生成和打包，启动后核样式。 |
| U08 | enforced / F08 | 已有，岗位头像保留资产引用及版本，重读返回相同内容。 | 读侧，从正式入口换头像，重开后按引用读回。 |
| U09 | enforced / F08 | 已有，重开读到群成员版本，用该版本能成功修改成员。 | 读侧，重连后按公开版本增减成员并收到变更。 |
| U10 | enforced / F08 | 已有，系统提醒与 Agent 发起的待办按来源分类。 | 读侧，依次产生系统提醒、岗位待办，列表和推送各归其位。 |
| U11 | enforced / F04 | 已有，岗位已有可用任命时只撤同原因同范围的旧提醒。 | 登录，恢复原任命后刷新并核相邻岗位提醒仍在。 |
| U12 | pendingOwner / F08 | 新增，逐家给单条可归因回执，只有该输入被标收到，单有写入仍未知。 | 厂商，真宿主分别走三家受控协议的接收回执。 |
| U13 | enforced / F09 | 已有，用同一授权做单项清上限，读回不限。 | 安装，正式本人确认端口接测试身份后提交清限，核预算生效。 |
| U14 | pendingOwner / F11 | 新增，快测五热，引擎至原树写完输入的 P50 ≤100 ms。 | 测速，三批各 20 次，核原号与五段读数，厂商确收另在 F 验。 |
| U15 | enforced / F08 | 已有，轮活动提交能唤醒原水位订阅，读回该岗的变更。 | 读侧，做工具调用、断开重连并读到原水位后的活动。 |
| U16 | pendingOwner / F08 | 新增，对同轮两段增量逐次核草稿，首段先于终态，打断后保留已说内容。 | 厂商，三家流式输出、中途打断及重新订阅。 |
| U17 | enforced / F04 | 已有，直接选 Agent 能取得登录去向并任命，旧绑定兼容。 | 登录，从已合入的 016 读写同一岗位，重登后再开轮。 |
| U18 | enforced / F08 | 已有，岗位用最少参数建业务，参数错时指出正确分支。 | 派单，RAW 从正式 MCP 建业务再按公开接口核实。 |
| U19a | pendingOwner / F07 | 新增，省略会话号派单时按原单号从 PM 岗位信箱取得正文。 | 派单，PM 读原文并发给 Worker，实物沿原单回交。 |
| U19b | enforced / F04 | 已有，世界来信给业务岗，开轮实际命中业务范围任命。 | 派单，在世界级发信后观察业务 PM 领单并开轮。 |
| U20 | enforced / F04 | 已有，新岗位和临时 Worker 取得创建者的有效任命。 | 派单，新建业务岗和 Worker，分别开轮并回交。 |

外部两项由 F08/F09 随责任单接入公开边界断言。只有产品回证才能结清桌面行为。真实账号、桌面首字绘制与原生系统授权仍须在 F 原场景验证。

### 老板在场的真实联验

同一世界完成下列四段，可以让三家分别担任 RAW、PM、Worker，再利用原有三家开轮、插话、打断及双账号联验覆盖每个驱动的关键边界。F 前备好可丢弃样例，老板完成本人操作。自动门槛沿用模拟厂商和脱敏回放。

| 原始场景 | 实际操作 | 验收证据 |
|---|---|---|
| RAW 建业务 | 老板在桌面选择 RAW 的 Agent，从原话要求它建立「Skill实验室」。RAW 自己调用组织工具建立业务和岗位。 | 老板命令、岗位工具回执与新业务在重开后的版本能对上。错误样例能据提示修正，业务权限没有变。 |
| RAW→PM→Worker→PM→RAW→老板 | RAW 省略会话号给仅在业务内任命的 PM 派单。PM 在自己的信箱读正文、领单，叫临时 Worker，发出子单并验收交货。RAW 从原单收到成果后回给老板。 | 记录两张原单、逐岗收件及消费、工作范围与任命范围、实际成果内容/摘要及原单引用。重复取件/迟到回报不产生第二笔。老板收到可用的成果。 |
| 边说边推、插话和打断 | 分别用 Claude、Codex、agy 说一段多段回答，第一段过程中看草稿，做一次插话/打断和一次断开订阅再连。 | 对同一输入记录引擎收到、写完输入、厂商可归因的接受、首字、正式段落及终态。Claude 按根输入 UUID 对应回显，Codex 按对应 `turn/start` 的返回，agy 的 ACP prompt 返回可能在结束时才来，只把可归属于本次 prompt 的原生证据摆出来。无该证据列未知。按 #16 从可见的首个厂商文本增量到桌面首次绘制核 ≤100 ms，记录同一轮的两端时刻。后续连续显示，已说的段落保留，界面不再重复。 |
| 选 Agent、重新登录及接续 | 从桌面选现有 Agent、切到指定设备并走各自官方重登。观察登录失效、额度状态各自恢复。用原健康版与候选做一次升级和退版，在旧轮核对批准/拒绝。 | 三家实际启动、工作目录、任命版本、原会话和同一操作号可追。个人规则、全局插件等未带进工作会话。只留官方状态和脱敏回执，身份不明不自动换人。老板的实际登录和本人确认只在 F。 |

30 分钟承接原先就要求的 F 真实账号项目。调度把双账号、原轮控制和既定自迭代受管合并、签名换退版串进同一次验收记录。没有原账号/原平台的独立现场项写明未验、版本和缺项，不以重放或本机平均值销账。

## 11. Exception Routing

| Owner | 何时交给谁 |
|---|---|
| Blueprint | 现存模块已实现同一职责，写面与改名后路径不符，或 B/D 时间不成立。提交实际调用链、逐文件写窗和缩小方案，由调度方更正派工单。 |
| Architecture | 需改变权威写入、公开契约、已发布返回、旧测试语义，或无法分清已执行与未知。附新旧双方的真实调用、旧断言以及两方向回放。由原责任人经独占窗口处理。 |
| Product | 只有需要改变老板已定的产品行为才提请拍板。带 Atom、可重现的原场景、受影响的使用者与研发建议。闭源界面的回归交产品仓原维护者并在同一编号登记。 |
| 调度方 | 合入冲突、参考机负载、历史样本或 F 的桌面/账号就绪均由调度方记账。只阻塞确实依赖该证据的任务或验收项。 |

```text
BLOCKED
Task / 基线 / 账本编号
Owner = Blueprint | Architecture | Product | 调度方
Gap = 哪一步缺哪个事实、接口或唯一写入者
Evidence = 最小命令、期望/实得、版本、路径与行
Blocks = 被挡的 Task、用例或 F 原现场
Required Resolution = 一次列齐文件、责任人、拟保留的旧语义、放行所需证据
```

## 12. Completion

12 个 Task、4 个 Slice。F12 须证 pendingOwner 为零，列明 externalProductPending 的真实回证状态。调度方核对同一候选的默认派单、原号恢复、真实接续、四类真实现场、每条 U 的独立常跑断言及两项速度。交付日给出新增、同根重现、修后复发与仍开项，各自注明发现来源，并给四个核心场景逐家的成功/尝试数。任何正常范围的数据错丢、旧权限仍生效、不可逆动作重复或老板失去控制，均保留阻塞。阶段退出需要 F 原始证据与永久回归均到位。只交蓝图时的状态为 **READY，从 184d375 直接派第一波**。
