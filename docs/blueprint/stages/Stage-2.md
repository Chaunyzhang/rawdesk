# Stage-2 — Execution Contract

## 1. Authority

| 项目 | 依据 |
|---|---|
| Stage / Status | Stage-2 · 三家 Agent 接班与多方协作。**READY** |
| Stage Contract | 七项退出条件、本机实验与直接回归取自按老板 2026-12-02 计价决定更新的[冻结契约](../../architecture/stages/Stage-2.md)。各段承接的旧功能见[路线图](../../architecture/ROADMAP.md#核对旧功能清单)。 |
| Requirements / Binding Atoms | Requirement-1、2、3、4、5、8、16。本段绑定的行为、施工者和证明见第 6 节。[产品定义](../../product/Product-Definition.md) · [产品原子](../../product/Product-Atoms.md) · [引擎原则](../../product/引擎原则.md) |
| Decisions / Architecture | Decision-1～4、6，Decision-5 的声明式预设和 Decision-7 的本机身份。Claude 拦截和计划回收取重开后冻结的 Decision-3。[架构入口](../../architecture/README.md) · [决定](../../architecture/DECISIONS.md) · [领域与操作目录](../../architecture/ARCHITECTURE.md#领域对象与唯一写入口) |
| Engineering Standards / External Services | 本机单写、控制连接、查询水位、本人确认、版本兼容和发布设置。厂商能力按官方程序版本、认证模式和实测连接登记。[工程规范](../../architecture/ENGINEERING_STANDARDS.md) · [外部依赖](../../architecture/EXTERNAL_SERVICES.md) · [技术栈](../../architecture/TECH_STACK.md) |
| Operational Baseline / 分工 | 实验沿用本机日志、提交水位和安全审计。老板 2026-12-02 确定普通后端施工交 Sol，难逻辑和重要模块交 Astra。本机简单界面由 Opus 施工，正式界面由 Air 上的 Opus 制作。具体派工见第 8 节。[运行记录](../../architecture/OBSERVABILITY.md) · [Stage-1 蓝图](Stage-1.md) · [对齐记录](../../../对齐记录.md) |

## 2. Objective

老板能在公司架构图上找到正在干活的岗位和临时 Worker，打开原聊天纠偏。上级能让 Claude Code、Codex 和 agy 在同一份派单上接班，选择带进度或清空，再从原岗位收货。岗位自己决定如何讨论、等谁、何时返工和是否达标。公司能按发生项和预算持续运行，老板能查到每次开轮、批准、扣费和交付的来源。由在用的 RawDesk 组织这次开发，并在原实例用出它交付的改进。

## 3. Entry State

**Repository Reality**　本工作树的起点为 `3ca78d3`。根清单已有 Node 24、pnpm 工作区及 `gen:contracts`、`build`、`test`、`test:compat`。下文标「新增」的是拟建落点。已有调用链如下。

| 现成入口 | 此处已有的实现和本段要接的接口 |
|---|---|
| 建公司 → 交办 → 收件 | `presets/default/`、`organization/src/{preset,workers}.ts` 实例化稳定岗位和关系。`conversations/src/{mailbox,delivery}.ts` 已有成员版本、点名、逐岗回执及纠偏。`wakeups/src/mail.ts` 合并待唤醒。桌面以 `organization.read` 找公司，CLI 和 MCP 共用公开目录。现有业务登记一个工作区，组织快照还不能表达同岗多组。 |
| 接单 → 开轮 → 回报 | `apps/engine/src/execution/{wake,dispatch,ingest,intervene}.ts`、`command-runtime/src/{admit-round,assignment-commands}.ts`、在岗和预算领域已有尝试、预留、结算、派单及回执。`apps/driver-host/src/{session,checkpoint,engine-link}.ts` 接 Claude SDK。`apps/supervisor/src/start-tree.ts` 解析目录、挑战原树，Rust 代理持有实际管道和分段。目前启动装配读取实例根的 `execution.json`。 |
| 工作、记忆、老板控制 | `assignments/src/work.ts` 已有派、领、交、打回。`workspaces/src/trees.ts`、`artifact-store/src/delivery.ts`、`memory/src/{originals,relations}.ts` 提供持有者和来源。现有预算、隐私、审批、老板事项及桌面受限 IPC 提供三个刹车。已有 `Intervene`、`DecisionCard`、`OwnerItems`、`Workers` 等叶组件，须经实际入口接入。 |
| 公司库、旧版与新构建 | `packages/sqlite-store/migrations/001-company.sql` 至 `005-mail-read.sql`、`writer.ts`、`read-worker.ts`、`writer-epoch.ts` 已有按序迁移、条件写、信箱索引及交锁。`apps/engine/src/runtime/`、`apps/supervisor/src/runtime/`、`fixtures/upgrades/` 和 macOS 打包脚本已有基线、选择与兼容路径。 |

**施工入口与实测交接**　本树 Stage-1 源码起点为 `3ca78d3`，其中宿主尚有临时放行。`6b71a21` 已接桌面原聊天，`ea4c520` 的后端接线经 `ebd5eb2` 修正了插话未发的回执（宿主回 `notSent`，引擎调用 `mailNotSent`），已并入 `0daf9a1`。Task-34 的正式回调代码见 `e09ee01`。开写 7、8 前要在实际施工基线查到 Stage-1 Task-34、25 的 `pre-tool`、`reattach` 及树代理的保活接线，核旧宿主退出后原 CLI 和管道仍在。17、33、36 使用 Stage-1 Task-36 已合入的固定持钥程序。交接记签名构建、源码、上一健康版、公司库水位及原请求回执。接口协调第 62 条已有八项真机通过。第 72 条由 `ca9e926` 修复，已合入 `build/int2`。交接时核工具运行或审批待答期间引擎立即向宿主递交插话。第 73 条的普通终端实测中，计划回收、强杀不接回两组通过。强杀后接回时，CLI 已收束原回调，原请求只记 `unconfirmed`（未确认），工具未执行，Agent 再次调用取得新卡。按实际施工基线核修复，按受测组合交接证据。

现场准备一台 Mac、随包 Node 24、三家已登录的官方程序、可丢弃测试公司、一个支持多订阅组合的两份真实账号引用、能比较的两版宿主及厂商程序、获准的同源仓和老板本人确认。取 Stage-1 Slice-2 的首轮和窗口对照、Slice-4 的轮中记录、Slice-6 的回收记录，按实有组合复用。缺项由第 7 节指定的试验补齐。[驱动与登录依据](../../architecture/EXTERNAL_SERVICES.md#三家官方程序)

## 4. Target State

| 从哪里判定 | 达到退出条件时看到什么 |
|---|---|
| 1 · 组织与设定 | 默认四级和老板改成的扁平组织各有真实交货。桌面和工具都能改关系、回退版本、引用具名配置及安装更新分享 Skill。CEO 的实际 cwd 是办公室，业务可选两个文件夹和一个仓库。老板收到改动明细，撤岗前的信箱、交货和账目能查，未读交货能回原信箱。 |
| 2 · 接任同一派单 | 上级实际启动、关闭、重置、carry 和 clear 下级。三家新旧会话、唯一在岗代次和两次回原单的交货对得上。新代只能领确知未发的信，旧批准失效。 |
| 3 · 空闲和换版 | 空闲释放后原账号同号恢复。自循环先由旧宿主收束原请求，新版核实程序、会话和水位后只开一次下一轮。阻碍移交的具体工具、审批或未确认输入可查。 |
| 4 · 玻璃工位 | 架构图进入三个 Harness 及临时 Worker 的原聊天。分得清厂商接受、原轮消费、下轮排队及待核对。能单独打断原轮，工具和子项各有终态、占用和逐组合审批覆盖。 |
| 5 · 协作与唤醒 | 跨级群按点名叫醒，竞争领单只有一位成功者，返工和交货回原岗。提问、撤回、转请意见和老板答复能回原处。盲评按发起者选择揭示，条件、日程、自循环和外部事件有可回读的唯一发生项。 |
| 6 · 账号 | 两个真实订阅在支持组合上各自运行、刷新。agy 在同共享根串行初始化。额度耗尽或登录失效时仍逐封收信，恢复只兑现一次。H-39 的显式换号或改用 API key 可继续原任务，按原、新账号分别核账。 |
| 7 · 三本账 | 业务轮在业务和公司账共用消费号，公司级工作记公司和适用账号。花费按模型分项 token 乘价格表，订阅窗口另看百分比。80% 一次提醒，100% 停该范围新轮，在途和收信继续。原用量、估值、价格版本及补价差额均可按消费号复算。 |
| 阶段退出 | 老板在在用实例本人批准真实 PR，按远端实际合并提交换签名构建、兼容窗口内退版、继续写当前库。真实 SDK 的两档容量、正式代理的单树 1 GiB 和两组 50 棵负载均有现场读数。[退出条件与验收](../../architecture/stages/Stage-2.md#退出条件与验收) |

## 5. Scope

**Change Set / Creation Set**　扩已有公开操作、公司库、宿主和桌面。新增两个官方驱动包、Skill 的本机扩展领域和各 Task 点名的模块。schema 与迁移分四批冻结，沿用同源 TS/Rust、旧客户端兼容和包导出约定。领域短路径如 `organization/src/…` 均从 `packages/domains/` 起算。非领域包简写从 `packages/` 起算，应用简写从 `apps/` 起算，桌面 `renderer/`、`main/`、`preload/` 均相对 `apps/desktop/src/`。[项目依赖方向](../../architecture/PROJECT_STRUCTURE.md#依赖方向)

**本机界面交付**　本机在已有 Roster、聊天、事项和 Budget 上接最少的操作、数值和回原信链接。全局组织架构图、岗位看板、成果展示、依赖图的正式呈现和用量面板设计均由界面那边做（Air）。Task-29 交付查询与稳定地址，供 Air 接入。退出 1 的看板和退出 4 的架构图在 Air 成品接到同一实例后联验。各 Slice 可先用现有入口核实底层事实。

| Implementation Shape | 唯一写权、依赖与副作用 |
|---|---|
| 桌面、CLI、会话 MCP → 引擎 | 普通动作从一个操作目录进入同一处理器。连接给出主体、业务和代次，渲染进程只拿受限 IPC。老板普通决定由老板身份做，签准、驳回不可逆动作及改刹车沿用可信端单次本人确认。 |
| 写线程 → 领域 → 发件箱 | 复用每公司单写和原命令回执。各领域按本域版本决定变更，跨域经公开端口在同一事务提交。先记发送意图再对外执行，可能已发的写操作按原号核对。查询、订阅、日志和统计均只读已提交事实。 |
| 组织、扩展、工作区 → 在岗 | 组织持有作用域、职责和期望版本。扩展持有 Skill 安装位置、内容版本及分享结果。工作区持有根和文件身份。在岗持有代次、已选账号、实际生效版本和首次生效轮。设定及授权按本次执行绑定，新关系不改写旧账或历史权限。 |
| 对话、清单、唤醒、老板事项 | 对话决定发言顺序、可见范围和逐岗消费。清单决定版本化领取、待办及依赖。唤醒持有条件、日程、来源游标和发生项。老板事项持有提问、转请与答复，答案写回来源对话。 |
| 守护 → 树代理 ↔ 可信宿主 | 守护分配设备启动位、核实进程身份。代理持有每棵树的系统句柄、数据及独立控制端点。driver-host 按厂商和兼容版本承载会话，独占发送和获准决定的编码。厂商映射提供带来源的事实，引擎按能力声明执行。 |
| 凭据、审批、预算、记忆 | 隐私控制工作提示与业务凭据注入。审批核对原动作并消费一次批准。预算独占预留、结算、分项 token 计价及补价差额。在岗只交官方读数。交接显式引用记忆原文和工作区文件版本。Agent 自行访问本机文件沿用系统用户权限。 |

**Preservation / Direct Regression**　保留原岗位、会话、工作树、未读、旧批准、账目及写代次。在用实例继续走 Stage-1 的双 Worker、本人合并、签名换版和退回当前库的路径。此前的恢复和签名故障记录按受影响面引用。[直接回归](../../architecture/stages/Stage-2.md#直接回归)

**Explicit Non-Scope**　本段边界是一台 Mac 上的一家公司。跨设备与第二种系统属 Stage-3，完整记忆检索、预览和从消息分叉属 Stage-4，浏览器与桌面操控属 Stage-5，三平台发行及长跑属 Stage-6，本地模型放到首发以后。第三方插件宿主、额外厂商、行业流程、agy 多订阅目录实验、同订阅约 20 会话和停派时 1000 封信压测沿用路线图的归期。[范围外事项](../../architecture/stages/Stage-2.md#范围外事项)

## 6. Traceability

退出编号沿用冻结契约。同一 Atom 在不同需求下只取本段绑定的行为。

| 上游义务与产品行为 | 施工落点 | 验证落点 |
|---|---|---|
| Requirement-1 · Atom-2、105，三个本机官方 Harness。Atom-70、93、100，压缩交给厂商，换人可携进度或清空，上级换人后照收，轮间释放再恢复。Atom-66，自循环安全轮界换版，更新保住在途工作。 | Task-6～11、21～30、34～36 | Slice-2、6～8、10、11。Stage 退出 2～4 和直接回归。 |
| Requirement-1 · Atom-51，定时、自循环和外部事件提供运行机会。Atom-74、86、112、118，支持组合可绑双账号，耗尽保留绑定，失效须官方重登，agy 单 Mac 单订阅。 | Task-18～23、25、26、32、33 | Slice-5、6、9。Stage 退出 5～7。 |
| Requirement-2 · Atom-31、32、38、67、76，按需开跨级群、派活、认领、转交、打回或交货，由交办方验收。Atom-92、93、109、117，统一岗位信箱、逐封合并、点名唤醒和跨代收货。Atom-119，岗位 Worker 能独立收信，原生子项挂父轮。 | Task-2、11～15、18、19、24、25、27、30 | Slice-2、3、5、7、8。Stage 退出 2、4、5。 |
| Requirement-3 · Atom-9、37、52～55、96、119、121，四级只是默认预设，Worker 为该预设末端，使用原生子代理的建议写在提示词，助手按需建。Atom-13、45，岗位挂 Skill、人设和 SOP，业务聚合文件夹。Atom-63、68、88、113，老板和 Agent 改组织、管理下级、版本回退并告知老板。 | Task-1～5、21、24～26、29、30 | Slice-1、2、7、8。Stage 退出 1、2。 |
| Requirement-4 · Atom-29、36、64，聊天交办，逐项要材料并说明原因，原聊天和统一事项同号，支持答复、转请及撤回。Agent 自行判断材料够不够。 | Task-12、16、17 | Slice-4。Stage 退出 1、5。 |
| Requirement-5 · Atom-10、11、26、41、56～60、71，架构图打开动态 Worker 和任一岗位，结构化聊天介入。正式架构图由 Air 使用 29 的读口和 30 的聊天地址。老板要求优先，长工具继续，上级能查看纠偏并决定是否通知他人。遇冲突的去向由预设提示。 | Task-2、8～11、13、26～30 | Slice-2、7、8。Stage 退出 3、4。 |
| Requirement-8 · Atom-3、62、65、99、108、116、118，业务和全局加可选账号刹车，岗位只统计。缺测估算、按窗口限派、补差和恢复均归原账。 | Task-6、8～10、19、21～23、31～33 | Slice-2、5、6、9。Stage 退出 6、7。 |
| Requirement-8 · Atom-4、5、69、104、107，老板私料留在工作提示之外，注入按业务授权。仅老板改刹车，原调用一次批准，驳回和原因回原岗，只在实测覆盖内陈述。 | Task-4、7～11、16、17、24、25、27、30、34、36 | Slice-2、4、7、8、10 和自迭代本人批准。Stage 退出 1、2、4。 |
| Requirement-16 · Atom-78、81、82、89，承接旧功能并沿用新仓实现。旧号 1、3～8、10、12、47、49、51、76 为组织、设定、Skill、账号驱动和聊天。13、17～23、26、29、78 为待办、自定状态、依赖、等待、卡片、提示和日程。41、43～45 为刹车、用量、多账号和停派。 | Task-1～5、8～10、13～23、25～33 | Slice-1～9。默认与扁平协作各交一份货，旧公司资产仍归原处。 |
| Decision-1、3、4 · 控制、宿主与会话 MCP。Decision-2、6 · 公司事务、投递和条件。Decision-5、7 · 声明式预设和本机对象地址。 | Task-1、4、6～14、18～25、27～29、34～36 | Slice-1～3、5～8、10、11。两项负载实测和回退需有真实边界。 |
| 四项运行义务 · 架构图/聊天/CLI，事件与日志，老板事项与安全审计，用量面板与实验读数。直接回归 · 在用实例和上一版读写同一公司。 | Task-11、13～19、23、25、27～36 及第 8 节接线 | 第 10 节同一批运行按构建、环境、账号引用和关联号取证。 |

## 7. Slices

每片从可操作的桌面或公开工具进入，接真实公司库。测试公司允许注入额度、时间和故障，厂商执行、账号刷新、程序身份与进程负载按实物取证。下列编号是能力归属，各片的代码可按第 8 节穿插交付。

### Slice-1 — 老板和岗位能改同一家公司的组织与设定

**依据与 Task**　Requirement-3、16，退出 1。Task-1～5，复用 Stage-1 能开轮的 Claude 岗位和派单。

**入口与路径**　老板在已有岗位列表选办公室，给一个业务登记两个文件夹和一个仓库。Agent 经 MCP 新建岗位、改关系、挂业务规则和具名配置。桌面与 CLI 读同一组织版本和变更事项。

**能力测试与通过条件**　默认组织派出 Worker 交货。在另一测试公司从默认关系实际改出扁平团队，也交一份货。同岗在两组有不同职责，以明确的组开轮。用不同文件标记及卷号、文件号核对 CEO 在公司办公室开轮，业务里的聊天和派单各在所选根开轮。办公室的公司级原文和消费没有业务归属，CEO 承接某一业务时按该业务计费。从桌面安装、用岗位 MCP 更新并分享一个带标记内容的 Skill，在所选位置装入分享的版本。再用两端分别读取 H-36 的版本回执。回退关系、人设及规则，再开下一轮，核对所用版本。撤一岗，仍可按原岗找信箱、派单、交货和账目。两处改动均能在「找老板的事」读到具体差异。首片可用已接入的 Claude，跨厂商实际生效的证据在 Slice-2 取得。

### Slice-2 — 三个官方程序能从岗位信箱开轮并回到原聊天

**依据与 Task**　Requirement-1、3、5、8，退出 1、4。Task-6～11。真实开轮接 Task-4、21、22 的执行配置、账号及启动位。

**入口与路径**　已绑定的三个岗位从所选工作目录领信，可信端消费许可，官方程序调用本岗 MCP，读含标记的文件并答复。老板从聊天补一句要求，再对另一个明确的尝试发打断。

**能力测试与通过条件**　逐组合记录主机、宿主构建、SDK/驱动和可执行文件实版、认证模式、目录身份、会话、尝试、厂商轮号或缺报。让三个真实厂商分别从提示里的版本化路径读取 Skill，以文件内独有标记和实际读取回报验证所选版本及首次生效轮。修改人设及业务规则，用同业务两个岗位、另一业务对照、撤回的旧指令和首次有效轮核实实际加载。只有提交或无法判断覆盖顺序时显示「已提交，生效待证」。用已运行的 MCP 进程树和工具回值核实岗位端点，记录 Codex 按名关闭多余服务的实测参数、agy 屏蔽结果或带全局服务的实占。复用 Stage-1 首轮、插话、取消证据，补缺的轮中确认及取消后厂商队列。区分 Codex 原轮接受与消费，agy 的来信在轮界才送，Claude 回显和实际消费分别取证。打断有原轮终态，迟到工具仍归原轮。按正式运行配置逐组合验证普通文件操作能在系统用户可写的第二个根完成，清单外回调即时放行，命中清单才等本人的批准或驳回。记录沙箱、厂商审批参数、可信项目规则和原生回调缺口。三家会话都能从同一聊天查回原请求。

### Slice-3 — 跨级群能分发消息、认领工作并向原岗交还

**依据与 Task**　Requirement-2、3、16，退出 1、5。Task-12～15。

**入口与路径**　用会话 MCP 开跨级群、调整成员并点名。两个岗位竞争领取同一派单，交办方转交、打回，接单者回复原派单并交回产物。从现有派单或交货记录点回原信。待办和依赖经工具登记并读回。看板上的未读交货在 Slice-8 与 Air 联验。

**能力测试与通过条件**　群成员按发言时版本各有信，只有点名者因该信被唤醒。未点名成员因同一执行作用域的另一对话开轮时读到原信，确认前旧缺口仍在。两个并发领取只产生一个领取者，冲突回执可查实际领取者。自定状态、转交、返工及交货均保留原编号、版本和原因。再开一个盲评群，揭示前分别用答复者、汇总人和第三位成员读历史、活动、通知及材料引用，只有前两者可读该答复。由指定汇总人揭示后相应成员收到一份，重复揭示不重投。收齐答复后只醒一次的证据归 Slice-5。

### Slice-4 — 一次提问或决定可从原聊天和老板收件箱办完

**依据与 Task**　Requirement-4、8、16，退出 1、5。Task-16、17，消费 Slice-3 的成员和来源读权。

**入口与路径**　岗位先向上级提问，再向老板逐项列所缺材料和原因。老板从原聊天转请一个岗位给意见，从统一收件箱作最终决定。另一个问题由提问者撤回。

**能力测试与通过条件**　原聊天和统一收件箱打开同一事项。收到提示音后点系统通知也能回到这张卡。用真实桌面开启系统通知及声音，重连后无重复提醒。受邀岗位能回复意见，尝试替老板作决定被拒。答复只回原问题和原岗位，原号可查，已撤问题从收件人的待办消失。在同一入口打开一张不可逆审批卡，仍经 Stage-1 的本人确认，驳回及原因可从原岗读到。普通卡的转请和答复写领域事件，审批决定及消费写安全审计。

### Slice-5 — 岗位可以等齐答复，再按日程、自循环或外部事件工作

**依据与 Task**　Requirement-1、2、16，退出 3、5。Task-18～20。等待收束接可信宿主和 Task-27、28 的真实占用。

**入口与路径**　汇总岗在群里通过 H-19 登记等待，工具立即返回等待号。可信端收束原轮。岗位用 H-20～22、37 设置带提示词的日程、自循环、一个由岗位登记的本机命令来源，并能修改、暂停或移除。

**能力测试与通过条件**　令一份答复先于登记到达，另一个答复与截止时间竞争，按不同来源去重，一次兑现且能读触发原因。检查原轮终态、运行位和可恢复进程在原轮终态后释放，后台工具仍活时能查到占用。用可控时钟跨一次夏令时重复或缺失时刻，核对 IANA 时区、遗漏策略和发生号。用真实入口各触发一次日程、自循环和外部事件，让来源命令重叠返回同一外部事件并在提交前重启，游标与发生项恢复后只开一轮，自循环的下一轮晚于上一轮终态。预算或账号暂停时，原发生项保留，恢复经同一预留入口兑现。岗位醒来如何处理由岗位决定。

### Slice-6 — 账号各自运行，停派后能原号恢复或显式换号

**依据与 Task**　Requirement-1、8、16，退出 6。Task-21～23。换号续做接 Task-25、26，credits 的本人授权和token 计价接 Task-32、33。

**入口与路径**　老板或 Agent 经 H-39 登记官方配置引用、绑定岗位。在支持多订阅的同一厂商组合上让两个真实账号各开一轮，刷新其一。另在一台 Mac 的同一实际状态根上启动两个 agy 会话。

**能力测试与通过条件**　核对两个账号各自的官方身份证据、工具端点和原账。agy 实测初始化最大并发为一，同启动号重试只创建一次，就绪后两会话可同时工作。分别触发额度耗尽和登录失效，保留绑定并逐封收信，失效时老板见一个具名重登事项。由老板在官方程序重登或等原窗口恢复，核验同账号后只重新准入一次。再让老板或 Agent 从 H-39 显式选同厂商另一账号，按所选模式继续原任务。改用 API key 也须显式选择。核对两边入账和原未确认动作。Codex 普通用量停用时，只有老板已开启 credits 且有独立可用限额才派新轮。故障输入可用该组合脱敏回报，双账号开轮、刷新、换号续做及 agy 双冷启均须真实。

### Slice-7 — 上级可以换掉执行者，继续收同一份派单的货

**依据与 Task**　Requirement-1～3、8，退出 2，联到退出 5。Task-24～26，复用 Slice-2、3 的信箱、派单和真实驱动。

**入口与路径**　上级 Agent 用 H-3～6 启动、关闭和重置下级各一次。在两次可回读的交办中分别用 Claude → Codex 携带进度、Codex → agy 清空替换，同一派单始终指向原岗位。上级自身换会话期间，下级仍能交货。

**能力测试与通过条件**　每次记录原代、新代、账号、厂商会话、原派单与首轮实际输入。carry 中核最新纠偏、必要约束、已证进展、未决项和来源。clear 首轮只给岗位设定、信箱入口及查记忆工具。新代从原岗领确知未发的信，已发未确认的在原尝试可查，已消费的只作历史，同一封不重发。用旧批准及旧会话令牌请求新代动作均被拒。两份货分别回复原单，交办方能选择接收或返工。调岗、换人和清空之后历史原文、文件版本及老板驳回仍有原归属。

### Slice-8 — 架构图能查活工具和子项，空闲及换版不丢原会话

**依据与 Task**　Requirement-1、5、8、16，退出 3、4。Task-27～30。读取实际运行用 Slice-2 的映射，自循环用 Slice-5 的发生项。

**入口与路径**　本机先用已有岗位列表验证同一稳定地址。由界面那边做的架构图及看板接入后，老板从图上点开三家岗位和临时 Worker 的聊天、从看板点未读交货回原信箱，查看原工作、审批、子项和后台负担。两轮之间释放一个可恢复的进程。另在有活审批或长工具的自循环岗位准备候选版本，在轮界送一封新信。

**能力测试与通过条件**　Claude Task、Codex 各取一次真实父子调用。agy 保持父连接在线，覆盖批准、自然结束、单独停止、整轮打断和嵌套。每项记开始、输出、终态、执行前审批、停止对象及用量来源，只有整轮停止可用时由调用者选择。让前轮子项输出晚到后轮，仍能打开原父轮。未完工具、子项和审批仍显示占用。证实空闲才释放，来信后以原账号、原厂商会话号恢复。自循环换版时先显示阻碍和旧持有者，旧宿主答完原调用并交出独占，新宿主握手后只有新一轮消费新信。记录两轮实际宿主、SDK/驱动和厂商版本、进程身份、原输入、工具效果、费用和水位。切换的是实际加载的版本。全程查询不到两份写权。

### Slice-9 — 老板能解释每一笔估算、停派和补差

**依据与 Task**　Requirement-1、8、16，退出 6、7。Task-31～33，复用三家驱动的实际读数和预算入口。

**入口与路径**　老板在既有 Budget 设置账号金额限额及 credits 开关和独立限额，读一行订阅窗口百分比。通过 CLI 调用 `budget.read` 查看三本账，取一个 API key 轮的原始 token 明细和适用价格表，用 `pricing.publish` 补适用价格，再由同一消费号读回差额。

**能力测试与通过条件**　用同厂商两个可比报价和一份含输入、输出、缓存的 token 明细开真实轮。先核缺价时最高的整份报价，再按各分项用量乘适用单价求和独立复算。补价并重送，只追加一次差额，原估值和来源可查。业务与公司同记同一消费，公司级办公室轮只记公司及适用账号。订阅窗口单列百分比、时点与依据。受控读数分别达到 80%、100% 时，核一次提醒、停新派送和定时、原轮收束及逐封收信。恢复仅兑现一次原发生项。用 Slice-8 真实父子样本核已含、独立与待核对的分项。

### Slice-10 — 多会话宿主回收、树代理实际停读时仍能控制原请求

**依据与 Task**　Decision-1、3、4，两项必做实验和运行义务。Task-34、35。两组独立取证，各自接线完成即可进行。

**入口与路径**　一组在同一个 driver-host 装载真实 Claude SDK，另一组通过真实本机客户端、发布设置的写线程和正式 Rust 代理发暂停、取消及审批回复。

**能力测试与通过条件**　① 同一宿主分别承载 **10、20 个会话**，各组送 MB 级工具结果，测 RSS、回调尾延迟、最大值与超时。不同会话分别挂起 `PreToolUse` 和 `canUseTool` 后计划回收。前者和移交前新来的回调由旧宿主答完或到期答 deny，后者由新宿主接回同一 CLI 按原号续答。以活管道、PID/启动时刻、后续输出、获批调用一笔标记及过期零标记核实连续性。结合每宿主 512 MiB 目标和各组回调读数落定实证容量，超载只排新位并等安全点回收。

② **单树真实 1 GiB 一组，50 棵模拟树 10% 和 30% 热两组**。单树组写满真实 1 GiB 未确认额度，核对停读、恢复后 engine 与 archive 从原水位追平。50 棵组每树额度 32 MiB，输出记录实际额度。每棵使用正式代理，负载侧可模拟厂商。其间有一次并发备份（正常使用会遇到），在发布用 WAL、FULL、fullfsync 下压慢消费者直至代理真的停止读取，不另加人为慢盘。三组合计 ≤ 20 分钟。记录入口排队、本机控制回执、持久提交、厂商应答（如有）和原轮终态的分段时间，每组报 P99、最大值、超时数及主线程最大停顿。50 棵/30% 热下本机控制 P99 ≤ 100 ms，关键提交 P99 ≤ 50 ms、普通提交 P99 ≤ 200 ms，引擎、宿主、守护事件循环任一次停顿 ≤ 50 ms。报告引擎、宿主、代理内存和实际未确认字节，恢复读取后从原水位补齐。以上数值是读数：超标或个别失败记入已知问题并归口第 11 节，不判整组不过；只有数据错、丢、越权或控制失灵才判不过（见[测试的目的](../../architecture/ENGINEERING_STANDARDS.md#测试分层规模与时间预算)）。[性能目标](../../architecture/ENGINEERING_STANDARDS.md#性能目标与资源上限)

### Slice-11 — 上一健康版能接回当前库和原有工作

**依据与 Task**　Decision-1、2，Stage-2 直接回归。Task-36，复用 Stage-1 更新器和签名、回退、开发实例。

**入口与路径**　把 Stage-1 公司副本升到候选，写入本段的新关系、逐岗收件、审批和账目，由保留的旧健康版实际打开该库并回复既有岗位。

**能力测试与通过条件**　同一提交序上，新端能解释新事实，旧端能读写原信箱和已知操作。未知事件留原文，未知待执行项留原号并保留。退回后新信、审批消费、费用和工作树仍在，盲评未揭示的正文仍按获准范围读取。再由新版接回，能读回退期间的新增信及原先的未决项。实际 PR、三个在途请求和原实例换版在第 10 节一次联验。

## 8. Execution Graph

**Parallel Work Recommendation**　36 个编号 Task 中，普通后端由 Sol（gpt-6.2-sol，high）负责 5 项，难逻辑由 Astra（gpt-6.2-astra，high）负责 14 项。Astra 用 max 负责其余 11 项后端任务，包括冻结共用接口的 1、6、12、31，以及标 Criticality 的 4、7、11、25、28、32、36。4 同时负责公司级预算预留和在岗代次。6 项本机简单界面及桌面接线由 Opus（Claude Code）施工、Neon 审查。正式界面由 Air 上的 Opus 制作。后端公共接线由 Astra 用 max 施工。接线窗口及 Air 外部交付单列。每个施工会话用独立工作树及 no-pitfall。

**在用实例怎样组织施工**　交接前可先在外部 Codex 工作树起草不依赖实测的接口和实现，记录实际执行者。Stage-1 在用实例可派单后，由实例内 Claude 负责人开本段工作单、派给岗位、收提交和审查回执。三家驱动尚未接通时，1～12 及其并行先行项（如 21、22、35）中，派给 Sol/Astra 的后端任务由外部 Codex 执行，本机桌面任务交 Opus，Claude 岗位追踪同一单并收货。9 与 7、21、22 接通、候选在用实例真开一轮 Codex 后，下一张可开的 Codex 单（优先 13 或 14，已开则取下一未开单）直接交实例内的 Sol/Astra 岗位。agy 接通后 Neon 同样接原单审查。Air 的交付按原单回复。第 10 节的真实 issue 在这个实例内由两个实际 Worker 开发测试、交货、本人批准及换版。交接前的外部草稿保留其真实来源。

| Task | 开写所需的 Task 或实测结果 | 执行者 → 代码审查 | 独立产出 |
|---|---|---|---|
| Task-1 | Stage-1 源码 | Astra（max） → Opus | 工作区增量、组织与 Skill 契约、006 迁移 |
| Task-2 | 1 | Sol（high） → Neon | 可回退的组织、岗位、具名设定与变更事项 |
| Task-3 | 1 | Sol（high） → Opus | 本机 Skill 安装、更新、分享 |
| Task-4 | 2、3 | Astra（max） → Neon | 多根、公司与业务归属、设定生效 |
| Task-5 | 1 | Opus（Claude Code） → Neon | 现有岗位列表的选根、改组织和 Skill 操作 |
| Task-6 | 1 | Astra（max） → Opus | 三家会话、运行控制、账号及证据契约，007 迁移 |
| Task-7 | 6 · 上段 Task-34、25 正式代码合入 | Astra（max） → Neon | 多会话可信协议端和逐会话检查点 |
| Task-8 | 6 · 上段 Task-34、25 正式代码合入 | Astra（high） → Opus | Claude 既有 SDK 接入公共证据、设定和原轮控制 |
| Task-9 | 6 | Astra（high） → Opus | Codex app-server 协议映射与回放样本 |
| Task-10 | 6 | Astra（high） → Neon | agy ACP 协议映射与回放样本 |
| Task-11 | 4、6、7 | Astra（max） → Neon | 原尝试的投递、打断、审批与未知回报核对 |
| Task-12 | 6 | Astra（max） → Opus | 群聊、事项、清单和唤醒契约，008 迁移 |
| Task-13 | 2、4、12 | Astra（high） → Neon | 成员版本、逐岗消费、盲评揭示与读权 |
| Task-14 | 2、4、12 | Astra（high） → Opus | 领取、转交、返工、自定义待办与依赖 |
| Task-15 | 5、12 | Opus（Claude Code） → Neon | 现有派单、交货到原信的链接 |
| Task-16 | 12、13 | Sol（high） → Opus | 同一事项的材料、转请、答复、撤回与通知意图 |
| Task-17 | 5、12 · 上段 Task-36 合入 | Opus（Claude Code） → Neon | 原聊天/事项卡及必要系统提醒 |
| Task-18 | 13、14 | Astra（high） → Neon | 条件登记、已有答复、限一次兑现 |
| Task-19 | 4、11、13、18 | Astra（high） → Opus | 日程、自循环、外部发生项与一次开轮 |
| Task-20 | 12、19 | Sol（high） → Neon | CLI/MCP 配置与发生项回读 |
| Task-21 | 2、6 | Sol（high） → Neon | H-39 账号登记、绑定及原配置承接 |
| Task-22 | 6、7、21 | Astra（high） → Opus | 本机宿主与厂商进程分配、共享根冷启动 |
| Task-23 | 11、19、21、22 | Astra（high） → Neon | 停派、官方重登与合并恢复 |
| Task-24 | 4、13 | Astra（high） → Opus | 有来源、可计量的 carry 包及 clear 输入 |
| Task-25 | 11、14、21、24 | Astra（max） → Neon | 管理下级和 H-39 切换的唯一在岗交接 |
| Task-26 | 5、6、12 | Opus（Claude Code） → Neon | 既有 Worker 操作的显式接班参数 |
| Task-27 | 6、11 | Astra（high） → Opus | 厂商子项、独立停止、原父轮及后台占用 |
| Task-28 | 7、19、22、25、27 | Astra（max） → Neon | 安全轮界释放、恢复和实版交接 |
| Task-29 | 13、14、16、27 | Astra（high） → Neon | 供 CLI 和 Air 共用的活动、未读交货与原信地址 |
| Task-30 | 15、17、26 | Opus（Claude Code） → Neon | 原聊天的稳定地址、介入回执及覆盖依据 |
| Task-31 | 12 | Astra（max） → Opus | token 计价、补价和账号限额契约，009 迁移 |
| Task-32 | 4、21、31 | Astra（max） → Neon | 本机计价、补差、账号及 credits 准入 |
| Task-33 | 17、26、31 · 上段 Task-36 合入 | Opus（Claude Code） → Neon | 账号金额及 credits 限额表单、开关与订阅窗口百分比 |
| Task-34 | 7、8、22、27 | Astra（high） → Neon | 真实 SDK 负载、计划回收与容量结果入口 |
| Task-35 | 6 | Astra（high） → Opus | 实际背压、独立控制、持久提交的负载入口 |
| Task-36 | 25、31、32 · 上段 Task-36 合入 | Astra（max） → Neon | 旧库升级、现行库退版和签名构建兼容证明 |

**实测前置**　表中「上段」专指 Stage-1 已合入的源码，不参与本段 DAG 计数。7、8 开写查正式 PreToolUse/reattach 及原 CLI 保活，17、33、36 查固定持钥程序。真机沿用首轮与轮中证据，34 另取原号 canUseTool 与回收实测，35 消费正式代理及备份。21、22 的首次绑定先接 Slice-2，显式换号接 25。23 写状态，所有来源停派/恢复及 credits 的真实准入在 Slice-6 接 32 后验。接口协调 70 的 Stage-1 gapsc 交接同时核原轮重连写事务与续报入口、按需启动公司的常设写线程、原树登记新守护和引擎连接后由原 EngineLink 续送旧轮回报，以及身份报告里的实际 RLIMIT_NOFILE 软上限。6、35 共用同一未确认字节字段。对应现场只影响需要它的验收。

**并行窗口**　1 后可同时写 2、3、5、6。6 后可写 9、10、12、35，7、8 还需表列的上段源码。2 与 6 都交付后可开 21。36 个本段 Task 的传递可达关系最大匹配为 23，最大反链为 **13 个独立写面**。一组可同时施工的 Task 为 7、8、9、10、14、15、16、17、21、24、26、31、35。登录、换版、窗口操作与负载实验由同一台 Mac 错时取证。

**公共文件的唯一写入者**　1 按第 9 节所有已命名的跨包子路径预登记 exports、包依赖、TS 引用和锁文件，包括 contracts 四组的入口。后续确需补充的子路径、包清单及锁依赖一律归 1 → 6 → 12 → 31 的串行契约窗口。四批分别维护 schema、引用它的 TS/Rust 生成组、Rust 模块登记和 006～009 迁移。若基线已占号，顺延四批。保留前 K 版（默认 3）的旧读写、最低兼容引擎版本和原约束。功能作者只从公开子路径消费，等对应实现就绪才导入。

| 接线提交的固定作者 | 独占公共文件（各次修改沿用同一窗口） |
|---|---|
| 本机后端接线 Astra（max），按下表由 Opus 或 Neon 审 | 接线在进程入口只做创建、组装和登记，开轮、消息处理等流程写进所属模块（项目结构「依赖方向」表下「进程入口」一段）；入口搬家任务（Task-entry，只搬不改行为）先于其余 Slice 接线合入。独占 `apps/{engine,supervisor,driver-host,cli}/src/main.ts`、`apps/tree-proxy/src/main.rs`、`apps/engine/src/server.ts`、`apps/engine/src/mcp/{server,identity}.ts`、`apps/supervisor/src/runtime/select.ts`、`apps/cli/src/tool.ts`、`packages/{device-transport/src/local,command-runtime/src/owner-authorize,sqlite-store/src/company-db,sqlite-store/src/read-worker}.ts` 及打包接入 `scripts/package-macos.mjs`。company-db.ts 的 serveCompanyThread 串行 await 异步处理器，包括异常、关闭和在途任务，仍由同一公司写线程提交。server.ts、engine/main.ts、supervisor/select.ts 统一取 1 的 macOSLayout.companyDatabase。Slice-1 按作用域取有效根和岗位列表，settingsFor 及唤醒调用 4 的版本判断，create 的目标与会话公司在处理器再校验。Slice-3 的 read-worker 按历史成员快照读唤醒资格，根据投递事实读信。接口协调 69 的两岗单聊在 read-worker.ts 和 main.ts 的排队判断里都排除 execution.mailSource 标识的终态答复。Slice-10 的 main.rs 将 seal.sock 接到 RawOutput::archive_snapshot 并转发配额停读。普通命令、查询、订阅走同一公开目录及已认证连接。 |
| 本机最小桌面接线 Opus（Claude Code），Neon 审 | 独占 `apps/desktop/src/{main.ts,preload.ts,preload/owner.ts,main/owner-control.ts,renderer/App.tsx,renderer/Chat.tsx,renderer/ChatBody.tsx,renderer/errors.ts}`。沿用已验证地址与 rawdeskMail/Owner/Work。OwnerOperation.targetId(params, company) 兼容原单参实现，调用时传原 change.company。OwnerClient.query 增入 approval/accounting 操作，preload/owner.ts 仅透传获准 IPC。可信主进程挂 approvals.readRules、approvals.setRules、decisionOperations 和 31 的 credits 目标，普通 approvals.read 仍按原读权。审批新方法用第 17 项接线，账号限额用第 33 项接线。接口协调 67 的换版重启沿用 Stage-1 的 main.ts，退回走 CLI。Air 的正式界面消费已交付的稳定地址与读口。 |
| 厂商证据汇总 Astra，Opus 审 | 各驱动作者交付本组合脱敏最小夹具和实测摘要。接线作者在 `docs/architecture/EXTERNAL_SERVICES.md` 对应表串行登记参数、单位、版本、认证、依据和未知项。原始现场记录留实例，不随代码提交。 |

功能文件按以下顺序交接。`mailbox.ts` 归 4 → 13，`wake.ts` 归 4 → 13 → 19，`dispatch.ts` 归 4 → 19，`assignment-commands.ts` 归 4 → 14，`occupancy/attempt.ts` 归 4 → 25，`execution/ingest.ts` 归 4 → 11，`budget/{limits,reserve}.ts` 归 4 → 32。只有 32 改 admit-round.ts 的账号准入，11、19、23 通过兼容端口调用。公共入口按表逐次串行合入。Slice-5 使用 27、28 的释放证据，Slice-8 使用 19 的发生项，各自可以先接相应 Task。

**接口协调 61 的施工分工**　008 的命令号/对话索引交 `read-worker.ts` 的 deliveryStatusRows，13 和 29 共读它。12 冻结 execution.mailContext 的首次 occurredAtMs、原岗/作用域/轮次/设定/回复引用，13 落信时写入，并在 memory/mail-evidence.ts 为既有 consume-final.ts 的 FinalEvidence 取数。14 在派单和交货处理器补齐其排队回执，11 处理最终回信的逐封投递且不加唤醒。后端接线复用公司唯一 readers，删除重复 finalReader。有待补采/待发送的公司由常设写线程启动 consumeFinal，按原水位接管后撤掉临时 catchUp 写线程及 Atomics.wait。

| 汇合点 | 接线输入与实际调用 | 审查与能力证明 |
|---|---|---|
| Slice-1 | 1～5 接组织与 H-34～36。server.ts 的发信校验和岗位列表改按作用域，engine/main.ts 用 4 取关系、选根及单独的设定版本。已有桌面和默认 Claude 实际开轮。 | 后端 Opus、桌面 Neon。两种组织实际交货，回退和历史可读。 |
| Slice-2 | 6～11 和 21、22 的初次绑定接 4、原预留、树代理、审批及聊天。按 8、9、10 各自交付顺序接一个真实驱动。 | 后端 Neon、桌面 Neon。核 MCP、首次设定生效、原轮及覆盖缺口。 |
| Slice-3 | 12～15 接写线程、历史成员读取与跨对话取信、工作清单及原信链接。 | 后端 Opus、桌面 Neon。点名、并发认领、盲评和交货。 |
| Slice-4 | 16、17 接 13 的可见范围、Stage-1 的本人入口和两处事项视图。 | 后端 Opus、桌面 Neon。一问一答、转请、撤回及实际提醒。 |
| Slice-5 | 18～20 接 11 的终态、现有开轮及真实本机来源命令，27、28 提供后台占用及释放证据。 | 后端 Neon、桌面 Neon。等待和三种来源各走一次真实开轮。 |
| Slice-6 | 21～23 接账号状态及恢复，25、26 接显式切换。32 的 admitRound 接账号状态与 credits 准入，33 接已有 Budget。 | 后端 Opus、桌面 Neon。双真实账号刷新及换号、agy 双冷启。 |
| Slice-7 | 24～26 经已接的三家驱动切换。新代工作令牌和旧卡处置接 11，材料取 4、13 的实际选择。 | 后端 Neon、桌面 Neon。上级工具启动、关闭、重置、两种交接及原单收货。 |
| Slice-8 | 27～30 接驱动实际子项、宿主/守护的独占交接、活动订阅、聊天与 CLI，消费 19 的自循环。正式架构图和看板由界面那边做，Air 接入同一实例后核两条跳转。 | 后端 Opus、桌面 Neon。真父子调用、空闲同号恢复、两轮实际换版。 |
| 外部交付 · Air | Air 上的 Opus 制作岗位看板和实时架构图，读取 Task-29 的未读交货与活动读口，使用 Task-30 的稳定聊天地址。 | Slice-8 和第 10 节接到同一实例，核看板到原信（退出 1）、架构图到原聊天（退出 4）。 |
| Slice-9 | 31～33 接实测读数、原预算账和本人控制。直接引用 27 留下的父子样本。 | 后端 Neon、桌面 Neon。token 计价、重复补价及阈值归属。 |
| Slice-10 | 34 在真实 SDK 多会话接线后即可测，35 在正式代理的测量点接入后即可测。将 34 的实测容量交给 22 已有的分配入口。 | Neon 审宿主、Opus 审控制链。两档会话及三组负载各保留完整读数。 |
| Slice-11 及 Stage | 36 将新库样本接到已有兼容脚本、更新器与保留的健康版。所有功能接线后由 Astra 组装实际候选。 | Neon 审兼容、Opus 审后端换版、Neon 审桌面。真实 PR 自迭代在第 10 节联验。 |

## 9. Tasks

标题给目标，元数据给 Slice、上游依据和 Reasoning，冻结共用接口或持有关键刹车/写权的 Task 注明 max，后者另标 Criticality。前置、作者、审查和汇合见第 8 节同号行。每项首条区分复用、修改及新增。以下文件路径相对仓库根，领域包使用第 5 节短路径。局部用例放所属包的 `test/stage-2/task-<编号>/`，用 `.test.ts` 或 `.test.tsx` 后缀进入 `pnpm test`。纯逻辑用例每个文件 ≤ 5 秒，起进程的用例每个文件 ≤ 30 秒，保留原断言；起进程的端到端证明放 `test/slice-<编号>/`，不进 Task 门槛。真实账号、负载和需本人在场的实验独立运行，不挡单次合入。测试分层、规模和时限按[测试分层、规模与时间预算](../../architecture/ENGINEERING_STANDARDS.md#测试分层规模与时间预算)。

### Task-1 — 冻结组织、工作目录与 Skill 的对外边界

Slice-1 · Requirement-3、16，Decision-2、5、7 · **Reasoning: Medium (7)** · 冻结共用接口，施工 max

- **目标与写面**　沿用 `scripts/gen-contracts.mjs`、001～005 和现有包。扩 `packages/contracts/src/base.ts`、`schema/{base,round,work,original,owner,approval}.json` 的作用域和原文引用，新增 `schema/organization.json`、同名生成组、`packages/command-runtime/src/organization-ports.ts`、`packages/sqlite-store/migrations/006-organization.sql`。按第 9 节已点名的跨包子路径一次登记各 package.json、TS 项目引用和 pnpm-lock.yaml，包括两个新驱动、扩展、command-runtime、各领域、sqlite-store、search-views、system-integrations 和 diagnostics 的 `./control-timing`。四批契约的 types、operations、validate、schema 均预登记。`@rawdesk/contracts/harness` 的运行时导出指向 `./target/src/harness.js`，类型指向同目录的 harness.d.ts。后续调整走第 8 节契约窗口。 **新增依据**　旧公司只有一份默认业务和工作根，新旧端要能共同识别公司、业务与岗位。
- **动作**　H-34～36、A-16 使用 `organization.create`、`organization.update`、`organization.archive`、`organization.reviseSettings`、`extensions.installSkill`、`extensions.updateSkill`、`extensions.shareSkill`、`revisions.list`、`revisions.read`。回退由 update/reviseSettings 携 `restoreVersion` 及当前 `expectedVersion` 产生新版本。`organization.create` 仅在 base.json 的原 method 分支登记一次，target、params 和 x-result 各以命名联合类型的 $ref 供生成器取用，分支内按目标与参数组合校验。保留原 InstanceAddress 建公司请求及 CreatedOrganization 回执，CompanyAddress 的新参数标明 node 或 role，并返回该对象的版本。两种入口均在服务端核验调用者。工具目录仍只生成一个方法，重生所有引用组。冻结有版本的关系、根集合、办公室、具名配置和取 Skill 版本的只读端口。
- **动作**　同一执行作用域区分 `company`（持有 companyId，省略 businessId）与 `business`（同时持有 companyId 和非空 businessId）。无 scope 且已有 businessId 的旧记录按原业务解释。RoundBinding、OriginalRecord、预算查询、事项及动作引用沿用这条判别，已写的原文原样读。006 更新 003 的 work_approval_origin，原业务分支仍比对业务号。纯公司审批要求事项与原动作均显式标为公司级、同公司且两侧均无 businessId，同时保留原动作号、事项号、原岗和对话的匹配。工作目录是独立的 WorkspaceRef。保留 `organization.company.businessId`、`roleIds` 及 `organization.business.workspace` 的旧读投影，工作区首选根变更时由组织事务同步。把兼容原签名字节的 canonicalJson 和 `macOSLayout.companyDatabase(companyId)` 放入 contracts/base，后者给出 `companies/company-<encodeURIComponent(companyId)>/company.sqlite` 的相对路径。
- **本地证明与完成标志**　运行生成器、编译 TS/Rust 消费端，枚举所有已登记子路径和唯一 create 工具。用旧建公司、新建岗位、角色跨公司、公司原文与旧业务原文逐项验参数/调用身份。公司级审批在原事项下落行，混用作用域或仅缺业务号均被拒。旧挑战字节相同，旧公司从 005 升级后仍按原业务、岗位和 workspace 收发。空格、斜杠和中文公司号在三个使用点解析到同一库。

### Task-2 — 组织和岗位每次变更都能按原编号回退

Slice-1 · Requirement-3、5，Atom-9、37、59、96、113、119、121 · **Reasoning: Medium (7)**

- **目标与写面**　扩 `organization/src/{preset,workers}.ts` 和 `presets/default/{company.json,roles/}`。新增 `organization/src/{relations,settings}.ts`、`packages/command-runtime/src/organization-commands.ts`。复用 owner-inbox 的 `record`、信箱、组织读口和既有 Writer 事务。 **新增依据**　原预设能建公司及临时 Worker，尚未持有可回退的小组职责与岗位设定。
- **动作**　按预期版本建改撤、套用/回退，生成新版本并保留前后引用、差异、作者和原事项。老板可从「找老板的事」读到谁改了什么。保存作用域、职责、上下级/协作边、办公室、多文件夹/仓库以及人设（SOUL.md）、提示词、业务规则、具名 Harness/模型/推理强度/岗位说明和 Skill 选择。实例级建公司沿用已认证的本机老板入口。公司内建节点/岗位允许老板或本公司岗位，处理器核实 session.company 与目标公司一致，缺 companyId 的 role 调用不能进入建公司分支。读取旧公司按 Task-1 的兼容列。组织引用 3 的包版本，命令只消费已存在的版本事实。默认岗位号直接用 ceo、leader、pm、worker。预设给 PM → Leader、Leader/CEO → 老板的冲突建议，Worker 为该预设末端，分活优先派岗位 Worker 和原生子代理的建议写入提示词。助手可按需建普通岗位。改组织与设定默认直接提交，变更权限标签不会提升凭据授权。
- **本地证明与完成标志**　用默认和扁平数据复用一组处理器。同岗双关系可选，旧关系、旧账和档案仍可查。并发修改只接收匹配版本，回退形成一个可查的新版本。撤岗阻止新的任用，原信箱和交货保留，变更重送只见一条事项。

### Task-3 — 一个 Skill 包可安装、更新并在本机分享

Slice-1 · Requirement-3、16，H-36 · **Reasoning: Medium (5)**

- **目标与写面**　复用 `packages/contracts/src/base.ts` 的地址和回执、`packages/command-runtime/src/ports.ts` 的事务端口。新增 `packages/domains/extensions/src/skills.ts`、`packages/command-runtime/src/skill-commands.ts`、`packages/system-integrations/src/skills/local-package.ts`。原有 `presets/default/roles/` 仅作为引用方。 **新增依据**　岗位配置需要可定位、可移交的本机 Skill 版本和安装结果。
- **动作**　按包标识登记来源、内容摘要、确定版本、实例内安装位置及适用岗位。先准备并核内容，再提交版本指针和回执，IO 在写事务外。更新保留岗位仍引用的旧版本。分享方显式选包及版本，输出可在另一选定位置导入的本机包，带清单和摘要。把所选版本的名称、用途、摘要及实例内稳定路径交给 4。在用岗位仍能按旧路径读取原版。
- **本地证明与完成标志**　用带可辨内容的 v1/v2 在两个临时位置安装、更新、分享再导入。核包摘要、各位置版本及旧岗位引用。同命令重试结果一致，准备中断仍可使用原版本。

### Task-4 — 每一轮都带上当时作用域的目录、规则与授权

Slice-1 · Requirement-1、3、8，退出 1 · **Reasoning: Medium (7)** · **Criticality: Critical** · 施工 max

- **目标与写面**　扩 `apps/engine/src/execution/{wake,dispatch,ingest}.ts`、`conversations/src/mailbox.ts`、`packages/command-runtime/src/assignment-commands.ts`、`occupancy/src/attempt.ts` 的作用域装配。新增 `apps/engine/src/execution/role-input.ts`、`occupancy/src/applied-settings.ts`。公司级开轮先在 `budget/src/{reserve,limits}.ts`、`owner-inbox/src/{budget-alert,approval-item}.ts`、`command-runtime/src/{session-caller,managed-action}.ts` 和 `apps/engine/src/memory/consume-final.ts` 落实 Task-1 的作用域。纯公司轮的 moneyScopes 只列公司金额账，budgetSource 保留公司和原岗位，readBudget 仅在有 businessId 时返回业务余额。原业务调用继续取得原结果。engine 只传 WorkspaceRef，守护启动树时沿用 `apps/supervisor/src/start-tree.ts` 的 resolveWorkspace。 **新增依据**　原发信、派单和唤醒只认单根，且每次关系或设定版本变化都会误换在岗代次。
- **动作**　派单继承派单冻结的业务及根。普通聊天、群聊、日程或外部来源显式选根时，核它属于本次作用域登记的根或本公司的办公室。未选时用岗位在该作用域的默认根，CEO 默认公司办公室，业务岗默认该业务首选根。公司级工作使用办公室且省略 businessId，业务工作即使在办公室执行也归原业务。按作用域和根分批，不混发不同根的输入。mailbox 与 assignment-commands 的 businessWorkspace 改用有效根集合，prepareMailWake 将实际选择写入 MailIntent。持有机从 workspace-roots.json 核卷号、文件号及符号链接。沿用逐引用冻结的 privacy.listGrants、injectCredentials，仅业务作用域可注入该业务已授权凭据。
- **动作**　工作提示包含所选 Skill 的名称、用途、版本和可直接读取的本机路径，正文保留在该版本目录，由 Agent 按需读取。分别记提示摘要、实际读取证据与首次生效轮。settingsFor 取本岗本组的关系边及岗位设定版本。更新关系、规则、人设或 Skill 只改期望值。已发尝试使用冻结的关系、设定和批准直到原请求有结果。驱动支持轮界热加载就沿用会话，须新开会话时保持在岗代次，结束旧连接、撤销其会话令牌，旧请求的批准留原请求，不能迁给新连接。显式换人或重置由 25 管。Slice-1 接线用此逻辑替换 main.ts 中按整公司/岗位行版本重新 assignOccupant 及仅凭配置相等复用旧树的分支。
- **本地证明与完成标志**　两个业务、两个根与办公室分别发信、派单和开轮。公司级原文可查，只预留/结算公司和适用账号，业务轮另计业务账。旧单根可读，换目录身份失败。改一岗人设和另组关系，其他岗的会话与代次不变。本岗热加载/新会话两例均保留代次，回报首个生效轮或「已提交，生效待证」。

### Task-5 — 老板从已有岗位列表改组织、选根和 Skill

Slice-1 · Requirement-3、16，退出 1 · **Reasoning: Low (4)**

- **目标与写面**　仅扩 `apps/desktop/src/main/shell.ts` 的已确认选目录和 `renderer/Roster.tsx` 的现有岗位操作。复用 LocalClient、现有老板事项和 Task-1 的目录。 **新增依据**　退出 1 需要老板从真实桌面修改关系和设定并读回结果。
- **动作**　在现有列表接选目录、组织变更/回退、具名配置和 H-36 的最小表单。取 organization.read 返回的作用域和版本，原岗聊天沿用 owner/<roleId>。目录须经用户实际选择，连接沿用显式实例与握手取得的设备号。正式组织编辑器及 Skill 页面由界面那边做。
- **本地证明与完成标志**　用同名岗位、两个业务、旧单根公司和取消选目录的输入操作组件，核实际地址、回退目标、Skill 版本及人设待证状态。接口失败保留 `{ error: CommandError }` 和原操作号。

### Task-6 — 冻结三家共用的会话、受管传输及可信执行契约

Slice-2 · Requirement-1、5、8，Decision-1、3、4 · **Reasoning: Medium (8)** · 冻结共用接口，施工 max

- **目标与写面**　扩已有 `packages/contracts/schema/{round,driver,tree,work,intervention}.json`，新增 `schema/harness.json`、受影响的生成组、`packages/contracts/src/harness.ts` 的宿主线类型、`packages/command-runtime/src/harness-ports.ts` 和 `007-harness.sql`（各迁移均在 `packages/sqlite-store/migrations/`）。复用 RoundPermit、FrameHeader、VendorRoundRef、TreeIdentityReport、ActionBinding、已有 occupancy.close 和查询。 **新增依据**　现有协议只接一种会话，新驱动、宿主和守护需要共同识别原请求、实际程序和能力。
- **动作**　统一探测、开/恢复、输入、介入、指定轮打断、回复请求、观察、关闭、核对。区分会话语义、受管管道和允许发送的类型化意图。开关及接班操作为 `occupancy.start`、`occupancy.close`、`occupancy.replace`、`occupancy.reset`。账号、介入和核对操作为 `occupancy.registerAccount`、`occupancy.bindAccount`、`occupancy.interrupt`、`occupancy.stopSubagent`、`actions.reconcile`。查询为 `occupancy.interruptStatus`、`occupancy.capabilities`、`occupancy.status`、`occupancy.capacity`、`occupancy.recoveryStatus`。各方法冻结参数和结果，H-40 复用 `conversation.send`。`occupancy.close` 延续原 Worker 调用形状。冻结账号/认证、代次、启动号、厂商实例/会话/可空轮号、实际宿主构建/SDK/可执行版本、原始用量来源号和计量序列、账号可用/冷却/耗尽/需重登及窗口证据、cwd 身份、设定证据、子项五种能力、父子用量包含关系、活资源、账号恢复及换版障碍。公开操作从身份取调用方。两端设备/实例、连接代次、预留、原尝试、原请求和摘要随高后果帧核验。在定义 RoundOpened 的 driver 组分列实际 SDK/驱动和厂商程序版本。按接口协调 70 核 Stage-1 补口任务 gapsc 的 `tree.json`、`control.rs` 和生成的 TS/Rust 类型。已合入时直接复用 TreeIdentityReport 的正式未确认字节字段、单位和配额口径。尚未合入时由契约窗口与 gapsc 对齐同一字段定义，一次生成两端类型。007 为按原尝试读打断状态登记索引。保留 OpenRound.inputs 至少一项，在原 RoundInput 之外加可识别的发生项输入，携原发生号、作用域及本次提示或原因。原消息输入形状保持兼容。旧端未声明这种能力时保留发生项待接入。调度者按能力消费，厂商名只出现在注册数据和适配实现。
- **本地证明与完成标志**　以旧 RoundOpened 和三种新报告双读，缺厂商轮号仍可用尝试号查原轮。未跑过一轮的 Worker 也能从 WorkerView/OccupancyStatus 取在岗代次。旧字段保真、错实例/错代/错许可拒绝，盲造实版或能力不能得到「已证」。生成 Rust/TS 后可独立编译宿主及查询调用方。

### Task-7 — 一个可信宿主能分管多个会话的发送与回调

Slice-2 · Requirement-1、8，Decision-1、3、4 · **Reasoning: Medium (8)** · **Criticality: Critical** · 施工 max

- **目标与写面**　扩 `apps/driver-host/src/{session,checkpoint,engine-link}.ts`，新增 `apps/driver-host/src/sessions.ts`。复用原树、引擎重连、原许可消费、Stage-1 正式 permission/reattach 入口，承接单 HostedSession 的原检查点。厂商 SDK 只在对应 driver 包出现。 **新增依据**　现有 HostedSession 的发送、回报和检查点围绕单一 Claude 会话组织。
- **动作**　将单会话状态分配给经认证的树、会话和连接代次，按厂商与兼容版本的宿主承载多个独立会话。翻译器提交语义和证据，可信端验证活请求、方法、参数、目标、状态和编码，独占向已登录程序发送的通道。已认证的引擎、宿主和归档按固定角色确认连续水位，重启按实例、连接代次和代理挑战续接，不能只认旧 PID。开轮前消费一次许可，已有活轮重连按原号取回执。权限回复核验原动作和有效决定，普通表单与权限分开。保存原始流、映射、待答请求和确认位置再 ACK，stdout/stderr 分流，MB 帧分块，控制通道可独立处理。按原会话转交控制权，维护待答 PreToolUse 会话集合。
- **本地证明与完成标志**　在 Stage-1 Task-25、34 已合入的宿主上交错打开两个会话，断开、重接其中一个并重送已 ACK 的报告。核原请求、许可、令牌及检查点，旧宿主退出后原 CLI 的 PID、启动时刻、管道和后续输出仍匹配。未预留或错会话的发送被拒。

### Task-8 — Claude 的实际设定、插话和审批都能定位原调用

Slice-2 · Requirement-1、5、8，Decision-3 · **Reasoning: Medium (8)**

- **目标与写面**　扩 `packages/driver-claude/src/{sdk,events,control}.ts`，新增 `packages/driver-claude/src/capabilities.ts` 及 `fixtures/provider-streams/claude/` 脱敏样本。复用正式 `pre-tool.ts`、`reattach.ts`、现有 SDK 和 contracts/round 的 `modelUsageDifferences`、`modelSourceId`。与 7 通过宿主端口对接。 **新增依据**　已接入的 Claude SDK 还需交付实版、设定首次生效轮和公共控制端可复用的证据。
- **动作**　保留真实 HOME、USER、LOGNAME，使用默认 ~/.claude 时省略 CLAUDE_CONFIG_DIR，其他官方登录目录显式传入。沿用受测参数 `--strict-mcp-config --setting-sources=`。代理就绪后首条输入前经同一 SDK 会话 setMcpServers 发布原端点。参考组合是 macOS 26.5.1 arm64、SDK 0.3.316 和 CLI 2.1.316。用 `--system-prompt-snapshot off` 关闭提示快照，不能关闭时在轮界用新设定开新会话、接回原岗信箱。初始化分别记 `claude_code_version`、SDK actualDriverVersion、启动参数及设定来源。首次启动时按持有机的卷号和文件号核对 cwd。保留热会话中 Agent 执行 cd 后的实际 init.cwd 与原目录身份。将 4 的 Skill 路径放进岗位提示，保留读该文件的工具回值。用一次性配置和模拟私人记忆标记核 Claude 自动记忆会否进入实际工作提示，需要时采用本组合验过的会话配置排除该来源。
- **动作**　复用 `translateClaudeControlLine` 和同一检查点的 `sendClaudeMail`，多个输入结果归原尝试，已登记批次收束后只发一次终态。replay 回显记接受，实际原轮回报才能推进消费。核取消后队列并保存未证项。终态按模型取 `result.modelUsage` 相邻累计差，保留输入、输出、缓存及原请求。向预算交原始累计值、相邻差和稳定来源号。预算的持久去重与入账在 32。缺总量用在途证据。用同账号同窗口可区分比例的结构化 /usage 对照 unifiedWindows 的 utilization、resetsAt，核实前按带依据的估值，不把代码中的 ×10000 当实测。API 模式按实测 maxBudgetUsd 的币种、恢复及累计范围设定上限。会话累计时用已核基线加本轮剩余额度，不能重设则另开可设限会话或显示仅限平台派送。
- **本地证明与完成标志**　回放接受未消费、打断后迟到、多模型与缺报，核原轮、唯一终态、Skill 文件标记及首次生效轮。复用 Stage-1 Task-34 的 PreToolUse matcher、到期拒绝与 Task-25 的接回用例。直连和代理、计划移交和强杀按实测组合分别登记。按接口协调 73，普通终端强杀后接回时，核原请求为 `unconfirmed`、旧卡不能续答、工具标记为零。Agent 重调取得新卡。其他组合中因缺少 callback_id 可能放行的判断仍标「源码推断」。

### Task-9 — Codex 按 thread、turn 和 item 回报实际执行

Slice-2 · Requirement-1、5、8，Decision-3 · **Reasoning: Medium (8)**

- **目标与写面**　新增 `packages/driver-codex/src/{app-server,events,capabilities}.ts` 及 `fixtures/provider-streams/codex/`。复用 `packages/contracts/schema/{driver,round}.json` 的受管帧与 UsageReading、`apps/tree-proxy/src/mcp.rs` 的岗位端点，按 6 的会话与可信 stdio 端口接入。参考的已测组合是 macOS arm64、CLI 0.171.0、ChatGPT 登录。 **新增依据**　现有包没有消费 Codex app-server 的 thread、turn、item 帧。
- **动作**　正式会话使用系统用户可访问的文件权限（受测版本候选为 `danger-full-access`），选能向可信端回调的审批模式，实机记录实际生效参数。收到权限请求由可信端对原工具/参数查老板清单，清单外立即按原请求准许，命中才等本人决定。走官方 app-server 初始化、thread/start 或 resume、turn/start。恢复快照里的历史轮只作历史。steer 带 expectedTurnId，匹配应答只记厂商已接受。取消在原 turnId 可用时只发一次 turn/interrupt。迟到 item/completed 按原 turnId、itemId。按类型处理权限、普通提问、秘密字段和已解决请求。权限答复经可信端，到期对原请求 decline。对可信项目 allow 命中且无回调的路径登记缺口。轮界用 thread/settings/update 切模型，用 config/mcpServer/reload 刷新端点，同号 thread/resume 可带新版 baseInstructions。记录下一轮 turn_context.model、工具回值和从所选 Skill 路径读到的版本标记。启动前只读 config.toml 的全局 MCP **名字**，逐名关闭非选中项，先验真实树再登记参数。
- **本地证明与完成标志**　回放跨轮相同 thread 的 tokenUsage.total 分项差、恢复后重复总量及较旧倒退值，重复/倒退增量为零，早停缺测保留。cached_input 内含于输入，计价前扣出。只经已绑 app-server 的 account/rateLimits/read 与通知取窗口，secondary 可空，credits 独列。用 collabAgentToolCall 等真实样本映射子项或标未知。脱敏回放可区分轮终后迟到的工具与新轮，实际父子调用归 Slice-8。

### Task-10 — agy 能协商 ACP、恢复会话并过滤历史回放

Slice-2 · Requirement-1、5、8，Decision-3 · **Reasoning: Medium (8)**

- **目标与写面**　新增 `packages/driver-agy/src/{acp,events,capabilities}.ts` 及 `fixtures/provider-streams/agy/`。复用 `packages/contracts/schema/{tree,driver}.json` 的连线与序号、`apps/tree-proxy/src/process.rs` 的受管管道，按 6 的能力和可信答复端口接入。参考已测组合为 macOS arm64、agy 1.5.22、ACP 1、官方登录。 **新增依据**　现有包没有 agy ACP 协商、取消及 session/load 历史去重。
- **动作**　正式会话使用 agy 默认的系统用户文件权限，省略 `--sandbox`，选择会发送 request_permission 的审批模式，以本机版本实测为准。可信端对回调核清单，清单外立即单次准许，命中才等本人。将 4 的 Skill 路径传入岗位提示，核下一轮真实读文件的标记。走 agy acp 的 initialize、session/new、prompt、update 和 request_permission。来信由引擎排到轮界。在同一连接串行核验代次、原尝试仍活动、已见本轮更新后才发一次 session/cancel，分别记录原 prompt 和工具收束。到期回原请求 outcome.cancelled。规则覆盖只列 CLI 可回读的实验范围。优先协商 session/resume，使用 session/load 恢复时，先确认无活轮并停新输入，在请求前开本会话恢复窗口，至匹配响应并排空旧队列才放行。期间历史更新全部不触发信件、工具、审批、唤醒和计费，其他会话及真实控制另行处理。交错无法辨认则断开该连接并核对。
- **本地证明与完成标志**　用无消息号的 load 历史、其他会话的真更新、迟到取消和异常终态回放。原 prompt 的 result.usage 只取一次，usage_update 只表上下文占用，转录补证按转录与 step_index 去重。用已证无开轮的 usage --json 按模型组、窗口、重置时间读取 remaining_fraction。流程横幅/正文中的 400 不能判协议错误，真正的 schema 错误附字段路径。取消缺 usage 与断线缺终态分别记缺测。用已协商的 session/set_model 核实际模型及端点，旧系统提示仅能追加或撤回未证时在轮界新开会话。全局 MCP 屏蔽未证前按带全局 MCP 的整树计容量。

### Task-11 — 统一收取原轮证据、核对待答动作并向原岗报告

Slice-2 · Requirement-2、5、8，Decision-2、3、6 · **Reasoning: Medium (8)** · **Criticality: Critical** · 施工 max

- **目标与写面**　扩 `apps/engine/src/execution/{ingest,intervene}.ts`、`conversations/src/delivery.ts`、`occupancy/src/interrupt.ts`，新增 `apps/engine/src/execution/provider-requests.ts`。复用 `command-runtime/src/managed-action.ts`、`approvals/src/decision.ts`、`budget/src/reserve.ts` 和原查询索引。 **新增依据**　原回报路径需要可靠区分三家对同一请求的接受、消费、迟到及无效应答。
- **动作**　按原尝试、连接、批次和逐封编号记录待发、厂商接受、实际消费、拒收与待核对。老板消息优先。沿用接口协调 72（`ca9e926`）的 driveControl 接线，长工具运行或审批待答时立即把插话交给宿主，原工具继续。未登记发送时打断用 `releaseUnsentPermit` 释放该预留。否则等原 cancelReady 发一次，保留取消应答、原轮终态和工具终态。复用同一原动作账核对会话/子项审批的活请求、规则/目标版本、参数摘要、期限和一次消费。三家会话 PATH 前置既有受管 git/gh。普通表单保留选项号与字段。秘密字段显示「待处理」及字段名，保留原活请求。聊天、日志与普通输入只存字段名或引用。本段使用已有获准凭据引用。取消与老板驳回分别记录，驳回原因回原岗并配对原行动。
- **本地证明与完成标志**　沿用 ebd5eb2 中宿主 `{notSent:true}` → 引擎 `execution.mailNotSent` 的控制应答，证实未写入才解除旧绑定、回原信箱待下轮，未知仍留原尝试。在长工具运行和审批待答两种场景分别送一封老板插话，以原尝试的宿主回执证明在工具结束前已递交，按实际证据另记厂商接受和原轮消费。最终答复只交付来源对话成员，不写待唤醒（接口协调 66、68）。注入非 JSON、无效回报、MCP 发布失败、许可已消费且丢应答，原轮转待核对，保留依据、按既有结算/释放规则处理预留并给老板事项。通过既有核对入口或 A-14 回读同一请求，重连补终态。老板可凭证据核对或显式放弃该尝试，留历史和未知外部效果。失败终态含 ACCOUNT_LOGIN_REQUIRED、ACCOUNT_QUOTA_EXHAUSTED 或 VENDOR_ERROR 及原始原因。已结束轮的迟到报文和旧批准不能作用于新轮。

### Task-12 — 冻结多人消息、老板事项和发生项的共同引用

Slice-3 · Requirement-2、4、16，Decision-2、6 · **Reasoning: Medium (7)** · 冻结共用接口，施工 max

- **目标与写面**　复用 `packages/contracts/schema/{base,work,original,intervention,owner,approval}.json` 中的 Message、MailboxRef、Assignment、OriginalRecord、InboxItem、ApprovalCard。扩相应组，新增 `schema/collaboration.json`、同源生成组、`packages/command-runtime/src/collaboration-ports.ts` 和 `008-collaboration.sql`。 **新增依据**　原单聊及派单没有盲评可见范围、条件树、来源游标与发生项引用。
- **动作**　群聊使用 `conversation.open`、`conversation.setMembers`、`conversation.send`、`conversation.read`、`conversation.subscribe`、`conversation.deliveryStatus`。工作清单使用 `assignments.dispatch`、`assignments.claim`、`assignments.transfer`、`assignments.withdraw`、`assignments.returnForRework`、`assignments.deliver`、`assignments.putTodo`、`assignments.setGraph`、`assignments.read`。事项使用 `inbox.requestMaterial`、`inbox.ask`、`inbox.reply`、`inbox.withdraw`、`inbox.list`、`inbox.read`。发言和揭示共用 `conversation.send`，转请、征求意见和最终答复由 `inbox.reply` 的类型区分，带 causeKind、causeId、原记录号和回执。
- **动作**　唤醒使用 `wakeups.wait`、`wakeups.schedule`、`wakeups.update`、`wakeups.remove`、`wakeups.subscribeSource`、`wakeups.setLoop`、`wakeups.status`。提醒与运行查询使用 `notifications.configure`、`notifications.status`、`activity.query`、`activity.subscribe`。已有方法沿用原目录项。
- **动作**　008 增加 `assignments.state`（原单号，版本、当前接单者及状态）及按动作号追加的转交/撤回记录。原单和首次认领证据保留 003 的不可变约束。交货沿用指向首次认领的可选 claimVersion，另以 stateVersion 记下转交后实际采用的归属版本。`conversations.membershipVersion` 以公司内 `[conversationId, memberVersion]` 存不可变快照，现有 membership 行存当前指针。迁移时从可核的成员历史、逐封收件/点名事实回填，缺证旧信按当时投递事实读取。未揭示正文单存 `conversations_blind_reply`，键为群和答复号，行含答复者、指定汇总人、正文及受限来源引用。通用 message、events、回执、通知及原文索引只可有获准的非敏感引用。揭示按答复号、目标快照及收件岗去重，同事务发布可见 message 和 delivery 后，才能登记关联它们的 roundDelivery。
- **动作**　H-21 subscribeSource 登记稳定 sourceId、所属公司/岗位、业务或公司作用域、WorkspaceRef、可执行文件、argv 及所需业务 credentialRefs，remove 按来源号停用。来源命令从 stdin 读已提交的不透明 cursor，从 stdout 返回一页 `{events:[{eventId,occurredAt,payload}],nextCursor}`，允许相邻页重叠。冻结 `[sourceId,eventId]` 唯一键、按版本更新游标以及发生项、待派意图的事务关系。冻结条件树、时区日程和 pending 索引。008 补 005 的命令号到来信号、对话到投递检索键。信件发生时间与 FinalEvidence 来源字段按第 8 节接口协调 61 的分工落实。
- **本地证明与完成标志**　从旧库升级后，首次认领证据、旧单聊、事项仍可读。成员改变两次后原信仍能取旧快照。未揭示正文不能经旧读取器查出。引用缺失的 roundDelivery 仍被 003 拒绝。重放一页外部事件、同一揭示和同一转交，只得到原回执。

### Task-13 — 群聊按发言时的成员及可见范围到达每个岗位

Slice-3 · Requirement-2、4、5，Decision-6 · **Reasoning: Medium (8)**

- **目标与写面**　接 4 已改过的 `conversations/src/mailbox.ts`、`apps/engine/src/execution/wake.ts`。新增 `conversations/src/{members,visibility}.ts`、`packages/command-runtime/src/group-commands.ts`、`packages/sqlite-store/src/group-read.ts` 及 `apps/engine/src/memory/mail-evidence.ts` 的 FinalEvidence 取数。复用 `delivery.ts` 的逐封 consumed、wake.ts 的 conversations.consumePosition 和 005 索引。 **新增依据**　当前 wakesRole 同时过滤唤醒和本轮输入，未点名者会跳过应读的信。
- **动作**　按发言时的 membershipVersion 和可见收件集分别判定「此信是否唤醒」与「独立开轮时是否可读」。available() 选择已投递、可见且未消费的信。advanceMailPosition() 只越过已确认或确定无投递义务的位置。撤去只取首封同对话的过滤，在同岗、同执行作用域和工作根内跨对话取信，逐封保留对话、收件及来源引用。由来信开轮时，用实际叫醒岗位的那封信确定回复对话，顺带读到的群信只更新收件岗的消费记录。别的业务或根留到其作用域开轮。沿用原连续位置与缺口，同岗已消费但不连续的信不重投。Slice-3 后端接线让 read-worker.ts 的 wakesRole 使用 008 快照判断谁醒，普通信箱可见性仍按逐封收件与读权。
- **动作**　按 12 冻结的端口随同一提交落 execution.mailContext，发生时间取首次权威提交，FinalEvidence 按信号回查来源岗、作用域、设定版本及原轮。兼容旧单聊的成员扩充，显式群按当时选定成员。盲评写私有答复，正文、运行证据与原文读取只给答复者、汇总人和经可信连接认证的老板。揭示时按 12 的稳定键投递给指定成员。查询、订阅、通知、材料引用均按同一读权。最终答复仍进原对话和成员收件箱，不给任何岗位记待唤醒。
- **本地证明与完成标志**　三岗用同一测试库覆盖加入/退出、乱序消费（第 5 封缺、第 6 封已消费，连续位置仍为 4）、重复送达/揭示。用无权主体直读另一岗的会话、原记录号、计数或订阅均不能取到盲评答案。让未点名者因另一对话开轮，原群信只进一次输入，最终答复只投回触发对话。命令/对话送达由 008 索引的唯一读口返回。旧单聊 `owner/<roleId>` 仍有一封信一个收件事实。接口协调 69 用两个岗位的单聊复验。对 `execution.mailSource` 标识的终态答复，分别从命令送达查询和对话状态查询核实可见、待补读，无待唤醒且不显示「已排队」。对方因另一封普通信醒来后只补读一次。

### Task-14 — 清单能转交、返工并按调用者设的依赖派活

Slice-3 · Requirement-2、16，H-1、8、15、17、18 · **Reasoning: Medium (6)**

- **目标与写面**　扩 `assignments/src/work.ts`、`packages/command-runtime/src/assignment-commands.ts`，新增 `assignments/src/todos.ts`。复用 `readAssignment`、`dispatch/claim/deliver/returnForRework`、已有工作树、artifact 版本和岗位信箱。 **新增依据**　现有派领交回没有自定义待办、依赖派送及版本化转交。
- **动作**　原 `assignments.assignment` 和 `assignments.claim` 保留原值。第一次认领先按原逻辑推进原单的行版本，保持原单内容，再写 claim 及 assignments.state，满足 work_claim_version。转交/撤回以单号及预期状态版本作比较更新，追加操作者、原/新接单岗、原因、动作号。旧单无 state 时从原单和首次认领证据解读。返工、交货和读取实际领取者用当前 state。交货核 stateVersion，有 claimVersion 时仍由 work_delivery_claim_version 查首次认领，交货发回原交办岗。维持 work_keep_origin、work_keep_evidence。自定待办、依赖和验收要求由调用者提供。设置了后续动作才持久登记派送意图。命令层在同一事务经 hasRole、readAssignment 核工作树/产物、交货消息和排队回执。
- **本地证明与完成标志**　两个主体持同版本竞争，只一人领单，另一人见实际领取者及版本。自设第七种显示状态可回读，交货不自动判达标。完成一条依赖并重放两次只产生一次已配置派送，返工后原派单、文件版本和上级岗位均可查。

### Task-15 — 从既有派单和交货记录打开原信

Slice-3 · Requirement-2、16，退出 5 · **Reasoning: Low (4)**

- **目标与写面**　扩 `renderer/work/{Assignment,Delivery}.tsx` 的已有链接，复用 Task-12 的 causeKind、原 rawdeskWork 与 WorkLink。 **新增依据**　并发领取、转交、返工后仍须从交货找到原单和原信。
- **动作**　派单和交货记录用稳定编号及 causeKind=assignment 定位原信，按实际领取者显示冲突。群聊、盲评、待办、依赖通过 12～14 的公开入口办理。未读交货只由 29 的同一读取结果提供，Air 看板消费这份数据。
- **本地证明与完成标志**　同名岗位转交、并发领取和撤岗后，用现成链接找到同一份原信。Slice-3 用公开工具核群和依赖，Slice-8 核 Air 看板这一条跳转。

### Task-16 — 缺材料、提问和转请意见只推进同一事项

Slice-4 · Requirement-4、8、16，H-11～14、A-9、12 · **Reasoning: Medium (6)**

- **目标与写面**　复用 `owner-inbox/src/{item,approval-item,budget-alert}.ts` 和原 `conversation.send`。新增 `owner-inbox/src/{questions,notifications}.ts`、`packages/command-runtime/src/inbox-commands.ts`。查询使用 13 的可见性端口。 **新增依据**　原老板事项能承载审批与预算提醒，还需保存提问者、材料、受邀意见和回信去向。
- **动作**　向上级按调用者所选收件岗/预设提示发问，材料问题保存逐项内容和原因。老板事项关联来源岗、原问题及对话。答复/撤回与来源消息、回执、待唤醒同事务提交。撤回只结束待处理。转请保存同一 itemId、受邀岗及意见，意见写回原事项，最终普通决定只接收认证老板。需要本人确认的操作交 approvals 原处理器。按事项版本、目标和通知设置登记一次通知意图，隐去读者不可见内容。
- **本地证明与完成标志**　两处读同一 itemId，重送意见、撤回、答复或通知不会多产生一次答复/唤醒。邀请某岗位后以其令牌发最终决定被拒。普通答复不消耗安全批准，驳回不可逆动作时原审批、原因和纠偏可关联。

### Task-17 — 老板能在任一入口办卡并收到系统提醒

Slice-4 · Requirement-4、8、16，退出 1、5 · **Reasoning: Medium (5)**

- **目标与写面**　扩已有 `renderer/OwnerItems.tsx`、`renderer/approval/{DecisionCard.tsx,operations.ts}`，新增 `apps/desktop/src/main/notifications.ts` 发送实际通知。普通提问、受邀意见及最终决定复用原聊天/事项卡。 **新增依据**　两处须处理同号事项，提示音与系统通知须回原处。
- **动作**　在现有卡上接材料/原因、转请、答复、撤回和实测覆盖一行，通知按同一 itemId/版本去重。`decisionOperations` 交给 `mountOwnerControl.extraOperations`。主进程按第 8 节扩 OwnerOperation.targetId(params, company) 和 OwnerClient.query，现有受限 IPC 区分 approvals.read 与仅可信老板可用的 approvals.readRules，登记 approvals.setRules，目标为 `approvals.rules:<companyId>`。普通答复走原信箱，批准、驳回或改刹车沿用本人挑战。
- **本地证明与完成标志**　复用 Stage-1 的 enrollControl 和固定 RawDeskKeyAgent。用同一卡核两处意见、决定、驳回原因、系统通知及去重。用真实证据类型检验 Codex 可信项目 allow 可绕过回调、agy 未回读规则为未知、Claude 第 73 条受测组合强杀接回的原请求为未确认，其他仅由源码推断的路径单独标明。看详情可回原组合，普通连接不能读可信规则。用 A 公司的 `approvals.setRules` 完成本人签准，B 公司用同一签名提交时被拒，核 B 公司规则未变，A 公司的原签准仍可在 A 公司消费一次。对已有单参 targetId 实现，用同一组参数比较接线前后的目标号，逐字节相同。

### Task-18 — 等待登记立即返回，已有答复与截止只兑现一次

Slice-5 · Requirement-1、2、16，Decision-6 · **Reasoning: Medium (7)**

- **目标与写面**　复用 `wakeups/src/mail.ts`、Task-13 的可见答复及 Task-14 清单事实。新增 `wakeups/src/{conditions,occurrences}.ts`、`packages/command-runtime/src/wait-commands.ts`，沿用公司写线程和 008 唯一键。 **新增依据**　原 wakeups.mail 合并来信，不能表示已见回复、组合条件与截止的竞争。
- **动作**　H-19 在同一事务登记 allOf、anyOf、按指定来源去重的 quorum、deadline，读当前已见位置和已到答复。返回等待编号，向可信协议端登记收束原轮的意图。满足或到期时按等待号只产生一个发生项，记录实际原因。只有取得原轮终态才归还运行位。仍活的工具、子项或审批由在岗保留占用。已满足而原轮未结束时保留该次唤醒，经安全轮界和预算准入后派送。
- **本地证明与完成标志**　覆盖先答后等、登记时并发一份答复、重复来源、满足与到期竞争、重启重扫。每例都有可查的等待号、已见位置和唯一兑现，盲评只统计可见且符合条件的不同答复。卡住的原轮不会被报告为空闲。

### Task-19 — 日程、自循环和外部事件从同一预留入口开轮

Slice-5 · Requirement-1、2、8、16，H-20～22、37 · **Reasoning: Medium (7)**

- **目标与写面**　扩 `apps/engine/src/execution/wake.ts`，在 4 合入后扩 `apps/engine/src/execution/dispatch.ts` 的发生项输入分支。新增 `wakeups/src/{schedules,sources}.ts`、`apps/engine/src/execution/triggers.ts`、`packages/system-integrations/src/sources/local-command.ts` 和 `privacy/src/source-credentials.ts` 的业务授权读取端口。复用 18 的发生项、`admitWorkRound` → `admitRound`、原 `markMailPending` 和 4 的执行归属。 **新增依据**　原开轮由来信驱动，日程、循环终态和外部来源还需可重试的发生项。
- **动作**　规则含稳定编号、版本、当地时间、IANA 时区、夏令时重/缺选择、补发/合并/跳过策略。按规则号、版本、预定时刻含偏移去重。引擎订阅执行器轮询已登记来源，在写线程外、选定工作根以当前系统用户 spawn 可执行文件和 argv。以登记岗位及执行作用域向隐私端口取该业务当前仍授权的引用，每次启动前复核，注入只给本次子进程。公司级来源没有业务授权。按 Task-12 的 JSON 页协议重叠读取，写线程同事务比较订阅版本/原游标、按 sourceId/eventId 去重、记发生项和发件箱并推进游标。读页失败、撤销或事务未提交仍用原游标，读取来源本身不会开启厂商轮。自循环由上一轮真实终态触发。按到期索引扫描，重启发现 pending 来信、未发意图及到期发生项的公司即恢复处理。睡醒或时钟跳变重新核实宿主代次和旧树。只对能派送的项申请原预算预留及启动位，受限时保留编号和信箱。将 prepareMailWake 接入既有 admitWorkRound 统一核岗位暂停。每次兑现把原发生号、所选日程提示或触发原因交给 6 的发生项输入，在同一事务与待投递位置绑定。没有新信也能得到非空输入，老板和岗位消息保留各自真实发件人。未点名的信在这次独立开轮时可一并读取。重启仍用原发生项及原邮件，同岗不同执行作用域分别准入。
- **本地证明与完成标志**　用固定时钟和稳定外部事件号覆盖改删日程、夏令时、重送、终态重放、预算到线及重启。让本机脚本两页各返回同一个事件，首个提交点前后分别重启。该事件只有一次预留和派送，未授权引用不会进入子进程环境。旧信箱可独立确认逐封 pending 与 wakeups.mail，待唤醒的实际兑现从公开状态/原回执读，不为 Stage-1 兼容另建队列表。

### Task-20 — 从公开工具配置日程并查回一次实际唤醒

Slice-5 · Requirement-1、2、16，退出 5 · **Reasoning: Low (4)**

- **目标与写面**　复用 `apps/cli/src/tool.ts`、会话 MCP 与 12、19 的操作目录。新增 `apps/cli/test/stage-2/task-20/wakeups.test.ts` 的公开入口联测。 **新增依据**　发生项须从岗位可用的真实入口配置，并能按号查回触发理由。
- **动作**　从原 CLI/MCP 建、改、停用或移除含时区与提示词的规则。登记本机来源，按等待号或发生号由 wakeups.status 读已见/所缺条件、实际原因、水位及停派状态。日程和等待的正式界面由界面那边做。
- **本地证明与完成标志**　通过实际 CLI 对同一测试公司配置到期、待答和已兑现三种样本，重试后实际派送次数与公开回执相符。

### Task-21 — H-39 保存官方账号引用和岗位的显式选择

Slice-6 · Requirement-1、8、16，Atom-74、86、112、118 · **Reasoning: Medium (6)**

- **目标与写面**　新增 `occupancy/src/accounts.ts`、`packages/command-runtime/src/account-commands.ts`、`apps/engine/src/execution/account-config.ts`。复用 `occupancy/src/attempt.ts` 的 assignOccupant、Stage-1 的实例配置解析和三本账本身。引擎 main 中旧的配置读取只由公共接线窗口替换。 **新增依据**　原 Claude 实例配置缺少逐岗绑定版本、认证模式及显式选择。
- **动作**　H-39 按设备、厂商、官方配置引用、认证模式登记，再按岗位/业务和期望版本绑定。保存可核的真实账号依据，缺证不合并别名，疑似换号挂起。已有 execution.json 仅向原 Claude 业务/岗位提供原先的本机配置和兼容绑定，读老数据时保持原账号和账目。首次显式选定后以 H-39 为准，旧读取不再覆盖新绑定。代理自己的配额设置继续可读。无配置仍能 budget.read，收信、留一条「未配置执行账号」事项。实例原有凭据值解析由 `RAWDESK_CREDENTIAL_<sha256(JSON[companyId,businessId,deviceId,instanceId,credentialRef])>` 对应的注入端口负责，仅存引用。新账号的采用、切到 API key 都需显式命令，已在岗时将所选交接模式和原绑定交给 25。
- **本地证明与完成标志**　用一个旧实例配置、两个独立配置引用、一份缺配置输入，重试登记只得一个账号和期望绑定。当前默认、空字段和显式模型可区分。不存在密码、刷新令牌、Cookie 或 auth.json 副本。用额度耗尽回报不能触发自动换号。

### Task-22 — 守护按真实身份分配宿主、进程与 agy 冷启动位

Slice-6 · Requirement-1、8，Decision-1、3、4 · **Reasoning: Medium (8)**

- **目标与写面**　扩 `apps/supervisor/src/inventory.ts`，新增 `apps/supervisor/src/{host-pool,cold-start}.ts`。复用 `start-tree.ts`、`control.ts` 的 challengeTree、`reconnect.ts`、`packages/process-platform/src/darwin/process-identity.ts` 和 7 的多会话端口。从原 main 的逐 launchId fork 改由公共窗口装配。 **新增依据**　已有守护启动树按启动号管理，宿主分配和共享官方根的初始化还需协调。
- **动作**　driver-host 按厂商/兼容版本共用，协议状态逐会话独立。本段 Codex 每会话独占一个官方 app-server。当前没有同进程多 thread 的端点、令牌与作用域独立实证，未来启用共用按既有架构取证。本段仍按原 H-39 绑定账号。每账号引用官方登录源，同账号配置创建/切换由协调器串行。agy 只许本 Mac 一个订阅引用，按设备、厂商和实际共享根的规范身份持有机级锁，同 Mac 上不同 RawDesk 实例遇到同一状态根也须竞争同一把锁。锁随持有进程身份核验，串行经过创建、initialize、session/new 直至已验证缓存就绪。相同启动号复用，守护重启后重新核验仍在运行的持有者，就绪或证实持有进程已退才让出冷启动锁。会话就绪后可并行。
- **本地证明与完成标志**　配置别名指同根、不同启动号和同号重送、初始化时重启守护，均可回读每个锁和启动位。按库存中的启动身份、PID **及**启动时刻和代理挑战核实，复用 challengeTree 的唯一控制收发。容量按含全局 MCP 的实测整树和新增开轮余量预留，热会话另计，压力只排新启动。34 得出宿主容量后由原分配入口读取。真实 agy 及双账号独立性归 Slice-6。

### Task-23 — 账号停派期间照常收信，恢复只兑现一个待唤醒

Slice-6 · Requirement-1、2、8，退出 6 · **Reasoning: Medium (6)**

- **目标与写面**　新增 `occupancy/src/account-status.ts`、`apps/engine/src/execution/account-recovery.ts`。复用 11 的原报告、21 的账号引用、22 的库存、19 的发生项和现有 `owner-inbox/src/item.ts`、`budget/src/reserve.ts`。 **新增依据**　原状态只处理一次开轮，账号恢复要合并同岗等待并重新检查原绑定及预算。
- **动作**　分别处理 429/按账号退避和恢复时刻、确认耗尽、需重登、读数陈旧或缺测。按 6 的格式写在岗账号状态并保留原绑定。准入端由 32 的 admitRound 在预留前读取此状态，耗尽或需重登时停该账号新派送。23 只负责状态、恢复事实及一次兑现，局部以同契约端口验证，Slice-6 接 32 测真正拒绝开轮。失效合并为该账号一项官方重登提醒。停派期间每封信落原岗，只有待唤醒标记合并，其他账号和正在交货的 Worker 正常。恢复先核同账号、可续接会话、受影响业务及公司/账号余额，在同一个兑现事务准入。老板点继续只重查，不能绕过预留。查询只用经验证的无副作用官方接口。
- **本地证明与完成标志**　用耗尽/失效分别停两岗，重复回报、窗口重置、手点继续和重连交错，各岗只有一次新预留。一个账号刷新不改变另一个的原端点、身份或账。有不一致证据时原尝试继续待核对，订阅读数不足时按有来源、时间和可信度的估算继续。

### Task-24 — 携进度与清空能在真实请求字节中区分

Slice-7 · Requirement-1、2、8，Atom-70、93，退出 2 · **Reasoning: Medium (7)**

- **目标与写面**　新增 `occupancy/src/handoff-input.ts`、`apps/engine/src/execution/handoff-material.ts`。复用 `memory/src/{originals,relations}.ts`、`packages/search-views/src/original-links.ts`、artifact 版本、工作区身份、4 的设定和 13 的可见范围。 **新增依据**　已有记忆原文与文件版本可引用，尚未形成跨 Harness 可核验的首轮输入。
- **动作**　carry 固定交接号、源提交水位、目标配置、计量/估算版本、材料来源和遗漏清单，用固定顺序及完整块去重。先保全最新纠偏及必要约束，依次取目标与修订、未决项及已证进展、最近完整交互/可见中断输出、相关工具和文件版本。按目标容量扣除设定、工具、输出预留、必需内容和估算余量。附件按授权给引用及尺寸，排除推理轨迹、私料和不可见盲评。旧审批只可作材料。必需内容超限报 HANDOFF_INPUT_TOO_LARGE，保留原岗资产。clear 只带岗位设定、信箱和主动查记忆的工具，不自动附旧正文、总结或历史工具结果。
- **本地证明与完成标志**　以半截回复、迟到工具、旧审批、最新纠偏、大材料及一份未揭示答复构造实际输入。同号重试摘要相同，遗漏均能按原引用定位。clear 的首轮输入没有旧进度，超限能调整后继续。真正三家收到了哪些字节在 Slice-7 检查。

### Task-25 — 启动、关闭、替换与重置只发布一个有效在岗代次

Slice-7 · Requirement-1～3、8，H-3～6、39 · **Reasoning: Medium (8)** · **Criticality: Critical** · 施工 max

- **目标与写面**　扩 `occupancy/src/{attempt,close-worker}.ts`，新增 `occupancy/src/handoff.ts`、`packages/command-runtime/src/occupancy-commands.ts`、`apps/engine/src/execution/handoff-worker.ts`。复用 11 的原尝试核对、14 的原单、21 的账号意图、24 的材料、session-caller 的代次撤销和 approvals 的失效入口。 **新增依据**　已有 Worker 收回和尝试令牌需覆盖常设岗的显式换人、重置与换号。
- **动作**　H-3～6 记录已认证的同公司操作者，按目标岗位和预期代次办理。岗位分工由预设表达。同公司平级岗位也可通过公开工具操作，H-41 单停子项的控制权条件只用于该操作。沿用 H-4 原有临时 Worker 收回及工作树、历史语义，常设岗关闭只结束指定任用。重置在原岗建清空上下文的新会话，保留信箱和清单。换人/换账号持久登记交接，冻结旧代领取，确知未发的信和预留可释放重领，已发未确认留原尝试，已消费只作历史。按已验证的树/写租约交出旧资源，使旧批准/许可/令牌不能给新代发动作。条件更新发布唯一新代及已选绑定后才准入新轮。变更账号或跨 Harness 用目标组合认可的参数，缺跨登录根的恢复证据就按调用者所选交接方式建新会话。旧代晚到的终态及 token 用量仍归原尝试。
- **本地证明与完成标志**　先用同公司平级岗位对有效目标做一次启动和重置，再以过期代次重试核冲突。同一岗位并发替换及中途重启，按同一交接号续办，始终只有一个可写在岗代次。未发、已发未确认、已消费三封信各走原分支，旧批准无法消费。下级重置/关闭后仍可从原派单查交货。上级换人、暂停、停派均不取消下级。

### Task-26 — 从已有 Worker 操作显式选接班方式和账号

Slice-7 · Requirement-1、3、5、8，退出 2、6 · **Reasoning: Low (4)**

- **目标与写面**　在现有 `renderer/work/Workers.tsx` 接目标、模式及提交回执，复用 Roster、WorkLink、WorkerView.occupancyGeneration 与 6 的公开动作。 **新增依据**　同名岗位也须把显式换号或交接送到正确代次。
- **动作**　已有 Worker 操作只传目标岗位/预期代次、选择的已登记账号和 carry/clear，显示结果及原岗链接。调用与 CLI/MCP 相同的 H-3～6、39。其余状态由原聊天或查询读回。
- **本地证明与完成标志**　用同名下级、未启动过的 Worker、额度耗尽与交接并发冲突操作 UI，界面发出正确代次和模式，明确返回原岗。未作显式选择时不会切换厂商、账号或计费方式。

### Task-27 — 厂商子项、权限请求和后台工具始终挂在原父轮

Slice-8 · Requirement-1、5、8，Atom-119，H-41 · **Reasoning: Medium (7)**

- **目标与写面**　新增 `occupancy/src/{subagents,live-resources}.ts`、`apps/engine/src/execution/subagent-reports.ts`。复用 `occupancy/src/{attempt,interrupt}.ts` 和 `approvals/src/decision.ts` 的原尝试及权限判断、6 的子项帧和 11 的报告入口，接三家驱动的原始证据。 **新增依据**　现有尝试只收父轮证据，后台子项的归属、占用及单停需单列。
- **动作**　首次观察分配内部子项号，按厂商实例、原生会话、连接/任务号使用代次、父轮、父子项建立持久映射。重连或跨轮回报查同一映射，歧义留为未配对证据。分别登记开始、输出、终态、执行前审批、单独停止和分项用量。子项继承父轮业务和原请求的审批约束，复用其原动作号，禁止甲子项的批准答给乙。单停只在实测支持且调用者为老板或有控制权的上级时下发。失败或只能打断整轮时返回影响范围，由调用者另行选择。父轮结束后仍活的工具/子项单列，不发岗位令牌、信箱或派单给它们。
- **本地证明与完成标志**　A 轮子项在 B 轮活动时返回，原父轮能找到它。单停失败没有整轮打断、未证权限保持未知、资源只在子项自身终态或已核实退出时释放。业务策略不使用子项数量/嵌套深度作限制。真实父子证据留到 Slice-9 汇合，与 32 的固定样本结果对照。

### Task-28 — 在安全轮界释放或更换进程，并接回原会话

Slice-8 · Requirement-1、5，Atom-66、100，Decision-1、3 · **Reasoning: Medium (8)** · **Criticality: Critical** · 施工 max

- **目标与写面**　新增 `occupancy/src/session-handoff.ts`、`apps/engine/src/execution/round-boundary.ts`、`apps/supervisor/src/runtime/session-version.ts`。复用 22 的库存、25 的独占校验、27 的活资源、`driver-host/src/checkpoint.ts`、Stage-1 的守护接回/计划回收和更新器保留的版本目录。 **新增依据**　已有引擎换版能保活原树，轮界更换 driver-host 和厂商程序另需移交会话写权。
- **动作**　空闲释放须原轮已有终态、会话可恢复且工具、子项、审批、厂商侧排队输入及未知写操作均核清。持久保存原账号、厂商会话号、配置、最后水位及缺口，来信按原号恢复。自循环换版先持久登记候选并无业务输入探测，未安全则显示原调用，旧宿主继续答复、来信照收、下一轮界再试。关掉可经会话环境关闭的厂商自动更新，核磁盘实际程序路径、摘要、版本与活进程实版。安全时同事务存交接数据，旧连接交出独占，确认释放后候选用原账号恢复同一厂商会话。核实际 SDK/驱动、厂商版本和各流水位后提交新连接代次，再经原预算开下一轮。
- **本地证明与完成标志**　模拟阻碍中送新信、旧持有/已交出/候选恢复/已提交处重启。只有唯一已核实的持有者可写，恢复不重送旧 prompt。候选未接手且旧版仍兼容时能安全取回独占。日常恢复发现厂商已清理会话时，自动按原始记录携进度接回原岗，作为常规恢复。轮界换版恢复失败且旧版能接回时由旧版继续，须改用携进度才能换版时显示「换版待恢复」，由调用方选择。超时不杀活会话。实际切换保留两轮的构建/程序明细，区别于只换引擎保活。

### Task-29 — 按岗位和工作回读活动、未读交货及原聊天地址

Slice-8 · Requirement-3、5、16，A-3、4、6、7，H-7、42 · **Reasoning: Medium (6)**

- **目标与写面**　新增 `packages/search-views/src/{role-activity,tool-rows}.ts`、`packages/sqlite-store/src/role-activity-read.ts`。复用 `original-links.ts`、既有 `activity.query/subscribe`、`occupancy.status`、`conversation.read/deliveryStatus` 和 13 的按读者取数端口。实际 read-worker 和 server 登记在固定接线窗口。 **新增依据**　旧活动与信箱查询需要按原岗串起成员、活动、来源、子项及控制回执。
- **动作**　以稳定岗位连接组织版本、在岗/连接代次、原尝试/轮、子项、资源和工作清单。投影报告已提交及已处理水位、完整性、原请求、阻碍交接的调用，分清等待条件、轮间空闲已释放、需重登、待核对。消息行带 recordId 或可供 memory.graph 按持有者及来源查找的引用。向 Air 和现有入口返回一份未读交货投影，含原信箱/信号、岗位/聊天地址及读取水位。查询历史插话只调用接线窗口的 deliveryStatusRows（命令号或对话），occupancy.interruptStatus 按原尝试索引读打断。按原序号去重、依经证实的编号作用域配对调用和结果，稳定内部行号贯穿翻页、迟到和重放，歧义留单行。只读线程处理索引，禁止投影触发释放或派送。
- **本地证明与完成标志**　对同一岗依次给局部快照、迟到完整快照、乱序的工具结果和一条撤岗事件。列表遗漏不会关闭 Worker 或释放工作树，重开聊天仍定位原行，盲评读权也覆盖计数、详情和原文链接。CLI、订阅和桌面所读水位可比对。

### Task-30 — 从稳定地址打开原聊天，核介入结果和审批覆盖

Slice-8 · Requirement-5、16，退出 3、4 · **Reasoning: Medium (5)**

- **目标与写面**　仅扩已有 `renderer/chat/{Intervene,TurnStatus}.tsx` 接状态字段，复用 Originals、ChatBody、WorkLink 和同一聊天路由。 **新增依据**　岗位或临时 Worker 的同一稳定地址需要定位原轮及迟到结果，供原岗位列表和 Air 同时调用。
- **动作**　聊天接 conversation.deliveryStatus、occupancy.interrupt/interruptStatus/status 和 memory.graph，标出「厂商已接受」「已入原轮」「已排队，下一轮送达」「待核对」。原轮与工具终态分开。现有状态行显示子项是否仍占用、能否单停、影响范围及原组合的审批依据，直接上级从原聊天看纠偏。把稳定的岗位、原信及提交水位交给界面那边做架构图和看板。未读交货只读 29 的投影。换版沿用 Stage-1 守护和 main.ts 的重启接线，退回走 CLI（接口协调 67）。
- **本地证明与完成标志**　从现有岗位入口按稳定地址打开三家与临时 Worker，重排后仍在原行，看见迟到工具及正确的单停目标。沿用 17 的会话级证据文字，核 Codex 可信项目 allow 的回调缺口、agy 未回读规则和 Claude 普通终端强杀接回原请求未确认，以及其他组合的源码推断。由 Air 成品完成图到聊天、看板到原信的两次点击后，记入退出 1、4。

### Task-31 — 冻结 token 计价、补价差额及账号限额格式

Slice-9 · Requirement-8、16，Decision-2，H-38 · **Reasoning: Medium (7)** · 冻结共用接口，施工 max

- **目标与写面**　扩 `packages/contracts/schema/{round,owner}.json` 与生成组，登记 `schema/accounting.json`、`packages/command-runtime/src/pricing-ports.ts`、`009-accounting.sql`。复用 PriceTable/PriceLookup、ledgerId、002 的 round_ledger_scope 与 round_posting_source 约束。 **新增依据**　三家用量、模型价格版本和两种账号限额要有可复算的共同格式。
- **动作**　沿用 `budget.read`、可信 `budget.setLimit`，登记按来源授权的 `pricing.publish`。冻结每模型的输入、输出、缓存读/写 token、来源号、水位、父子包含关系、价格版本/适用期、币种及单价的 token 分母。金额以币种的百万分之一存储，沿用 priceUsage 的定点舍入。保留原消费号、原估值及依据，按消费号、适用价格版本、账目作用域幂等记差额。
- **动作**　LedgerScope 新增 `accountMoney`、`accountCredits`，两者均为 `{kind,scopeId:accountRef,currency}`，无 windowId。accountMoney 的 currency 取公司记账币种。accountCredits 的 currency 取官方余额标注的币种，纯 credits 记作 CREDIT，限额以该单位的百万分之一存整数。沿用该账号已定单位，单位不匹配时报待核对。`accountWindow` 继续无 currency、上限 10000 基点。沿用 ledgerId 和 002 的（kind、scopeId、无窗口）唯一键。`budget.limit` 的 credits 规则为 `{scope,limit,creditsEnabled}`，缺失默认关闭。`budget.ledger` 持有同 scope 的预留、已用与阈值。可信 `budget.setLimit` 在一次挑战里绑定 `creditsEnabled`、limit、单位、expectedVersion，启用必须给独立限额。目标号分别为 `budget.limit:accountMoney:<accountRef>`、`budget.limit:accountCredits:<accountRef>`。规则版本、本人审计和回执同事务提交。
- **本地证明与完成标志**　旧业务账及两个订阅窗口照常读写，两种账号行不撞索引。验证重复来源、同价格版本补价、关闭/重新启用、过期规则版本、错单位或换目标均有预期结果。11、19、23 的原调用方继续编译，limits/reserve/settle、admitRound/admitWorkRound 的旧签名保留，增量经 pricing-ports 新端口或可选参数提供。

### Task-32 — 三家 token 按价格表入原账，补价只记差额

Slice-9 · Requirement-8、16，退出 6、7 · **Reasoning: Medium (8)** · **Criticality: Critical** · 施工 max

- **目标与写面**　承接 4 的 `budget/src/{limits,reserve}.ts`，扩 `budget/src/settle.ts`、`packages/command-runtime/src/admit-round.ts`。新增 `budget/src/prices.ts` 和 `packages/command-runtime/src/pricing-commands.ts`。复用 priceUsage、correct、reconcileReservation、releaseUnsentPermit、budget.alert 及 contracts/round 的 modelUsageDifferences。 **新增依据**　同一轮的重放、父子明细和价格补齐须保持相同的消费归属。
- **动作**　驱动交稳定来源号、原始读数、水位及规范化增量。Claude 取逐模型相邻结果，Codex 按 thread 高水位去掉回放，agy 以本轮结果/转录步号区分上下文占用。驱动检查点绑定厂商会话、计量序列或原步骤号、原尝试及消费号，重送仍交同一增量。只有预算持久核销来源号并记金额，按 002 的消费、作用域、来源键保证一笔，预算不再对该增量求差。父轮已含只计父项，已证独立另计，证据不足保留分项待核。已知价逐模型用各 token 分项乘对应单价后求和。缺价时按每款可比模型对整份用量报价取最高总额，无可比价时保留本机估值、时间和可信度。补齐所属期间的模型价格后，仅追加本次重算与已入账净额之差。
- **动作**　`admitWorkRound → admitRound` 是所有来源的准入路径。32 在写事务内先经 6 的账号状态读口核 23 的已提交状态，再检查岗位、公司/业务及账号的已用加预留。耗尽、需重登或仍在冷却就保留来信和唤醒，恢复后同一事务按原发生项预留一次。Codex 的 ordinaryUsageAllowed=false 时只在本人开启 credits 且其独立限额可用时派送。业务轮用同一消费号记业务和公司，纯公司轮只计公司及适用账号。API key 的账号刹车按 token 计出的金额。订阅窗口按百分比。岗位只作统计。换号和窗口重置保留原归属。沿用 31 的旧签名，23 与本 Task 可按已冻端口分别施工。
- **本地证明与完成标志**　固定 token 向量独立手算已知价，缺价时用两款各有一项最贵的模型验证最高总报价。补价两次只有一笔订正。重复读数、跨轮恢复、水位倒退、父子三种包含情况和缓存读写均能回溯。用两个账号、办公室轮和业务轮验证 80% 一次提醒、100% 停新轮、原轮与收信继续。重登/恢复与重送竞争只开一轮。普通连接不能改 credits，老板显式换号后新轮才归新账号。

### Task-33 — 在现有 Budget 设置账号限额和 credits 开关

Slice-9 · Requirement-8、16，退出 6、7 · **Reasoning: Medium (5)**

- **目标与写面**　仅扩 `apps/desktop/src/renderer/Budget.tsx`，复用 budget.alert、现有本人挑战及 31 的 budget.read/setLimit。正式用量面板由界面那边做。 **新增依据**　老板须能用本人确认设置账号刹车并查看订阅窗口百分比。
- **动作**　现有 Budget 仅接账号金额限额表单、credits 开关及独立限额表单，订阅窗口百分比占一行。按消费号查模型、token 分项、价格版本、原估值和补差走 CLI 的 `budget.read`，明细展示交 Air。用 31 的两种 targetId、实际规则版本和同一规范摘要提交账号金额限额或 credits 开关/限额。既有业务/公司限额、隐私授权的目标号及本人确认沿用原接口。
- **本地证明与完成标志**　从本机表单设账号金额限额、开启或关闭 credits 并设置独立限额，回读本人授权结果，核订阅百分比一行。通过 CLI 调用 `budget.read` 按原消费号复算已知价样本及补价差额。普通 MCP/CLI 提交 credits 开关被拒，错账号或旧版本的签准无法消费。

### Task-34 — 以真实 SDK 多会话回收结果确定每个宿主可承载的数量

Slice-10 · Decision-1、3，宿主容量与回调连续性 · **Reasoning: Medium (7)**

- **目标与写面**　复用 `apps/driver-host/src/{session,checkpoint}.ts` 和 `packages/driver-claude/src/sdk.ts`、Stage-1 正式 permission/reattach 及原树代理，通过 7、8、22、27 的接口装载与回收会话。新增 `apps/driver-host/test/stage-2/sdk-capacity.ts` 可独立运行的实验入口。正式分配使用 22 的容量参数，经接线录入实测取值。 **新增依据**　原宿主回收证据没有给出真实 SDK 在 10、20 会话下的容量和回调结果。
- **动作**　在同一真实宿主分别跑 10/20 会话，各投 MB 级结果帧并测 RSS、回调尾延迟与分组分布。保留同一宿主里的两种待答，安全点逐会话移交。移交当刻再检查新来的 PreToolUse。旧宿主只留待答会话直到答完/到期，新宿主立即接其余会话，包括已证能在同一 CLI 重发的 canUseTool。保存原请求号、代次、回调截止和独立标记，全部移交后旧宿主才退出。计划回收的原号续答只记入该组。强杀后接回按接口协调 73 单列，受测组合的原请求只记 `unconfirmed`，查工具零标记，Agent 重调后用新请求和新卡。其他组合缺实测则保留未知。
- **本地证明与完成标志**　用两个会话证明测量时钟、RSS 归属、事件配对和标记计数正确。正式容量取内存达标、回调能连续处理并经实测的会话数，两档均超标时补测较小档并保留原两档结果。Slice-10 交两档实表、保持连续/到期拒绝的结果、满足资源目标的实测宿主会话容量及超标组原因。进程边界不足才按 Decision-1 升级。

### Task-35 — 代理确实停读时，分段测量独立控制和写提交

Slice-10 · Decision-1、2、4，背压与运行读数 · **Reasoning: Medium (7)**

- **目标与写面**　复用 `apps/tree-proxy/src/spool.rs` 的 RawOutput::archive_snapshot 与 unconfirmed_bytes()，接 `apps/tree-proxy/src/control.rs` 和 `apps/supervisor/src/control.ts` 的真实配额报告。接口协调 70 的 gapsc 已合入时，直接读取其正式字段及生成类型，Task-35 据此采样并记录停读/恢复事件。复用 `apps/tree-proxy/tests/control-pressure.rs`、`packages/sqlite-store/src/{writer,backup/snapshot}.ts`、`apps/engine/src/execution/archive.ts`。新增 `apps/supervisor/test/stage-2/pressure-matrix.ts` 和本次取样使用的 `packages/diagnostics/src/control-timing.ts`。其余进程的取样由公共接线装配，读取代理上报的配额判断值及停读事件。 **新增依据**　已有单树控制用例不足以给出两组 50 树负载真实停读期间的分段延迟。
- **动作**　公共接线让 main.rs 的 seal.sock 调用同一加锁 archive_snapshot(seal)，保留 valid_bytes 和 gaps。核对 Task-6 与 gapsc 共用的 TreeIdentityReport 字段和 TreeQuota 的 unconfirmed_bytes() 读数，同时记录停读/恢复时刻。用正式二进制承载模拟树。RawOutput 和 McpRequest 共用每树 1 GiB 的未确认分段额度，MCP 满额回 503 后关连接，MCP 只由引擎及归档确认。用代理按其配额口径回报的未确认字节（含上传与读取预留）、停读/恢复事件、封段与缺口快照证明真正背压。保留 stdout、stderr 排空及分段后的水位，MCP 仍为 POST 回 JSON、GET 405，清单变化在轮界刷新或重连。在慢盘及备份并行时从真实控制客户端起算，分别记录入口、本机回执、落盘、厂商应答和原轮终态。模拟树无厂商回报则记不适用。
- **本地证明与完成标志**　先用单树及短阈值校验取样时钟、读停点、缺口补读和相关号。正式运行按第 7 节单树 1 GiB 一组和 50 棵两组、发布落盘设置执行，三组合计 ≤ 20 分钟，逐组保留 P99、最大、超时和三进程停顿、内存、普通队列年龄。记录实际配额和样本数。施工者在自己环境用内核夹具跑完三组，调度方在正常终端只跑一次确认。控制应答有原请求号，实际停读期间仍可达。改进程边界才能达标时保留失败组回 Decision-1。

### Task-36 — 兼容窗口能退回当前库，并由在用实例验证自迭代

Slice-11 · Decision-1、2，Atom-66、124，直接回归 · **Reasoning: Medium (7)** · **Criticality: Critical** · 施工 max

- **目标与写面**　扩 `scripts/test-compat.mjs`，新增由 Node 24 直接导入的 `fixtures/upgrades/stage-2.mjs`，沿用 `format.mjs` 的运行入口。`fixtures/upgrades/{previous-reader,current-reader}.ts` 仍只用于 `tsc --noEmit` 类型校验。复用 `packages/command-runtime/src/{activation,update-ports}.ts`、`apps/supervisor/src/runtime/{select,rollback}.ts`、原生启动器、`apps/supervisor/test/{handoff-cuts,two-instances}.test.ts`、更新器及固定持钥程序。现有格式夹具继续用于回读测试。 **新增依据**　原兼容脚本没有本段新事实，须用保留构建实际回写同一份新库。
- **前置**　复用 Stage-1 Task-28、36 的正式更新器、固定 RawDeskKeyAgent、同实例签名校验与 `scripts/package-macos.mjs`。从在用构建交接原签名和打包证明。
- **动作**　用新增写面触及的岗位、会话、未读、盲评、批准和消费构造当前库副本，加入一轮 CEO 在公司办公室启动的纯公司级工作，其 RoundBinding、OriginalRecord、公司级预算预留和一张公司级审批均无 businessId。按现行兼容窗口实调保留构建读写。同一更新号用 `baselinePaths(updateId)`、`runtimeBuildId(build)`、update-ports 导出的 engineVersion 和 contracts 的 macOSLayout.companyDatabase(companyId) 路径。基线位于实例根的 baselines/ 下按更新号的 SHA-256 分目录，ref 为目录内相对路径。构建清单含 sourceRepository，registerMergedUpdate 第四参取在用清单的小写 owner/repo，目标分支使用短名。旧端对未知待执行项用 resolvePendingAction 保留原项，对未知事件用 viewStoredEvent 保留原文。旧版只执行能验证身份、预算与当前写权的已知意图。保留在用程序/旧版并发接回时的会话和控制代次。回退仍写现行库。
- **本地证明与完成标志**　`pnpm test:compat` 消费一次真实迁移副本和保留目录，保留的 probe-writer.mjs 用 $.roleIds[0]、$.businessId 和 $.workspace 在旧公司及新版新建公司各向既有岗位写一封信。用保留的旧版打开含该办公室轮的同一库并接回原树，检查读库及接回无错误。按未知保留这些公司级行，恢复新版后逐行比对原始内容，核预留和审批仍归原公司。新端能接回这两封信，已确认水位、审批消费、账目和新格式原值均未倒退。对启动器冷启回上一健康版、超时撤销旧选择/同写线程排序/按更新号核激活、退回超时换启动号，引用 Stage-1 守护证据。同构建重启只换 engineLaunchId，交接才提升 writerEpoch，交接完成按公司/构建/写代次核对。实际签名合并及整链由第 10 节联验。

## 10. Verification

### Task Local Proofs

按第 9 节选择一个包、一次事务或一组报文的最小证明。TS 可用 `pnpm exec tsc -b <包>/tsconfig.json`，契约用 `pnpm gen:contracts --group <组名>`，对照受引用组重新生成的 diff。Rust 用 `cargo test --locked --manifest-path apps/tree-proxy/Cargo.toml <用例名>`。可控时钟、脱敏协议帧、无秘密的标记和 SQLite 临时库用于局部判定。Task-13 核逐岗水位和盲评，18、19 核到期和来源去重，8～10、32 核证据和钱，25 核原权移交。实际发布候选执行原仓 `pnpm build`、`pnpm test`、`pnpm test:compat` 和现行签名验证。

### Slice Capability Tests

依第 7 节使用实际入口，一片取一份证据，可复用另一片已经取得的原请求。协议实测逐组合记录日期、macOS/架构、程序路径及摘要、实际宿主构建/SDK/CLI、认证模式、配置摘要、原请求和原轮，注明直接观察、间接证据或未知。H-39 双账号刷新用真实官方程序，厂商子项取真实父子调用，宿主实验装真实 SDK。背压只用模拟厂商负载，树代理、控制通道和写入设置均为正式实现。原始日志、命令回执、标记、RSS 和时间序列留在本机实验现场。仓库只收脱敏最小夹具、可重复入口及已核实的组合结论。

### Stage Module Test

| 顺序与现场 | 操作和新增证据 |
|---|---|
| 在用基线与开发交办 | 从 Stage-1 正在使用的 Mac 实例记录实际签名构建、运行路径、旧版、数据库提交水位、岗位/在岗代次、原会话、预算和信箱。按第 8 节施工派单及回执查开发来源。选其中一个真实 RawDesk issue，岗位用 gh 读取，派两个临时 Worker 在独立工作树开发和测试，以可复现结果、提交和 PR 交回原派单。保存改进前的实际行为。 |
| 同两组交货核组织和问答 · 退出 1、5 | 在默认公司与用户改出的扁平公司各跟一份真实协作。老板在桌面改关系，Agent 经工具再改/回退并引用具名配置。核办公室、两个文件夹和仓库、安装更新分享的 Skill、业务规则的实际使用/首次生效轮、撤岗后四类历史。用 Air 交付的看板打开未读交货的原信。跨级群点名，另一岗后醒读信，并发认领、转交、打回和回原单。复用同场提问的材料/原因、答复、撤回和普通卡转请，通知、声音及两个入口同号。用已取得的盲评、条件等待以及三种来源的唯一发生号核对唤醒。 |
| 两种交接及老板介入 · 退出 2、4 | 上级用真实会话工具启动、关闭、重置下级各一次，再做跨 Harness 的 carry、clear，覆盖 Claude、Codex、agy。比对原代、原尝试、接任会话的实际首轮输入、三种在途信及旧凭证失效。两种交接后分别回原派单，交办方决定是否达标。上级自身换代后从原岗收货。老板从 Air 接到本机的实时架构图打开三家和临时 Worker 原聊天，在长工具期间纠偏，再对指定轮另行打断。核四种插话证据、原轮与工具终态、直接上级的查看入口。按 Slice-8 的真实父子样本核审批、单停、费用和后台占用。 |
| 原号恢复与自循环两轮 · 退出 3 | 复用真实运行中的一次空闲释放，让新信触发原账号同会话恢复。让另一自循环岗留一项活审批或未完工具，选可区分的候选 driver-host 及厂商程序，在轮界送新信。查旧持有者、原请求完成、新握手及水位后下一轮只开一次。核两轮实际宿主/SDK 或驱动/厂商版本、一个原工具效果、一笔原消费和一封新信。 |
| 停派、恢复、换号和计价 · 退出 6、7 | 同批工作令一个业务/账号到线、另一个继续。查 80% 一次提醒、100% 停新派送/定时、原轮收束及逐封收信。分别恢复耗尽和失效的原账号，再从 H-39 显式换账号或 API key，查待唤醒兑现次数及两边归属。引用 Slice-6 的双真实账号与 agy 冷启记录。用 Slice-9 的消费号核原始 token 分项、适用价格表、业务/公司金额、订阅窗口及唯一补价差额，核实普通操作不能取得 credits 本人授权。 |
| 本人批准合并、原实例签名换版 · 直接回归 | 让长工具、待答审批和已派出尚未取得回执的 MCP 派单同时在途。记录 Agent/代理 PID 和启动时刻、请求号、派单次数、原未读水位与费用。老板在可信桌面逐次本人确认原 PR 的合并，核 head、目标和远端实际结果 SHA。由原实例更新器按该 SHA 构建、测试、验兼容、签名并换版。交锁窗口再送一封信。在同一实例复做 issue 的操作，用出改进。核三笔在途结果仍回原号、派单恰好一次、原输入未重发及新一轮实载构建。 |
| 退回及联读 · 直接回归、四项运行义务 | 退回上一健康版，让它接回原树并在**现行公司库**写一封回复。对照岗位、会话、在岗写权、信箱水位、已消费批准、已扣费用和工作树。关闭桌面，从 CLI 的 runtime status/update-status、occupancy.status、activity.query 与预算读口沿同一关联号查逐岗消费缺口、发生项、预留及交货。与公司事件、本机脱敏日志、安全审计、厂商原应答及原仓库交叉核对。盲评读权与转请意见仍按当时范围，三刹车决定和消费能追到原动作。 |
| 容量与控制 · 阶段退出 | 直接引用 Slice-10 同构建/受测组合的 10/20 两档容量结果，以及单树 1 GiB 和 50 棵 × 10%/30% 三组背压结果。收齐宿主内存、回调尾延迟、本机控制、持久提交和主线程停顿五项读数及样本规模、P99、最大、超时和实际停读点。容量结论须能在宿主分配参数查回。 |

**Verification Authority**　Agent 负责可机械核验的 SQLite 提交序、命令回执、原请求字节、进程树、Git 内容、独立标记和运行读数。Human 负责官方登录/刷新、需要本人在场的真实授权及实际使用改进的判断。External 的事实来自厂商程序的协议回报、GitHub 的实际合并提交、macOS 的身份/通知/签名回执。交货是否达标由交办方判断。

## 11. Exception Routing

| Owner | 触发与交回内容 |
|---|---|
| Blueprint | 实际基线已交付同义实现、路径/调用方有误、写面冲突、前置成环、局部证明无法接到真实入口。给 Task、实际符号/回执及受影响后继。在本蓝图修正复用、拆分或顺序。 |
| Architecture | 先核厂商版本、认证、原请求及实际结果。仅字段、单位或能力矩阵有差异时，按组合登记外部依赖表，缺证维持未知。若两条既定拦截路径均放行未获准工具，或代理接回确实在回调之外放行并改变现有保证，标 `ARCHITECTURE DECISION REQUIRED`，只重开 Decision-3。若容量或控制读数要求改变进程边界，带原始负载组回 Decision-1。必须改领域写权、依赖方向、公开语义、兼容保证、路线/验收，或现有投入/环境不能证明完整结果时，也给失败证据、受阻退出和最小待裁决项。 |
| Product | 必须改变 carry/clear 含义、老板权限、数据归属或可见结果才能继续时，标 `PRODUCT CLARIFICATION REQUIRED`，附原 Requirement、Atom、行为差异和具体受影响的验收。 |
| 调度方（Air 外部交付） | Air 成品未到或尚未接入同一实例时，将退出 1 的看板到原信、退出 4 的架构图到原聊天两次点击各记 `BLOCKED`，Owner 为调度方。同一退出条件中的其余项目和其他退出条件照常验收。接入后在 Slice-8 和第 10 节补齐两条实际点击证据。 |

触发阻塞写 `BLOCKED`，附 Owner、Gap、Evidence、Blocks、Required Resolution。调度方先补齐指定构建、真实账号、权限或试验现场。能依现行降级、核对或兼容路径完成的 Task 依图继续。审查不把协议的实测缺项补写成产品保证。

## 12. Completion

**Dry Run**　从第 3 节的旧公司、原岗和首信开始。1～5 使同一普通入口能改组、选目录和复用 Skill。6～11 与 21、22 把有预留的一封信交给三个官方程序。12～17 使跨级成员能收信、认领、问答和交还同一份货。18～20 把已到条件、日程和外部游标接回原开轮，23 提交账号恢复事实，32 按原发生号准入一次。24～26 交付新代和两种输入。27～30 据真实占用办理轮界交接，老板从原图、原聊天看结果。31～33 按 token 明细和价格表复算每次消费，34、35 对相同执行与控制路径施加实负载。36 让保留的健康版读写当前库，第 10 节由在用实例贯穿真实合并与退回。

**Completion Gate**　七项退出条件逐项有 Task、Slice 和 Stage 取证位置。七项纳入需求及绑定 Atom、两项负载实验、四项运行义务和直接回归均有责任人。退出 1、4 的两条界面跳转须有 Air 成品实测回执，缺件按第 11 节登记。36 个 Task 各有局部完成标志，Reasoning 均为 Low 或 Medium。契约、迁移、公共入口与桌面接线有唯一写入者。无环依赖及并行上限见第 8 节。此处 READY 指施工蓝图已可派发。

**停止条件**　只有七项退出、架构不变量、在用实例的自迭代直接回归、负载结果和运行义务都取到可复核证据时，Stage-2 施工才结束。交回实际构建、受测版本和认证、结果与仍有效的复议条件。

READY
