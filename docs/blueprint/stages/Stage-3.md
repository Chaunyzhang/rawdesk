# Stage-3 — Execution Contract

## 需要老板准备

| 最迟何时 | 准备什么 | 用在哪一步 |
|---|---|---|
| Task-4、5 开工前 | 真机验证用原生 Windows（老板 2026-12-05 定），代码同时写 Windows 和 Linux 两个分支。老板提供该机架构（x64/arm64）、内存、文件系统（NTFS 等）和可用系统账号。 | 仅 Task-4、5 的现场部分等这些信息，施工不等。Task-6 按平台参数和固定样本施工；Mac 双实例承担其余任务证明。真机在 F 前到场。 |
| Stage 联验前 | 一台 Mac、上述低配机、同一可控局域网；可丢弃的公司、目录、Git 仓、足够放置 1 GiB 附件和副本的空间。调度方备同一批准提交的签名候选、可信 Mac 导出的实例构建公钥及其 SHA-256 指纹、上一健康版、三家程序与两个账号的既有测试组合。 | 同一对机器分次做双公司及执行机实验。第二台的公司根和执行机根分开，不搬库或清库切模式。 |
| 真机服务管理器实验前 | 老板在第二台机器以运行守护的系统用户登录该机的官方 Agent，备可完成工具调用的账号；Mac 上的 Stage-2 联验账号也须可用。本人在场完成首装/登记、核对两端指纹、系统本人确认、逐项授权、批准/驳回和撤配对。 | 先验签、重启服务并接回原代理，再验跨公司交货和无公司库执行机。密码、厂商登录和控制密钥由各自设备保管。 |

## 1. Authority

**READY，供调度方审定后按第 8 节派工。** 基线 `build/task-s3plan @ 76328db`。需求 1、2、8、13、16 的本段语义及七项退出以[阶段契约](../../architecture/stages/Stage-3.md)为准；其中局域网与云执行机的分期见 [Atom-125](../../product/Product-Atoms.md#atom-125)。Decision-1～4、6、7、写权与适配器方向约束每个 Task。[架构](../../architecture/ARCHITECTURE.md#跨设备与工作区) · [目录分工](../../architecture/PROJECT_STRUCTURE.md) · [工程标准](../../architecture/ENGINEERING_STANDARDS.md#测试分层规模与时间预算)

## 2. Objective

从 A 公司岗位给 B 公司岗位发一份带材料的派单，断网后查到最后收件与附件位置，恢复后打开对方的修改。换用第二台的执行机实例，A 的 Worker 用它的账号、工作目录和官方程序运行，老板在 A 批准一次动作，原岗位在 A 核费用、收可打开的货。

## 3. Entry State

| 已核对的基线 | 从哪里接 |
|---|---|
| 寻址与进程 | `packages/contracts/schema/base.json` 已有设备、实例、公司、岗位及 workspace 引用；`packages/device-transport/src/local.ts` 只有本机传输。守护已有 startup、库存、容量、会话池与挑战。Rust 入口和控制连接使用 Unix socket，原生身份采集、持钥程序和安装脚本以 macOS 为现成路径。 |
| 权威提交 | `packages/command-runtime/src/execute.ts` 在公司写事务保存命令回执；`packages/sqlite-store/migrations/001-company.sql` 已有来源键、outbox、events，当前末号为 012。对话已有逐岗水位和可见性，派单已有交货处理。设备领域是架构已指定、源码待建的包。 |
| 轮与刹车 | `apps/engine/src/execution/{placement,dispatch,boundary-credentials,ingest}.ts`、受管动作、主机侧身份/用量与恢复已有正式调用者。逐业务和实际执行实例的 grant 已存在。可信宿主接预留及授予的注入值；三家 driver 包只映射证据。 |
| 文件与恢复 | `apps/supervisor/src/start-tree.ts` 校验本机根映射；Git 工作树、产物登记、分段归档与最低水位回收已有实现。它们当前消费本机路径。已有 `fixtures/upgrades/`、`scripts/test.mjs`、常跑集、模拟厂商及 `two-instances.slice.test.ts`。 |

路径简写如下。领域名指 `packages/domains/<领域>/src/`，其他包指 `packages/<包>/src/`；engine、supervisor、driver-host、cli 和 tree-proxy 指相应 `apps/<名称>/src/`。任务里标「新增」的文件、测试名与操作变体是拟建落点。

协调记录第 232 条交接的是 Stage-2 代码收口和 C 层结果；老板在场的 Stage-2 真实账号验收另列。施工沿用已合并实现，阶段联验按实际构建、设备、版本和登录模式取证。

## 4. Target State

| 阶段契约的退出 | 验收入口及判据 |
|---|---|
| 1 信任与寻址 | CLI 老板命令配对及撤销，对端登记身份可读。第二系统从签名件启动，经服务管理器重启后按原启动身份接回活树。 |
| 2 跨公司交货 | 真实岗位会话发给另一家公司，查两端不同的提交号和逐岗回执；离线等原持有机，原号重送一次入账。 |
| 3 分块附件 | 原上传号恢复，只传缺块；原资产在收件端可读，摘要、权限、就绪回执一致。 |
| 4 工作区及端口 | 普通目录及 Git 的读写、比较与显式移交返回目标机证据；同基准竞争的两份内容可打开；同号端口命中指定机。 |
| 5 低配开轮 | 公开派岗操作选机，主机先预留；无公司库的执行机在真实工具回执中报告本机身份；缺授权继续开轮且有两方通知。 |
| 6 失联与批准 | 主机放行的动作一次生效；放行前失联无副作用，离线新 CLI/MCP 调用不补发，只有原轮继续。 |
| 7 恢复及交货 | 同一原轮按水位收输出，按原号结算、交货；确认分段释放；执行机下线后从主机打开成果。 |

## 5. Scope

公司间发件箱与公司内派远程轮共用经认证的设备连接，分别调用收件公司的对话事务和主公司的在岗事务。文件/Git/分块在实际持有机执行。supervisor 只经适配器公开端口访文件与分块，不导入公司库。公开命令进 engine 的原写线程；写事务返回意图后再做网络 I/O，控制、归档、查询分别推进。主进程入口只创建、组装、启停、转交。共享功能不按厂商名字分支。旧本机请求缺新字段时仍用原机。工程施工在开源仓，闭源桌面消费以下接口。

### 产品仓接口项

下表给产品仓订阅/查询的内容。已有操作扩充字段；新增的事件名为本段拟冻结的契约。查询快照带提交水位，订阅断开后从水位补读；订阅只作通知，权威证据仍从原对象读。

| 产品入口 | 公开操作或只读视图 | 订阅事件、返回字段与显示 |
|---|---|---|
| 设备及配对 | A-10 `devices.status`，H-33 `devices.capabilities/attachVm`；B-2 `devices.pair/unpair` 由可信端挑战、本人确认、签署 | `devices.changed`：角色、deviceId、instanceId、companyId/获准公司、指纹、连接代次、在线证据时间、可用内存/会话数、登录证据及未知原因。一次性码只在配对现场显示。 |
| 派单、原聊天与附件 | `conversation.send`、`assignments.dispatch/deliver/read`、`artifacts.register/read`、`conversation.read/deliveryStatus` 与 `activity.subscribe` | `devices.deliveryChanged` 与原信箱事件：来源、目标、命令号、双端提交水位、逐岗消费、缺块、资产版本、待对端/待附件。重读按当前可见范围。 |
| 远程文件、Git 与端口 | H-26 `workspaces.list/find/read/write/diff/transfer`；H-30 提交图、H-32 监听端口与预览隧道是老板读视图，Agent 在目标机用 git 或系统工具 | 持有机、卷/文件身份、基准及实收版本、冲突两引用、提交与父引用、移交进度。端口视图给目标设备/地址/端口、观测时间与隧道会话或失败；产品仓绑定独立预览会话。 |
| 原岗选机、刹车、费用与成果 | H-2/3/5 `organization.spawnWorker`、`occupancy.start/replace` 可选设备及工作区；H-39 绑定该设备账号；`actions.reconcile` 在原请求选择 check/abandon；`privacy.setGrant`、原批准/驳回、`budget.read`、`activity.query` 和原派单 | 原在岗、事项、审批与用量事件关联 launchId、岗位代次、轮、调用、规则/授权版本、缺项名称、resourceKind（credential 或 browserIdentity；旧记录缺省 credential）、浏览实例运行时可用性、原消费号、账目归属、实扣或待核对、成果版本。老板项和原聊天指向同一决定。 |

收件通知不代替 Agent 决定叫谁。H-30/H-32 不加重复的 CLI/MCP 工具；H-33 自备 VM 走同一受信节点入口，原生嵌入只返回实际已证能力。差异批注由 Stage-4 承接，主机换版自动交叉构建并推送执行机升级由 Stage-6 承接。本段不建桌面页面、浏览器自动化、云机 SSH、全公司迁移、检查点或三平台发行体系。

## 6. Traceability

| 上游义务 | Task → Slice | 最便宜的关键证据 |
|---|---|---|
| 退出 1；Req-13/8，Atom-40、90、91、94、102、103、125 | 1a、2、3 → Slice-1；4～6 → Slice-2 | 双端指纹、错目标拒发、旧连接拒新命令；F 取第二 OS 的安装签名与服务管理器回执。 |
| 退出 2；Req-2/13，Atom-24、31、32、67、92、93、109、117 | 7、9 → Slice-3；21 → Slice-8 | 原号同参重收和异源同号分开，原单/原岗回执，缺口与可见范围。 |
| 退出 3；Req-13/16，Atom-49、78、81，#71 | 10、11 → Slice-4 | 实收块清单、摘要、撤权后的新读，F 取 1 GiB 一次中断。 |
| 退出 4；Req-13/16，Atom-49、90、120，#70、#63 | 1b、12～14 → Slice-5 | 持有机两版文件、显式转交的新引用、Git 对象、端口独立标记。 |
| 退出 5；Req-1/8/13，Atom-3～5、51、62、65、69、70、86、99、116、118、125 | 15～17 → Slice-6 | 主机预留先于首字节、空执行机根、一份启动、缺项通知、逐项授权。 |
| 退出 6；Req-1/8，Atom-24、104、125 | 18、19 → Slice-7，20 → Slice-8 | 两类新请求离线失败、原请求有且仅有一次效果、掉线后原轮输出。 |
| 退出 7；Req-1/2/8/13，Atom-93、100、107、108、125 | 20～22 → Slice-8 | 主机确认后删段、原消费/交货号、断开后打开主机文件或提交。 |
| 直接回归与运行义务 | 3、9、11、14、17、19、20～22 → 相应 Slice | 设备和费用归属、活控制、原岗收件、权限、水位、脱敏审计及旧库读写；F 联读同一候选。 |

## 7. Slices

各片在同机显式创建 A/B 两个非正式根和不同设备身份。测试公司端启动真实引擎与 SQLite，执行机端启动守护、代理及模拟厂商。仅在测试根显式开放回环配对，不广播到实际局域网。下表是 D 层能力测；每项按独立进度事件结束，单场景 ≤60 秒，本段每个 `*.slice.test.ts` ≤20 秒，文件内复用同组 A/B 进程。各 Task 作者随实现交本片相应场景夹具。各片任务合入后由片内末项作者汇总，调度方在该片 D 验能力。Slice-2 的 D 同时消费 Slice-1 的模式入口及 4/5/6 的产物。Slice-6～8 的 A～E 均可在 Mac 双实例完成。

| Slice 与能力 | Task | 真实入口 → 通过条件 |
|---|---|---|
| Slice-1 · 两个实例建立及撤销信任 | 1a、2、3 | 从测试控制端经同一老板命令提交开发本人证明，连到 B，订阅状态。另开空根选执行机模式，只启守护/配对监听。改目标指纹或公司时无业务字节；保持原连接撤权，下一命令被拒。 |
| Slice-2 · 第二宿主可选择两种模式并接回原树 | 4～6 | 从候选清单及启动器分别开公司/执行机根。模拟服务管理器重启守护，持有管道的真实测试代理仍能接续原标记，空执行机根无公司库。原生服务行为交 F。 |
| Slice-3 · 两个岗位掉线后交回原单 | 7、9 | A 的岗位 CLI 用原公司入口指定 B 岗位；A 离线时 B 按远端原单引用交货，恢复后再丢一次确认并补送。两库收发位置、原信、点名唤醒与原岗交货各自唯一。原机离线的新请求可查等待原因和取消入口。 |
| Slice-4 · 收件机从缺块处取得可读附件 | 10、11 | A 随信附 4 MiB 多块材料；B 先读待附件，中断重开上传，读实际收到的范围并对照独立摘要；撤权后同一引用的新读失败。 |
| Slice-5 · 老板在指定机改稿和预览 | 1b、12～14 | 两个客户端从同一版本写文件，读双份；分别在普通目录与 Git 读 Diff，移交选定文件/提交和未提交改动仍可回读源。试图移交受保护目录别名时拒绝。两端同端口不同标记，经目标隧道读对标记，切断后明确失败。 |
| Slice-6 · 主机派出一轮，缺授权照常运行 | 15～17 | 活岗通过原派岗入口选模拟执行机。在目标 cwd 写标记并回原轮；验证预算、设备容量与凭证先后。无 grant 和逐项授权分别开轮，核 Agent 缺项、老板事项、只有业务凭据进入指定进程；浏览身份报告运行时尚不可用。 |
| Slice-7 · 两类调用和批准都受主机连接约束 | 18、19 | 从模拟厂商的会话 MCP、岗位 CLI 各办一次普通操作；断连再调用，两者立即失败、恢复后均无效果。对仍活的测试工具批准/驳回，用目标文件计次；放行前断线/到期无标记。 |
| Slice-8 · 重连后从原单打开成果 | 20～22 | 中断配对，原轮继续写原始输出，新轮等主机；恢复后读连续水位、代理删段、原消费和交货。永久失联样本从原请求显式放弃等待，核估算与释放。一次文件、一次无远端的提交交货，在执行机下线后从主机独立打开。 |

## 8. Execution Graph

表内为直接前置及交给下游的接口。作者栏的 max 表示冻结共用接口或承担关键写权/刹车；全部首审 Neon，调度方据证据作最后判断。每个 Task 独立交付，汇合前基线含列出的前置。

| Task | Slice | 前置 Task | 作者 | 审查 | 交给后继 |
|---|---|---|---|---|---|
| 1a | 1 | — | Astra max | Neon | 基础地址与设备挑战、信箱/块协议、签名清单、迁移 013 |
| 1b | 5 | 1a | Astra max | Neon | 工作区/端口、远程开轮/RPC/归档契约、迁移 014 |
| 2 | 1 | 1a | Astra max | Neon | 双端本人签名、指纹、设备本地撤销 |
| 3 | 1 | 2 | Astra max | Neon | 受信通道、Mac 无库执行机模式 |
| 4 | 2 | 1a | Astra high | Neon | 选定 OS 的进程、IPC、文件及原生启动器/服务 |
| 5 | 2 | 1a | Astra max | Neon | 选定 OS 的钥匙、本人确认适配 |
| 6 | 2 | 1a | Astra max | Neon | Mac 签发、首装验签和服务安装装配 |
| 7 | 3 | 1a | Astra max | Neon | 原单引用、双端事务、去重及水位 |
| 9 | 3 | 3、7 | Sol high | Neon | 岗位对端投递、离线交货与公开读口 |
| 10 | 4 | 1a | Sol high | Neon | 上传号、已核块与缺块 |
| 11 | 4 | 3、9、10 | Astra max | Neon | 实收资产与附件就绪回执 |
| 12 | 5 | 1b | Astra max | Neon | 持有机受保护路径校验与条件写 |
| 13 | 5 | 3、10、12 | Sol high | Neon | 目录/Git 比较与显式移交 |
| 14 | 5 | 1b、3 | Sol high | Neon | 端口只读视图与目标隧道 |
| 15 | 6 | 1b、2 | Astra max | Neon | 两类逐项授权与缺项办理 |
| 16 | 6 | 1b | Astra max | Neon | 设备选择、启动意图与预算预留 |
| 17 | 6 | 3、15、16 | Astra max | Neon | 原树远程开轮与实际账号 |
| 18 | 7 | 17 | Sol high | Neon | 会话 RPC、离线调用与本机回归 |
| 19 | 7 | 17 | Astra max | Neon | 受管工具与活回调的一次性放行 |
| 20 | 8 | 17 | Astra max | Neon | 归档确认、分段回收与失联处置 |
| 21 | 8 | 11、13、20 | Astra max | Neon | 原消费及主机可打开的成果 |
| 22 | 8 | 9、14、18、19、21 | Sol high | Neon | 联读、兼容与 F 的取证入口 |

**并行窗口与汇合点**

- 1a 合入即放行 1b、2、6、7、10。4、5 的契约也已就绪，按 Windows、Linux 两个分支同批开工。1b 与上述分支并行，交给 12、14、15、16。每个窗口用独立工作树，按 no-pitfall 约束施工。
- 3 交付 Mac 上的无库模式。3 与 7 汇合于 9，9 与 10 汇合于 11。13 直接消费 3、10、12；附件入信箱的工作可同时推进。17 汇合 3、15、16 后，18、19、20 可分窗；21 汇合实物、工作区与归档。22 只等表中的业务路径。
- 4/5 产出目标系统后端，6 交平台参数化的构建/首装入口。Slice-2 收口装配并验证三者与 3 的模式入口，阶段 F 首项上真机。4/5/6 均不在 Slice-6～8 的施工前置中。最长任务链 **7 个节点**，包括 1a → 2 → 3 → 17 → 20 → 21 → 22 和 1a → 2 → 3 → 9 → 11 → 21 → 22。阶段退出同时需要第二系统的真实证据。

### 已有文件修改归属与串行交接

| 写面 | 作者与交接 |
|---|---|
| contracts/schema、生成的 TS/Rust、验证器、导出与公司迁移 | 1a 先交 base、owner、update、intervention、设备/信箱/块，013；1b 在此基线上交 work、collaboration、harness、round、tree 及设备组的执行/工作区部分，014。两窗依次生成，后继使用公开子路径。跨公司派送/交货与附件的既有 work/collaboration 方法变体由 1a 先登记。 |
| 锁文件、兼容层与测试入口 | 1a 独占 pnpm-lock.yaml、ws 所属包 manifest、contracts/src/base.ts 的平台布局和 command-runtime/owner-authorize.ts 的 domainRetry；2 在 1a 后接公司端签名消费。4 独占 tree-proxy/Cargo.toml、Cargo.lock 的平台依赖。3 承担本段初次 C/F 测试分组接线；22 扩阶段选择器。 |
| 本人和首装 | 2 改 RawDeskKeyAgent/Services.swift、engine/runtime/writer-commands.ts 的 signed 列表、cli/owner.ts 的公司/设备挑战；5 只接选定系统的本人后端。6 改 RawDeskUpdater 签包、跨平台摘要及首装验签。4 提供原生启动器、指针切换和服务模板，6 只调用 1a 已定安装端口。 |
| 信与派单 | 7 独占 conversations/mailbox.ts 的收件岗位/工作区校验及 command-runtime/assignment-commands.ts 的 offeredTo/原单分支。9 通过其端口接真实收发，21 通过已有交货端口登记实物。 |
| 岗位与工具 | 16 改 engine/execution/placement.ts 的 deviceId/账号绑定；18 改 tree-proxy/mcp.rs 的入队判定、engine/mcp/server.ts 的目标守卫、cli/main.ts 的 scoped 分支与 cli/tool.ts 的目标核验；19 改 supervisor/host-tools.ts 的本地 writer 或远程审批路由。20 管 spool.rs 与归档。 |
| 平台接线与共享文件 | 4 负责 start-tree.ts、process-platform 分发、设备侧 I/O，以及各入口中 macOSLayout 的平台替换。与 2/3/6/18 共用的 cli/{main,owner}.ts、supervisor/{start,main,runtime/launcher}.ts、tree-proxy/{main,mcp}.rs、device-transport/local.ts 等按上表的函数或分支分工。每次由调度方分配短时独占写窗，先合就绪的功能，后到者在最新基线上仅接自己的分支。18 的 RPC 不等待 4 的 Windows 随机源，6 的摘要不等待 4 的版本指针。 |
| 领域与入口登记 | 其余 Task 独占各自新增模块及夹具。engine 的 operation-groups、writer-commands、writer-actions、server，守护/CLI 入口、各包导出和锁文件如需再次登记，均在调度方独占窗口串行执行，生成文件以合并后 schema 重生。每次登记随所属 Task 选测 B，不在入口写业务流程。 |

## 9. Tasks

每项的「本地证明」同时是 A 层完成标志。新增定向用例位于所注测试包的 `test/stage-3/task-N.test.ts`，增量构建后从仓根运行 `pnpm exec vitest run <测试包>/test/stage-3/task-N.test.ts`。A 单列，通常每项 2 分钟，含 Rust 的 Task-4 最多 3 分钟。用临时目录、真实临时库、内存双工流和可控时钟驱动正式处理器，可在沙箱运行；系统本人、跨机监听、系统服务、正式签名和真实账号留 F。D 的独立用例由每片在 `apps/supervisor/test/stage-3/slice-N/` 交 `*.slice.test.ts`，测试新代码及实际注册路径。Task 标注所依退出，前置与作者见上表。

### Task-1a — 冻结配对、跨公司信件、块传输与首装基础契约

Slice-1 · 退出 1～3、5 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　扩 contracts 的 `schema/{base,owner,update,intervention}.json` 和 work/collaboration 既有跨公司信件/派单变体。新增设备协议组、devices 领域公开端口与迁移 013（来源序号、双端水位、缺口；复用 current_rows、outbox 和 command_receipts）。`intervention.json` 接 conversation.deliveryStatus；新增 PEER_IDENTITY_MISMATCH 时同步补 `command-runtime/owner-authorize.ts` 的 domainRetry 穷举。用现有生成器产 TS、Rust 及验证器。
- **动作**　信封分开认证的源/目标设备、实例、公司、稳定来源代次和连接代次；固定命令号、参数摘要、确认水位与块引用，去重键含完整来源。owner 冻结公司挑战与无库设备挑战两种签名字节、控制端资格及一次消费端口。ScopeGrant 增可选 `resourceKind: credential | browserIdentity`，缺省沿用 credential 和旧签名；两类同名引用独立授权。固化测试/生产实例和公司/执行机模式。devices.status、信箱/块端口交 2、3、7、10。
- **动作**　contracts/src/base.ts 增 `platformLayout`，保留 macOSLayout 及原解析。冻结 OS/架构、服务模板/启动器输入及首装接口，供 4、5、6 分开施工。update 的 BuildManifest 支持 Windows、Linux 与具名摘要格式版本，旧 Mac 清单按旧字节验。device-transport 选用 `ws`（MIT）提供 TLS 上的 WebSocket 服务端，由该包维护适配，可替换传输实现；在所属 manifest 与 pnpm-lock.yaml 固定版本，由调度方备锁定的离线包缓存。引入条目按工程规范记用途、维护、许可和替换路径。
- **本地证明**　测试包 `packages/contracts`。用固定旧/新信封、两种挑战及同名异类 grant 校验生成结果、兼容字节和错误重试策略，错目标及省略必需身份被拒；旧 grant 仍按原键查。增量构建检验 TS/Rust 消费者和锁文件一致。

### Task-1b — 冻结工作区、端口与远程执行契约

Slice-5 · 退出 4～7 · Reasoning Medium (7) · Critical，Astra max

- **复用与新增**　基于 1a 的信封、错误、分块和 owner 字段，扩 contracts 的 `schema/{work,collaboration,harness,round,tree}.json` 与设备组。用同一生成器、导出表与 sqlite-store 迁移序列交 014（远程启动、原轮归档/消费/交货关联索引）。旧公司读写仍可用。
- **动作**　冻结持有机文件身份/基准、冲突双引用、显式移交和预览隧道，选机/账号/工作区、一次性启动凭证、树的本地或远程归属、原请求号、RPC 离线与已发待核对、原始流分段和最小连续确认。只登记本段操作，区分可见事实与可执行能力，维持 CLI/MCP 老板权限。产品仓先取 1a 的设备与信箱接口，再取本批文件及运行字段。
- **本地证明**　测试包 `packages/contracts`。固定旧本机开轮和新远程开轮、跨机条件写、缺块与不连续确认样本，核生成端读回同一身份/版本，跨实例错绑被拒。迁移从 013 到 014，保留原单与旧批准引用。

### Task-2 — 公司与无库执行机都能由老板本人配对和撤销

Slice-1 · 退出 1 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　沿用 CLI owner-service、macOS owner-port 与隐私判权。扩 `RawDeskKeyAgent/Services.swift` 的 cliSummary 方法白名单和 confirmedChallenge 目标校验，区分 company 与 device 挑战；在系统确认框显示 pair/unpair、对端设备号、指纹、角色和获准公司。公司端在 `engine/runtime/writer-commands.ts` 将两种操作列入 signed。开发实例随构建更新持钥程序，既装正式 Mac 走 RawDeskKeyInstall 维护通道。
- **动作**　公司 CLI 携公司地址找引擎，由 owner-authorize 及新增 `privacy/device-trust.ts` 在公司库消费 owner.challenge 并提交 B-2 决定。执行机 CLI 按实例找本机 supervisor，允许省略 --company；守护以设备级挑战、独立控制公钥登记、一次性码和实例根的持久信任记录，核验系统本人签名，在同一持久更新中消费挑战并配对或撤销。此路由可在主机掉线时本地撤销。两类挑战绑定原字节、控制端、目标版本、时限和连接对象，不能串用；每次新操作核最新信任，重连先核撤销。
- **本地证明**　测试包 `apps/supervisor`。测试本人后端分别走公司/设备入口，空执行机根在无引擎、无公司库时配对再离线撤销；重复码、跨类签名、旧代次、伪岗位请求均失败。核系统提示参数与审计引用，旧公司挑战字节保持可验。

### Task-3 — 从真实客户端连到指定实例

Slice-1 · 退出 1、2、4 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　复用 `device-transport/local.ts` 的命令/查询/订阅接口和标准错误、`supervisor/inventory.ts`、Task-2 的信任端口。新增 `device-transport/{lan,pair-channel}.ts`、`devices/routes.ts`、守护的配对监听和 engine 的设备操作登记；CLI 老板命令接 2 的挑战。保留本机传输与协议协商。
- **动作**　发现/手填地址后经双向 TLS 验对端和版本，绑定控制 WS 与独立块通道；重连换代，核目的和信任后才递交内容。切换候选仍核原设备。普通 HTTP 失败或宿主通知不能单独推翻健康 WS；睡眠恢复用新探测/连接证据。查询设备状态、能力与真实观测时间；devices.attachVm 将自备 VM 的地址交同一配对入口，嵌入能力随平台如实返回。在 supervisor/start.ts 按显式实例模式装配，执行机空根只启守护及配对监听，按需启宿主/代理，跳过 company-engines 和建库。将守护模式入口交给 17。超时、撤销、取消和断线释放 pending RPC、监听与订阅。
- **本地证明**　测试包 `apps/supervisor`。临时证书和成对内存流驱动实际握手/路由，换指纹、错公司、重复旧代次均无业务交付；撤权后的活连接、局部 HTTP 故障与失联分别给出正确状态。以同一装配入口和假进程工厂核空根既无 engine 子进程也无 company.sqlite。

### Task-4 — 在 Windows 和 Linux 启动树并按原身份接回

Slice-2 · 退出 1、5 · Reasoning Medium (8)

- **复用与新增**　保留 macOS 的进程身份和 launchd 后端。改 `supervisor/start-tree.ts` 的 Darwin 静态导入和 `/usr/sbin/sysctl -n kern.bootsessionuuid` 为 process-platform 按实际宿主分发的 bootId/进程身份端口。守护 main、start、runtime/launcher、runtime/company-engines，engine/server、cli/main、cli/owner、device-transport/local 改从 1a 的 platformLayout 解析端点和目录。`supervisor/native/launcher.c` 的编译、实例锁与 `supervisor/start.ts` 的 RAWDESK_NOFILE 强检按原生 OS 契约处理，xcrun clang 限 macOS。向 6 的安装端口提供原生启动器和服务模板。4 写 Windows 和 Linux 的原生文件交换/刷新、端口枚举后端，12、14 用固定接口与 Mac 现有系统工具先完成通用行为。
- **动作**　两种原生分支均用设备、实例、启动号、bootId、进程启动身份及活代理挑战接回原树，保留控制通道和管道；PID 复用或后代归属不明时保持待核对。
- **Linux 分支**　桌面 Linux（x64/arm64，ext4/xfs）。从 /proc 读 boot_id 与进程启动身份，Unix socket 用 SO_PEERCRED，代理及后代置独立 systemd scope/cgroup，守护由 systemd --user 管理。目标编译器构建启动器，核实例锁和实际 nofile 上限。持有机支持时以 renameat2(RENAME_EXCHANGE) 交换并验旧件，不能证明安全时保存独立副本。本段只做沙箱内能证的部分（TS 定向用例、`cargo check --target` Linux 三元组），Linux 真机服务管理器实验在 Stage-6。
- **Windows 分支**　替换 `device-transport/local.ts` 的 getuid、/tmp/rd-* 和 Unix socket 为用户 SID、实例限定目录与命名管道；`tree-proxy/{main,control,process}.rs` 以管道客户端身份、启动时刻、原生句柄及独立 Job 认领后代，代理脱离守护 Job。`tree-proxy/mcp.rs` 改用系统安全随机源取代 /dev/urandom，`cli/main.ts` 的受管 .io 改命名管道。登录任务去掉三天上限、配置重启；Windows 原生 launcher 取实例锁、传实际句柄容量，替换 flock/RLIMIT_NOFILE。runtime/launcher.ts 的 symlink+rename 改实例内持久记录的原子指针切换；`artifact-store/delivery.ts` 的 O_NOFOLLOW、link 和目录 fsync 改基于打开句柄的重解析点检查、文件 ID、独占发布及平台持久刷新；不能证明原子覆盖时走独立副本。Windows 绑定若需 windows-sys，随代码更新 tree-proxy/Cargo.toml、Cargo.lock，备好离线缓存供 cargo --locked 使用。
- **本地证明**　测试包 `apps/supervisor`。同 PID 换启动时间不认领，两实例仅接回原代理。和 TS 定向用例合计 ≤3 分钟：在已增量构建的宿主上跑 `cargo test --locked --manifest-path apps/tree-proxy/Cargo.toml <本次平台身份用例>`；有目标工具链时补 `cargo check --locked --manifest-path apps/tree-proxy/Cargo.toml --target <目标三元组>`（编译单计）。原生内核/服务行为由 F 验。

### Task-5 — 让第二系统保护设备钥匙和本人决定

Slice-2 · 退出 1、5、6 · Reasoning Medium (7) · Critical，Astra max

- **复用与新增**　复用 `system-integrations/darwin/owner-port.ts` 及 `cli/owner-output.ts` 的挑战语义、现有 owner schema 与 `engine/runtime/owner-control.ts` 验签。新增选定系统的秘密存储和可信本人客户端适配、按实例定位服务的绑定；Mac 走 Task-2 扩充的固定持钥程序与挑战契约。
- **动作**　Windows 使用 Credential Manager/DPAPI 及系统本人验证，Linux 使用 Secret Service 及系统本人验证（Linux 真机验证在 Stage-6）；配对设备身份和控制签名分用途。展示目标指纹/操作/影响，按原字节逐笔签短期挑战，锁定或系统取消有操作出口。公司模式可在本端当可信控制端；执行机只为其角色取得所需设备钥匙，不向会话提供老板签名。官方账号继续用其本机配置引用。
- **本地证明**　测试包 `packages/system-integrations`。测试后端分别回锁定、取消、为错误实例签名和有效结果，仅最后一笔原挑战能验证；采集命令/日志无测试秘密。正式系统提示保留到老板现场。

### Task-6 — 用可信 Mac 的构建公钥完成第二机首装

Slice-2 · 退出 1、5 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　沿用 scripts/package-macos.mjs 的构建输入、SignedBuild 与 Mac 更新器的既有签名链。给 `RawDeskUpdater` 增目标 OS/架构打包入口：从已批准的远端实际提交干净检出，按目标工具链交叉编译 tree-proxy、加入已核摘要的固定 Node 24 和所需引擎/CLI/守护/驱动。经 .build XPC 由实例的 RawDeskKeyAgent 签清单，沿用私钥与调用方校验。Task-6 用 1a 的输入端口和固定载荷即可施工；4/5 提供的实际二进制、服务模板和身份后端在 Slice-2/F 装配。
- **动作**　新清单版本的 artifactDigest 在 Swift 打包和目标端 launcher 验签共用规范：相对路径统一用 / 分隔，以 UTF-8 NFC 规范化，按 UTF-8 字节序排序，同规范名冲突即拒；沿用分帧、内容长度/字节和包络排除规则。权限只编码清单声明的普通/可执行位（0/1），两端从同一已签清单取值，安装端按能力落实，避免以 NTFS mode 或 Mac NFD 改写摘要。旧 darwin 清单继续走旧算法。Mac 展示 build-public-key.x963 的 sha256 指纹；老板独立核对后把公钥写入第二机本实例只读锚点。安装器先验 build-manifest.json 签名、平台/架构和完整载荷摘要，再发布版本、注册该平台服务并启动。包内的公钥不能替换锚点。第二机首装不新建签名机构。
- **本地证明**　测试包 `apps/supervisor`。用临时 P-256 密钥与假载荷验证两端黄金字节（含非 ASCII 路径和可执行位），错架构/错钥/改内容均拒安装；假服务管理器仅在验签后收到注册。测试不访问老板钥匙串或联网下载 Node。真机兼容混跑、验签安装与重启接回归 F。

### Task-7 — 双公司发件、收件与原派单共用一份确认协议

Slice-3 · 退出 2 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　复用 command-runtime/execute.ts、sqlite-store 的 outbox/current_rows/命令回执、conversations 的成员可见范围和 delivery、wakeups/mail.ts、assignments/work.ts。修改 conversations/mailbox.ts 的 recipients/workspace 公司守卫和 command-runtime/assignment-commands.ts 的 offeredTo/原派单查找：本机请求按旧规则；仅对具备经认证的配对地址和持有机引用的远程请求接入新分支。新增 peer-outbox、peer-inbox、peer-receive，使用 1a/013。
- **动作**　A 在一个事务登记原单、本机消息和发件意图。B 按经认证的来源公司/设备/实例、稳定代次和原号查重，在本公司事务一次提交收件、成员可见范围、点名唤醒及远端派单引用（A 地址、原单号、原岗、参与者、归属版本），才回执。B 的 assignments.deliver 按引用验证原接单人并将成果及发件意图同事务写 B 库，A 离线仍返回本机已收。恢复后 A 核交货人与原单关系，把交货写回 A 原单/原岗信箱再确认。待附件单记状态，保留原授权和各公司原账。
- **动作**　对话持有机排提交序；回执分本端提交、对端确认及逐岗消费。乱序留洞，原号同参补送回原结果、改参冲突，异源同号各入一次；重连换连接代次保留稳定来源。可取消确定未发项，可能已发仅核对。终态消息供成员补读，按原点名规则唤醒。
- **本地证明**　测试包 `packages/command-runtime`。两个临时公司库在 A 离线时走 B 的原派单引用交货，丢失确认后按原号补送，A 只产生一条交货；异源同号各入一次，1/3/3/2 序列依次补洞且唤醒唯一，同号改参拒绝。

### Task-9 — 岗位从原信箱交办并收到另一家公司的回货

Slice-3 · 退出 2 · Reasoning Medium (6)

- **复用与新增**　复用 `engine/execution/{company-commands,work-commands,round-messages}.ts`、`assignments/work.ts`、`sqlite-store/group-read.ts`、`cli/tool.ts` 与 3 的配对路由。新增 `engine/execution/peer-mail.ts` 及可恢复的持有机投递器，接 7 的两端事务与远端派单引用。
- **动作**　`conversation.send`、派单/交货公开入口保留原公司、原单、原岗及显式工作组；目标持有机核身份后调用原领域。查询分列本机接受、对端提交、岗位消费、待附件和缺口；对端离线仅返回已收到且调用者能读的内容。重新连上或原岗换人后从原号取回交货，待补材料另有状态，任务是否达标交给交办方。
- **本地证明**　测试包 `apps/engine`。一对真实临时库与可断开的内存配对端口，经 A 本地岗位令牌向 B 派单（远端收件地址在参数内），A 离线时 B 交回原单，A 恢复后投递，丢掉接收回执；补送不多记一条交货或终态唤醒，未收材料未出现在查询结果。

### Task-10 — 上传中断后能按原号只补缺块

Slice-4 · 退出 3、7 · Reasoning Medium (6)

- **复用与新增**　复用 `artifact-store/{delivery,pin-references}.ts` 的版本引用及既有持久分段思路，新增 `artifact-store/chunks.ts` 和仅含块收发的客户端子路径，供持有机适配器及 supervisor 调用。
- **动作**　以作用域、上传号、不可变版本和整件长度/摘要定位暂存，逐块校验、同步并持久记录实收位置后应答。重试返回已核清单/缺块，保留乱序；错块不推进、同号换内容拒绝。完成时独立读回长度和整件摘要，再原子发布内容。取消/失败回报已收及可续位置，临时存储按原作业回收。块传输走独立通道并接受背压。
- **本地证明**　测试包 `packages/artifact-store`。固定三块，中途关掉接收器重开；校核重复块、坏块及末块，发送清单只含缺的有效块，整件内容逐字节相同，同上传号换摘要失败。

### Task-11 — 把经核验的附件接到原信和资产读取口

Slice-4 · 退出 2、3 · Reasoning Medium (7) · Critical，Astra max

- **复用与新增**　复用 `artifact-store/delivery.ts` 的 register 与资产版本、`command-runtime/assignment-commands.ts`、原 `artifacts.read` 和 9 的信箱回执。新增 `engine/execution/peer-artifacts.ts`，由领域登记实收回执，消费 10 的块清单。
- **动作**　消息只含作用域版本引用，原路径不能当远程附件。持有机每次开启/续读重验身份、当前授权和版本；按偏移、长度返回实读范围、校验信息、下一位置和结尾。需要路径的会话用运行机的只读临时副本登记有效期，撤权停止新读并清理；无可用路径返回内容流或原因。收件机能验证有效可读引用或完整持久内容后才在公司库提交就绪回执；来源离线时只对确已留存的内容承诺可读。
- **本地证明**　测试包 `apps/engine`。临时根用假块通道走公开资产口，只有路径/坏块/半件时保持待附件，摘要通过才可分段回读；撤权后的新读和续读被拒。比对 Git 工作树、暂存区未变。

### Task-12 — 从同一基准改文件时保住两份内容

Slice-5 · 退出 4 · Reasoning Medium (9) · Critical，Astra max

- **复用与新增**　复用 `supervisor/start-tree.ts` 的 resolveWorkspace、`system-integrations/git/worktree.ts` 的根及文件身份核对和 `workspaces/trees.ts` 的登记。新增 `system-integrations/files/conditional.ts`、可注入的交换/同步端口及 Mac 后端、持有机操作日志及 `workspaces/files.ts` 端口。执行机日志只存动作证据。
- **动作**　所有 workspaces.* 先经同一持有机校验入口：以已打开的父目录和文件句柄核验最终身份，统一拒绝对 RawDesk 数据区、密钥区、老板私密库进行列举、搜索、读写、比较或导出。目录内受保护的项不返回目录名、内容或命中片段；符号链接、硬链接、目录改指和创建新文件均核真实对象或父目录，身份不明拒绝操作。list/find/read 按目标机解析根、卷、文件句柄/ID、相对名和基准；创建绑定父目录。条件写锁真实身份及目录项，持久化内容、意图、原子替换、目录同步、新身份回执。macOS/Linux 支持交换时核换出的原件；别名、同基准冲突或不能保证覆盖时留双方独立版本/引用。重启按动作号和持久证据核对，只有当前哈希相同仍属未知。标明原生工具有无写前基准和实际保护范围。
- **本地证明**　测试包 `packages/system-integrations`。临时目录通过别名从同一基准提交两个内容，能分别打开二者；在替换与回执间注入中断，丢弃可归属证据后查询仍为未知。在宽根中放入三类受保护标记，直接路径、符号链接逃逸、硬链接别名均读写失败；搜索不命中、目标内容不变。平台不支持安全替换的夹具产独立副本。

### Task-13 — 在目标设备比较并显式移交工作区

Slice-5 · 退出 4、7 · Reasoning Medium (7)

- **复用与新增**　复用 `system-integrations/git/{resolve,worktree}.ts`、`workspaces/trees.ts`、3 的配对通道、10 的分块客户端和 12 的持有机校验入口。新增 `system-integrations/git/transfer.ts`、`engine/execution/peer-workspaces.ts`、守护文件处理器，接 H-26 与 H-30 的老板只读 Git 视图。
- **动作**　find、diff、Git 读取和 transfer 的每个选定源/目标（含未提交文件）都经过 12 的同一持有机句柄校验。只在获准的目标根找文件或正文。普通目录读选定两版比较，Git 读真实提交/父引用、分支与 Diff。显式 transfer 指定源版本、所选未提交改动/文件及目标机。Git 传固定提交对象和所选改动，目标校验后返回新 workspace 引用，保留源目录、暂存区和其他实例锁。目标引用更新核旧提交，拒绝覆盖竞写。
- **本地证明**　测试包 `apps/engine`。用临时 Git 仓及普通目录经同一持有机适配器传到另一根，核父提交、指定两版 diff 和受保护文件别名拒绝导出；只带所选文件/未提交改动，双端可独立读取，源索引内容不变。

### Task-14 — 目标端口预览断线时给出明确失败

Slice-5 · 退出 4 · Reasoning Medium (6)

- **复用与新增**　复用 `device-transport/local.ts` 客户端查询、3 的已验证路由和 4 所遵循的宿主身份契约。新增 `system-integrations/ports/listeners.ts` 与 `device-transport/port-preview.ts`，产品仓按第 5 节取独立会话。14 先用 Mac 已有系统工具及模拟端口表跑通。4 为选中的 OS 提供实际枚举后端，Slice-2/F 装配。
- **动作**　仅在线目标读实际监听地址、端口与观测时间；预览能力绑定设备、连接代次、目标端口、会话和生命周期。HTTP/WS 及重定向重新经过绑定隧道，DNS、IPv6、回环地址不得落到发起机；无法保持此保证时终止并回原因。关闭会话、撤权或断网收回隧道。Agent 直接用已有目标宿主工具。
- **本地证明**　测试包 `packages/device-transport`。本机在随机回环端口 P 挂 LOCAL-MARKER，内存对端隧道在同一目标端口 P 回 REMOTE-MARKER，断言只读到后者；核重定向/WS 也走目标，撤权/断线后失败且本地请求计数为零。禁监听的沙箱将本地 listener 换成同一读口的计数替身，实际绑定在 D 核。

### Task-15 — 缺项不挡开轮，授权只进指定设备的指定业务

Slice-6 · 退出 5 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　扩 `privacy/{grant,injection}.ts`、`engine/execution/boundary-credentials.ts`、`owner-inbox/{item,questions}.ts`、`cli/owner.ts` 与 B-2 的一次性本人决定。新增 `engine/execution/peer-grants.ts` 和受信注入端口，消费 2 的配对权限。使用 1a 的 ScopeGrant.resourceKind。修改 grant.ts 的 grantRef、grantTargetId、wireGrant 与读投影：credential（含缺省）保持旧行键、旧签名与旧请求；browserIdentity 用独立行域和挑战目标，以免旧读者把浏览身份当业务凭据。同名两类可分别授权、撤销。
- **动作**　冻结本次所需的具名引用和授权版本，在实际连接按公司、设备、实例、业务、轮与版本再验；凭据仅经加密活连接送至本次目标进程内存，driver-host 不读全局环境取秘密，不进启动意图、缓冲、重放、日志或子会话。浏览身份只登记、查询、撤销设备/业务/引用的授权，永不交给进程环境或凭据解析器；实报「本构建尚无浏览实例运行时（Stage-5 交付）」。逐项缺失给 Agent 名称，给老板原聊天和收件箱同一授权事项；授权、拒绝、撤销均可结束办理。本人逐项授权后下次实际注入再验，预热/重连期间撤权也不能随旧进程带入。保持本机已授权路径。
- **本地证明**　测试包 `apps/engine`。同设备两业务、同业务两设备使用不同标记，只有一项签准；只一处收到一值，其余缺项仍准开轮，且能定位老板项。为同名浏览身份单独签准后它仍不进入环境，查询显示已授权及运行时缺口；撤权再连也拿不到旧值，落盘只含引用。

### Task-16 — 主机先预留预算再发出指定设备的启动动作

Slice-6 · 退出 5、7 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　复用 `engine/execution/{placement,prepare-round,dispatch,account-config}.ts`、`command-runtime/admit-round.ts`、`budget/{limits,reserve}.ts`、`occupancy/{accounts,attempt}.ts`。修改 placement.ts 对非本机 deviceId 和 account.registration.execution 的拒绝分支：远程仅在两者指向被准许的同一目标设备且账号匹配时放行，本机继续核原绑定。新增 `engine/execution/peer-placement.ts`；在 spawnWorker、start、replace 的原处理器传显式目标与工作区。
- **动作**　调用者选择机/目录/账号；主机固定实际公司、业务、岗位关系和代次，校验目标、可用能力和该设备账号引用，登记预留与启动意图后发一次性凭证。缺字段继续原本机路径，原机离线不自动改派；可取消等待或显式重选。到线只停新派/定时，照常收信；缺账号登录证据标未知，观测和切换沿用 H-39。重试先按原启动号核实，不能凭超时另扣或开第二轮。
- **本地证明**　测试包 `apps/engine`。临时库经派岗入口开本机旧请求和远程新请求；派送探针读到已提交预留和启动号，80%/100% 用原预算规则，重送不多预留，原有 Worker 的费用仍归原业务。

### Task-17 — 让无公司库的执行机用本机官方会话开轮

Slice-6 · 退出 1、5、6 · Reasoning Medium (9) · Critical，Astra max

- **复用与新增**　复用 `supervisor/{start-tree,host-capacity,host-pool,host-dispatch,cold-start}.ts`、`driver-host/{session,sessions,vendor-session}.ts` 及三个已接入的 driver 包。新增 `supervisor/peer-executor.ts` 与受信宿主的远程开轮接线。由 3 的执行机模式调用，先在 Mac 双实例闭环，消费 15 的逐项注入与 16 的凭证。
- **动作**　验证设备、获准公司、实例、活连接代次、账号、轮及启动号，用本机真实 cwd 和老板已登录的官方配置开树；按启动号只占一次本机容量，查原进程后发给可信宿主。拒旧连接凭证。丢确认先查原尝试，未知不发第二份输入。设备压力仅排新申请。启动失败、取消、超时、撤销要释放对应冷启位/尚未兑现的预留；可能已执行者保留核对。设备身份、能力、登录、队列及实占经 devices.status 报回，后台探测不能启动官方会话。操作能力取声明及实证。
- **本地证明**　测试包 `apps/supervisor`。模拟执行机根和确定性厂商在目标 cwd 写一次标记，重复凭证、缺回执和新连接持旧凭证各尝试一次；实际输入一份、启动号/预留一份、无公司库、无其他会话秘密。

### Task-18 — 离线的新会话 MCP 和 CLI 请求立即结束

Slice-7 · 退出 6 · Reasoning Medium (7)

- **复用与新增**　复用 `tree-proxy/mcp.rs`、`cli/tool.ts`、`engine/mcp/{server,identity}.ts`、`command-runtime/session-caller.ts` 与 17 的活树绑定。新增 `supervisor/peer-rpc.ts`，MCP 由代理、CLI 由本机会话令牌经守护转发；工具目录和调用身份仍由主机引擎处理。
- **动作**　改 tree-proxy/mcp.rs 的 HTTP 入队点，分支依据启动时认证的树绑定（本机公司树或远程主机树）。本机树保留先写 spool/mcp、引擎重启按原号补送。远程树按连接代次与守护同步检查本次发送资格；无连接立即回 HOST_OFFLINE，不登记待发项。改 cli/main.ts 的 scoped 分支：执行机 CLI 带岗位代次令牌连接本机守护，守护经配对通道找角色所属引擎；本机 CLI 沿用 connectLocal。cli/tool.ts 与 engine/mcp/server.ts 分开校验调用者实例和业务目标，仅对契约中支持的远程持有机操作及跨公司发信/交货方法放开对端地址，并复核已认证的设备、公司、授权范围；其他方法仍拒跨目标。连接上已发可能生效的命令保留原命令号及摘要，丢回应返回待核对；重连查主机回执。会话令牌绑定设备、实例、岗位、在岗代次。老板命令不能凭岗位身份转交。超时或终止清理等待者，不能取消已经发生的事实。
- **本地证明**　测试包 `apps/supervisor`。用两个入口真实编解码（岗位 CLI 令牌、MCP 请求）走内存链路。断前已发一条、断后各新发一条；重连只查断前原号，主机无两条离线命令，远程 spool/mcp 无对应新增记录，待答集合归零。另核本机树引擎重启补送一笔、未授权的远目标拒绝。

### Task-19 — 主机的批准只递交还活着的原工具调用

Slice-7 · 退出 6 · Reasoning Medium (9) · Critical，Astra max

- **复用与新增**　复用 `approvals/decision.ts`、`command-runtime/{managed-action,owner-authorize}.ts`、`engine/execution/{approval-request,managed-tool-admission}.ts`、`driver-host/permission.ts` 和受管包装。新增 `engine/execution/peer-approval.ts`、`supervisor/peer-decisions.ts`，改 supervisor/host-tools.ts 的 PreToolUse 和受管 git/gh 包装调用：本机树取 writers.get(companyId)，执行机树按认证绑定走独立通道回主机审批，执行端只答仍活的原请求。
- **动作**　主机验本人决定、规则/目标版本、设备与实例、岗位代次、轮、调用和参数摘要，消费批准、登记放行意图后送回原回调；执行侧再次核原连接、有效期和调用尚待答，仅交付一次。放行前撤销/超时/断开关闭请求，外部效果为零。放行后才失联按动作号查外部结果，未明留事项，不能持旧批准再试。驳回带原因为原岗来信。回调/受管路径的覆盖随驱动版本陈述，不给原生旁路加拦截保证。
- **本地证明**　测试包 `apps/engine`。可控工具在独立计数文件写标记，对活请求批准并重送、到期、驳回、放行前断线和放行后丢应答逐项断言；实际计次为 1、0、0、0、1，末项只核对。主机等待和执行端待答资源均有终态。

### Task-20 — 主机持久确认后才回收原轮分段

Slice-8 · 退出 6、7 · Reasoning Medium (9) · Critical，Astra max

- **复用与新增**　复用 `tree-proxy/spool.rs`、`driver-host/{checkpoint,reattach}.ts`、`artifact-store/raw-segments.ts`、`engine/execution/{archive,ingest,reconnect-actions}.ts`。新增 `supervisor/peer-streams.ts`、`engine/execution/peer-archive.ts` 将本机分段读取接至已认证传输。保留控制和原始流的独立通道。
- **动作**　掉线时原树继续产生帧，宿主保留协议游标，守护保留用量和待交文件。主机输出归档、控制和写事务各自接受取消或断连，业务层超时不能阻塞原树控制。无有效主机连接不开新轮（含队列、自循环）。慢读或配额到线用现有背压。重连按设备/实例、启动号、岗位代次、轮和各流的连续位置补原始帧、协议事件与用量；主机核分段并落盘、提交后回确认。回收取原有读者及主机持久确认的最小连续水位，缺口前止。错原树、缺终态和可能已发的命令维持待核对。永久失联或撤配对时，老板可对原轮及原请求调用 actions.reconcile（disposition: abandon）。复用 engine/execution/provider-requests.ts 的原号及已放弃记录，在同一公司事务中登记放弃、释放主机岗位占用，并通过 21 的预算端口结清原预留；先用既有预算端口的替身证明本项。保留外部效果未知、执行机待核对的缓冲；放弃不等于主机已收或远程进程已停。
- **本地证明**　测试包 `apps/engine`。小额度分段 1～3，断网期间原轮产出第 3 段，主机缺第 2 段或归档事务失败时不能删 2/3；补齐并确认后才释放。模拟热输出时控制仍可达，自循环没有新启动号。撤配对后重复 abandon，等待只结束一次，未确认段无删除回执。

### Task-21 — 原消费只结算一次，交回可离线打开的实物

Slice-8 · 退出 2、5、7 · Reasoning Medium (8) · Critical，Astra max

- **复用与新增**　复用 `budget/{settle,prices}.ts`、`assignments/work.ts`、`artifact-store/delivery.ts`、`command-runtime/assignment-commands.ts`，消费 11 的资产就绪、13 的 Git 对象/普通文件传输与 20 的原轮位置。新增 `engine/execution/peer-delivery.ts`，通过原领域端口提交。
- **动作**　按原消费号将用量按原公司、业务、账号窗口结算；流中预留与终态共享原账，缺项显式估算/待核对，后到实数只补差。按源提交号取得对应对象/PR；无远端走 git bundle，主机核完整对象后导入原仓的交货分支。普通产物按块落主机资产区。只有主机实收内容/提交可打开才在原派单、原岗信箱登记一次，外部完成与公司提交分别记证据。未到的成果可等原机；老板显式 abandon 后按原消费号以估算结清预留，和释放岗位占用在同一主机事务完成。迟到的实数仅补差，未知动作或未收文件保持原状态，不重开轮、不登记虚构交货。执行目录不自动镜像。
- **本地证明**　测试包 `apps/engine`。临时仓交回一个无远端提交，删去测试源引用后从主机交货分支读到预定内容；重送同一消费、交货与文件版本，断言一笔结算/一份信箱交货，另一个公司账无变动。失联样本重送 abandon 不二次结算，后到实数只出一笔差额。

### Task-22 — 从原岗联读水位、费用与恢复证据

Slice-8 · 退出 1～7、直接回归与运行义务 · Reasoning Medium (6)

- **复用与新增**　复用 `search-views/role-activity.ts`、`engine/runtime/company-views.ts`、`diagnostics/{local-log,control-timing}.ts`、`fixtures/upgrades/{current-reader.ts,previous-reader.ts,stage-2.mjs}` 与 `scripts/test-compat.mjs`。新增远程交付读投影、旧库锚定样本及阶段测试入口；前述信箱、归档、预算和交货处理器各持原写权。
- **动作**　从同一命令号查两台设备、两边公司、原轮/调用、双端确认及空洞、原岗实际消费、授权/审批审计、三本账和可读成果。区分设备离线、缺授权/附件、结果未知和确认已回收。分页/订阅游标固定原快照，重验可见权限；老板可信端与普通岗位各用自己的读口。指标采本机时间段、队列积压、缓冲与释放。日志与夹具脱敏，记录实测 OS/版本/认证；旧版能在现行公司库继续原有本机工作。以兼容窗口内新旧两端混跑验证协议交集，缺能力回明确结果，旧凭证不跨代重用。装配第 10 节 F 的压力、容量、现场取证选择器，与 B/D 分开运行。
- **本地证明**　测试包 `apps/engine`。从既有公司样本与只含标记的新回执查询原信箱、费用、资产、水位及未知原因。旧读者仍读写本机原信，当前低权限读口和诊断中看不到盲答或测试秘密，跨机耗时不相减双机时钟。

## 10. Verification

### Task Local Proofs

A 按第 9 节各自的文件选测，由施工者在交付前承担；含本次直接涉及的局部证明合计每项 ≤3 分钟。B 每次交付/返工增量构建后跑 `pnpm test --built --changed <交付基线>`，含依赖者、起进程依赖和 ≤20 秒的常跑集（含契约、边界、三个刹车和三家原信箱）。审查者只跑能够判断改动的定向用例。按改动做首审，返工只动已点名处由调度方核对，涉及刹车/公共契约/进程寿命的实质变化回 Neon。测试以独立预期、受控时钟/进度事件判定。机器时间超预算先减重复或拆样本。

测试启动清掉继承的会话环境；为试验生成专属实例号、根、短端点与服务名，测试代码显式关/等自己创建的全部树、宿主、子进程，finally 收回监听、计时器、临时挂载及锁。所有等待都有显式退出，测试不用固定 sleep 判成败；压力问题先在沙箱用缩小样本复现，修后在同一样本验证。B 后按测试临时目录前缀扫残留，发现即失败。失败文件先单独串行复跑，通过记误报并在 Slice 收口前修，同文件第二次误报移出 B 待修；仍失败只交回该文件输出。每次合入写已证明、未跑层次、已知问题。压力、容量与真实账号不挡 Task 合入。沙箱内用等价生产处理器+模拟边界；无真设备时不把 F 项计作通过。

### Slice Capability Tests

A 属交付前自测，每项 ≤3 分钟，施工者自负。下表只计交付至合入的 B+C+D+E 机器分钟，逐项相加。B 每次 ≤2，E 每 Task ≤1；「返工/接线」专供重跑 B，已计入总额。D 是 C 尚未取得的能力证据，有同候选同场景回执就直接引用，省下的时间留在本片。

| Slice | Task 数 | B 首次 | C | D 增量上限 | E | 返工/接线 | 预算合计 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 3 | 6 | 5 | 4 | 3 | 6 | 24 |
| 2 | 3 | 6 | 5 | 4 | 3 | 6 | 24 |
| 3 | 2 | 4 | 5 | 4 | 2 | 6 | 21 |
| 4 | 2 | 4 | 5 | 4 | 2 | 6 | 21 |
| 5 | 4 | 8 | 5 | 3 | 4 | 5 | 25 |
| 6 | 3 | 6 | 5 | 4 | 3 | 6 | 24 |
| 7 | 2 | 4 | 5 | 4 | 2 | 6 | 21 |
| 8 | 3 | 6 | 5 | 4 | 3 | 6 | 24 |

C 默认由调度方在收口时冷构建后跑 `pnpm test --built` 一次，构建单计。D 定向选本片文件，例如 `pnpm exec vitest run apps/supervisor/test/stage-3/slice-4/`。每片合并实进程样本，同一文件共用一组 A/B 进程，单个 Stage-3 `*.slice.test.ts` ≤20 秒。以 Stage-2 收口 Vitest 171 秒为参照，每片记录 C 整轮耗时（含常跑集、Rust），用上次读数加新增样本实测估计下次 C。若逼近 5 分钟，先复用进程、删重复启动；仍可能超预算时，3 的测试入口窗口在 scripts/test.mjs 按**具名文件清单**将已封口且本片未触及的 Stage-1/2 重型 Slice 用例转至 F。C 继续覆盖整仓日常测试、常跑集、当前片与受改动影响的历史路径。如需迁移，保留标准全量命令 `pnpm test --built` 给 F；3 新增仅供 C 的 `--slice-close` 选择参数，排除清单内的已封口重型用例。F 的全量入口显式包含该清单全部文件；记录 C/F 选中文件差集，禁止用目录通配跳过历史。F 全量与兼容仍限 10 分钟。超过任一预算须压缩重复或重拆用例。

### Stage Module Test

一次候选、同一组匿名标记贯穿，F 全部测试 ≤90 分钟，构建单计。真机部分只在调度方与老板在场时跑。先做下表「现场」第一个原生宿主实验，再以该系统跑双机压力/容量和后续真实任务；可将 30 分钟现场窗口分段使用。

| 项目 | 分钟 | 操作及证据 |
|---|---:|---|
| 冷构建后的全量及兼容 | 10 | `pnpm test --built`、`pnpm test:compat`。若 C 已转移历史重型用例，按具名清单核实本次全量实际选中每个文件。现行库由旧版按原操作读写，批准/费用不复活；验证当前引擎及 CLI 目录、生成物一致。 |
| 受影响的 D | 15 | 只补收口后又有改动的片及其实际调用边界。复用其他片的同构建原证据。 |
| 压力与背压 | 20 | 专属 `*.stage.test.ts`，按位置选测新增 Stage-3 压力/容量文件（`pnpm exec vitest run <本组.stage.test.ts>`）；整仓 `pnpm test --built --stage` 会选到历史阶段，分组计时不重复跑。Mac 侧 50 棵模拟树，兼任第二公司的低配机按低配档 20 棵；若另有第二台常规主机才按 50+50，记录热比例、控制/提交响应及缓冲回落；另用一个 1 GiB 附件中断一次，核只补缺块、两端最终摘要、额外传输量及时间。附件、树数、审批失联分开测。 |
| 低配机容量 | 10 | 同一低配机切独立执行机根，以 20 棵模拟树报告整树实占、RSS/句柄、预留、容量排队、控制及释放。记录在用峰值与取样窗口，按真实峰值 ×2 复核 50/20 与单附件建议量，无实测样本时按阶段上限 ×2 说明取值。50/20 是复核后的测试档参照，不再对建议测试数翻倍。五台 500 岗只作设计参照。 |
| 老板在场的真实联验 | 30 | 按下列现场步骤，直接引用已取得的同候选回执，三家/双账号及换退版的受影响路径在这个窗口核对。任务和账号提前分给两台电脑，让三家开轮、原轮插话及打断直接产出下列场景的回执。 |
| 余量 | 5 | 给失败定位、缺项复读或真实确认。超预算须缩减重复场景，不延时。 |
| **合计** | **90** | 正常使用下数据错、丢失、越权、控制失灵退回对应 Task；压力/容量只报读数、个别失败及原因，记录已知问题。 |

**现场步骤（共 30 分钟）**

1. **签名件与原树，4 分钟，退出 1。** 老板在可信 Mac 核构建公钥指纹，第二机只读锚定后验包。记录提交、系统、架构、摘要和实际运行版本。用系统服务管理器重启守护，核原代理/官方 Agent 启动身份、原管道输出及接回记录；该系统注销/登录后的存活或退出范围按实测陈述。取不到原树接回证据时本项待验。
2. **双公司，6 分钟，退出 1～4。** 以预置的两家公司核指纹、本人配对，A 交单，B 在 A 离线时交货，恢复后回原岗。核同基准两稿、移交引用、端口标记、双端水位，再撤权验证旧连接拒新操作。1 GiB 续传在独立压力项计时；此处只联读其实际摘要与缺块记录。
3. **低配机，13 分钟，退出 5～7。** 在无公司库的执行机根重新配对，岗位选该机、账号和目录完成一份真实工具交货。三家按现场已装组合分布在两机，直接用这批开轮的原轮号同时取附件读证据、插话和打断回执，记所测权限模式；低配机至少有一个真实官方工具结果。先缺两类引用照常开轮，核 Agent 缺项与老板事项。老板逐项授权后，只有业务凭据临时注入；浏览身份仍不进入环境，读口显示已授权及「本构建尚无浏览实例运行时（Stage-5 交付）」。从主机批准/驳回原请求；断连观察原轮继续、两类新调用 HOST_OFFLINE。恢复后核分段回收、扣费、交货及主机可读成果。可控超时、放行后丢回执、权限模式的其余边界引用 D 的同候选证据，未实测组合标未知。
4. **双账号与自迭代，7 分钟，直接回归。** 从前三步的实际轮次核两个账号的设备绑定与账，保留 Mac 的本机在途工作。老板在可信端办同一候选的自迭代合并、签名切版与退版，计入观察、本人确认及实际测试；自迭代构建耗时单计，不占 7 分钟，更新器只跑 test:compat。核新旧两端混跑的协商与旧程序读写现行库；旧候选记录只作对照。

阶段只申报跑过的配置；可预置材料和构建，把真实测试耗时计入所在项。正常功能未取得证据，列明阻塞项。压力/容量记录机器、版本、实际规模、峰值依据、P99、最大值、失败个数、原因和回落情况，不把读数设成通过线。Agent 核协议、库、进程、文件和阶段读数；老板负责官方登录、系统本人确认与交办方的业务判断；外部证据取自原生服务管理器、官方程序和实际工具结果。

## 11. Exception Routing

| Owner | 触发与处置 |
|---|---|
| Blueprint | 基线已有同义能力、路径走不到、写面冲突、依赖或测试预算不成立，附 Task、实际符号/用时，改复用、接线或拆分。共享契约按基础/执行面分别回 1a/1b 的独占窗口重新生成。 |
| Architecture | 第二系统无法保持代理/控制密钥边界、配对身份不可验证、已放行不能按原号核对、条件写无法保住两版、需要改权威存储或旧版可写保证，附系统组合、原始证据和受阻退出。局部缺能力先按已定的独立副本、未知或待核对返回。 |
| Product | 需改变谁能配对、缺授权是否开轮、离线开新活、谁判断交货或数据归属，附绑定 Atom 与具体反例。 |
| 调度方 | 确认老板可提供的第二系统，安排本人/登录、可信 Mac 的公钥交接和联验窗口，交产品仓第 5 节接口。缺真机/本人时只挂对应 F 项；沙箱可证任务照图推进。 |

阻塞写 `BLOCKED`，附 Owner、Gap、Evidence、Blocks、Required Resolution。Neon 审查风险和实际代码路径，调度方判合入及阶段退出。

## 12. Completion

1a 后即可建配对、信箱和块通道；1b 同时给工作区与远程轮次冻结契约。7、9、10、11 交付双公司原单和附件，12～14 连接在线工作区与端口。3 与 15～17 在 Mac 组成无库执行机，18～22 验控制、断线、结算、交货及兼容。4、5 和 6 的第二系统产物在 Slice-2 与 Stage F 单独汇合。8 个 Slice、22 个派工项（原 7/8 合为 7，原 1 拆为 1a、1b），七项退出映射见第 6 节。阶段收口需要同一候选的功能回执、直接回归、运行义务和现场证据。

READY
