# Stage-1 — Execution Contract

## 1. Authority

| 项目 | 依据 |
|---|---|
| Stage / Status | Stage-1 · 在用实例自迭代。**READY** |
| Stage Contract | 范围、六项退出条件、真实实验和停止条件均以[冻结契约](../../architecture/stages/Stage-1.md)为准。后续能力的归属见[路线图](../../architecture/ROADMAP.md#stage-1)。 |
| Requirements / Binding Atoms | Requirement-1～6、8、9、12 的留存部分、16 的本机开发部分。逐项绑定见第 6 节。[产品定义](../../product/Product-Definition.md) · [产品原子](../../product/Product-Atoms.md) · [引擎原则](../../product/引擎原则.md) |
| Decisions / Architecture | Decision-1、2、3、4、6，Decision-5 的声明式预设、Decision-7 的本机对象地址。[决定](../../architecture/DECISIONS.md) · [领域写权与公开操作](../../architecture/ARCHITECTURE.md#领域对象与唯一写入口) · [目标目录](../../architecture/PROJECT_STRUCTURE.md) · [技术栈](../../architecture/TECH_STACK.md) |
| Engineering Standards / External Services | 公共错误、单写事务、控制通道、本人确认、同机实例、回退窗口及 Claude、GitHub 的真实边界。[工程规范](../../architecture/ENGINEERING_STANDARDS.md) · [外部依赖](../../architecture/EXTERNAL_SERVICES.md) |
| Operational Baseline / 分工 | 运行取证用本机日志、世界事件、安全审计和实验现场读数。施工会话的模型分工按老板拍板。[本机记录](../../architecture/OBSERVABILITY.md#本机记录) · [对齐记录](../../../对齐记录.md) |

## 2. Objective

老板从正在使用的 RawDesk 桌面交办本仓的一条真实 issue。岗位读 issue、作判断、派两个临时 Worker，各自在独立工作树开发、测试、提交并交回 PR。老板本人批准合并后，原实例自动换到含该改进的签名构建。老板能用出改进，原来的 Agent 还能交回切换前已开始的工作。

## 3. Entry State

**Repository Reality**　编写前以仓库根为起点，`git ls-files` 与工作树中的文件只有仓库说明、忽略配置、对齐记录、`docs/product/` 和 `docs/architecture/` 定稿。没有 `apps/`、`packages/`、`presets/`、工作区清单、锁文件、Cargo 工程、库表、迁移、发布构建或测试命令。没有可继承的 caller、实现符号、UI 交接稿或已关闭 Stage。桌面按可操作、可读回真实状态的功能界面施工。

实验 01～03 的历史位置可用 `git ls-tree --name-only 3902df4:experiments` 查到。采用合入架构的实测结论，正式代码、协议样本和测试独立制作。实验 02 的 SDK 续答证据限于指定组合的 `canUseTool`。实验 03 的大规模组未实际施加背压。两者各有本段必须补的实测。[实验入口](../../architecture/README.md#待实验)

下文路径、符号和脚本均为**拟建目标**，从相应 Task 落地后才可调用。首个可运行版本走常规构建。正式验收需要一台 Mac、随包 Node 24、老板已登录的官方 Claude Code、获准的同源 Git/GitHub 仓库与写权、macOS 本人确认和受系统保护的本机签名身份。厂商登录只传官方配置引用。实验使用测试世界、会话专属配置及同源副本，过程证据留在实例或验收现场。

## 4. Target State

| 从哪里判定 | 达到退出条件时看到什么 |
|---|---|
| 实际改进 | 从桌面 issue 消息循派单找到两个临时 Worker 的领取者、工作树、提交、测试结果、PR 与交货回执。暂停的上级照样收货，收回 Worker 后可在新会话主动查原文。老板在原实例能操作改进后的行为。 |
| 合并与构建 | 双入口同一事项，驳回带原因回原岗。批准绑定的目标满足条件才执行一次。远端实际合并提交、干净检出的源码树、本仓测试、回退兼容结果、签名与安装摘要逐一对得上。 |
| 在途切换 | 三个在途会话分别持长工具、活审批和 MCP 派单。原代理及 Agent 的 PID **和启动时刻**匹配，原请求有结果，派单一次，交接中新信可读，连续水位与缺口可查。下一轮报告新构建。 |
| 当前库退版 | 旧健康版能接管活代理并读写当前库。新信、批准消费、费用和工作树仍在。准备空间不足或验签失败时有具体原因，原版仍可控制。备份能独立读出提交点并验全引用。 |
| 双实例 | 同一用户下 `prod` 与具名开发实例的数据库、端点身份、配置摘要、受管钥匙串条目标识、更新选择、派单、工作树及原会话各归其主。错连返回 `INSTANCE_MISMATCH`。 |
| 玻璃工位及刹车 | 任一岗位聊天能看轮次、插话回执和单独打断的原轮终态。直接上级查得到纠偏、原行动与实际设定。三本账在适用范围正确提醒、停新轮和继续收信。本人决定与授权范围可核对。 |

退出时由 CLI 在关掉桌面后查询同一运行，按同一来源号串起运行义务和直接回归。工程证据齐全即停止，交货是否达标由交办方判断。[退出与运行义务](../../architecture/stages/Stage-1.md#退出条件与验收)

## 5. Scope

**Change Set / Creation Set**　从零建立下表的进程、领域和公开入口，只建各 Task 有调用方的部分。共享入口按 Task-1、6、13、26 分批冻结。Task-1 一次写齐本段 pnpm 包清单、公开子路径和锁文件。四批 schema 及生成物按消息组分目录，各归冻结该组的 Task。首个迁移由 Task-2 独占，之后三批迁移分别由 Task-6、13、26 写入。TS/Rust 线类型由同源 JSON Schema 生成。各领域核对自己的表和约束，表及迁移统一放在 `packages/sqlite-store/`。[项目结构与依赖](../../architecture/PROJECT_STRUCTURE.md#依赖方向)

| Implementation Shape | 唯一写权、依赖与副作用 |
|---|---|
| 客户端 → 引擎 | `apps/desktop`、`apps/cli` 和会话 MCP 使用 `packages/contracts` 与本机传输。普通操作共用目录和处理器，CLI/MCP 映射从目录生成。各入口保留机器错误键，桌面统一文案表映射 `WRITE_CONFLICT`、`EFFECT_UNKNOWN`、`ACCOUNT_LOGIN_REQUIRED`、`PROTOCOL_UNSUPPORTED` 及 `INSTANCE_MISMATCH` 等本段可出现的结果。老板专属动作由可信桌面展示，固定持钥程序逐次做系统本人确认并签挑战，引擎在业务事务内核验消费。渲染进程只拿受限 IPC。Git、gh 由使用者在持有机直接用。 |
| 引擎 → 写线程 → 世界库 | `apps/engine` 仅在入口组装实现。主线程认证、解码、排队。`packages/command-runtime` 在 SQLite 写线程读取权威行，调用各领域公开端口，同事务提交当前行、事件、回执、唤醒及发件箱。提交后执行器登记发送意图再向外执行。结果未知按原号核对。即时查询由只读线程完成。 |
| 组织、在岗、消息和工作 | `packages/domains/` 下的 organization 决定归属和关系，occupancy 决定有效代次、启动尝试与轮次，conversations 决定顺序和逐岗投递，wakeups 兑现来信，assignments 决定领取及交货，owner-inbox 持有老板事项。工作方式来自 `presets/`。领域间传已确认事实，不访问对方私表。 |
| 钱、授权和原文 | budget 独占预留、结算和阈值，privacy 决定私料及业务凭据授权，approvals 绑定规则、动作与一次消费。memory 按已提交来源保存最终原文及显式关系。workspaces 登记持有机、根和工作树。工作区引用带持有设备和根标识，实际路径由持有机解析。artifact-store 登记有来源的产物版本。投影供查询。 |
| 守护、代理、厂商 | `apps/supervisor` 登记启动身份并挑战活代理。引擎与 driver-host、树代理之间的每条消息都带发送端和接收端的设备号、实例号。本段两端实际在同一台 Mac。进程身份由运行设备核对后回报引擎。每棵树的 `apps/tree-proxy` 持有 OS 句柄、控制端点、原始流与 MCP 请求分段。`apps/driver-host` 独占厂商发送权、活 SDK 与回调，`packages/driver-claude` 是唯一 Claude SDK 绑定。MCP 鉴权与语义归引擎。 |
| 构建、选择、激活 | 守护按版本路径启动单独签名的 Mach-O 更新器。更新器核对批准并请求构建签署。此进程与 Agent 共用系统用户，同用户可写的输入能影响送签内容。版本目录外的 RawDeskKeyAgent 在专用 XPC 服务逐条核验发送者。更新器安排代码签名顺序、标识及权限，核对基线和构建清单后提交待签字节。守护登记版本选择，当前世界库的写代次及激活记录决定谁能开新轮。各自在自己的进程落盘，按更新号核对。 |

**Preservation / Direct Regression**　基线从第一份实用构建开始，取它写下的岗位、未读、有效审批、费用、工作树和活会话。新版继续写，旧版再对同一库读写。旧 Orca 世界、代码、配置、数据维持原归属。[直接回归](../../architecture/stages/Stage-1.md#直接回归与范围外事项)

**Explicit Non-Scope**　本段止于一台 Mac、一个官方 Harness 和实际在用的改进。跨 Harness、完整组织工具、定时/自循环/外部 Hook 唤醒、完整记忆检索、多模态、编辑器、浏览器、Computer Use、插件系统、跨机、本地模型、公开发行与长跑留在路线图。低配执行机经局域网派轮归 Stage-3，自备云执行机放到首发以后。实例编号只划分 RawDesk 自管资源，Agent 的原生脚本沿用系统用户权限。[路线图](../../architecture/ROADMAP.md)

## 6. Traceability

同一 Atom 在多个需求下只取该需求在本段绑定的行为。末列给取证层，退出条件沿用冻结契约的原序号。

| 上游义务与产品行为 | 施工落点 | 验证落点 |
|---|---|---|
| Requirement-1 · Atom-2、105，已登录 Claude Code 经官方 SDK 推理、用工具。Atom-10、93，动态 Worker 在上级暂停时继续，交给原岗位。Atom-66、80，换版保活、旧版能用当前库。 | Task-6～12、14～16、24～30、36 | Slice-2、3、6～8。Stage 退出 1、3、4。 |
| Requirement-2 · Atom-31、32、38、67，一个岗位一个在岗代次，可自由派 Worker、认领、回复、交货或返工，由交办者判断。Atom-92、109，两种来源先进同一信箱，轮中合并递交，单独打断。 | Task-3、7、12～18 | Slice-3 的暂停交货和认领回执，Slice-4 的同轮插话。Stage 退出 1、6。 |
| Requirement-3 · Atom-9、37、52、53、54、94，设备和世界各自编号，业务持有工作，层级、职责与上下文提示读预设。Atom-96、121，预设 Worker 为末端，默认无常驻助手。 | Task-1、3、5、14、17 | Slice-1 从空世界读回预设，Slice-3 按需派出、收回，Slice-9 同名实例。 |
| Requirement-4 · Atom-36、95，老板从桌面交办或补充，Agent 读取选定业务目录的材料。Atom-64，原聊天及收件箱共用事项，答复回原岗。 | Task-3～5、9～12、21～23 | Slice-2 的文件内容和真实回复，Slice-5 的两处同号。Stage 退出 1、2。 |
| Requirement-5 · Atom-10、11、26、41、56，岗位和临时 Worker 都能进入结构化聊天，看工作、纠偏或指定轮打断。Atom-57、58、60，老板的话优先，上级可查、自己决定通知谁，Agent 接着做。 | Task-4、12、17～20 | Slice-4 的送达与终态分别取证，Stage 退出 6。 |
| Requirement-6 · Atom-12、43、61、97，消息、行动、结果及纠偏保留原文与持有者。Worker 收回后，新会话可主动沿原记录查回。 | Task-2、3、12、14、18～21 | Slice-4 从交货／行动查归档原文并核对新会话首轮，Stage 退出 1。 |
| Requirement-8 · Atom-3、62、65、99、116，业务及世界计金额，订阅账号按窗口百分比，缺测按有依据的估值派送。80% 一次提醒，100% 停新轮，在途与收信继续，只有老板可提额。 | Task-6、7、9～12、36 | Task-7 局部金额及订正，Slice-2 真实派送和凭据归属，Stage 退出 6。 |
| Requirement-8 · Atom-4、5、69、104、107，私料不进工作提示，凭据限本业务。老板独改三刹车。受管动作逐次批准，驳回连原因回原岗作纠偏，按回调实测范围陈述。 | Task-10、11、19、21～23、32、34、36 | Slice-2 汇合后的拦截实测、Slice-5 双入口及原岗答复，Slice-9 普通 CLI 权限。Stage 退出 2、6。 |
| Requirement-9 · Atom-15、35、77、123，Agent 自用 gh 读 issue、判断、各自改工作树并测试提交，通用工具登记 PR 与交货。Atom-66、124，实际改进自动换上原实例，活轮继续。 | Task-14～17、21～32、36 | Slice-3、5、7～9。Stage 从实际 issue 追到可操作的新行为。 |
| Requirement-12 留存 · Atom-42、43，第一笔起留原行动、纠偏和驳回、原岗、原轮及生效设定。 | Task-2、3、9、12、18～23 | Slice-4 和 Slice-5 的两种配对。Stage 退出 1、6。 |
| Requirement-16 本机部分 · Atom-1、78、81、124，从零承接派工、聊天、工作树、GitHub 和自更新，旧世界资料独立，关桌面世界照常工作。 | Task-1～5、14～17、24、26～32、36 | 仓库入口检查、Slice-1、3、9 与 Stage 关桌面查原运行。 |
| Decision-1、3、4 的寿命、独立控制和令牌。Decision-2、6 的落盘与投递。Decision-5、7 的预设和本机地址。 | Task-1～16、18、21、24～30、32～36 | Task-2、8 的原号和水位，Slice-1 的页大小，Slice-5～9 的真边界。 |
| 契约「真实执行与交付」要求引擎、宿主和树代理显式标明消息两端设备及实例，工作区路径由持有机解析，进程身份由运行设备核实回报。 | Task-1、3、4、6、8、9、12、15、24、35 | Slice-1 首信回读、Slice-2 首轮引用及持有机文件身份、Task-6 的双向协议样本、Slice-3 的持有机工作树、Slice-6 的原树身份回报、Slice-9 的错实例回执。 |
| 四项运行义务含本机脱敏日志与 CLI、世界事件、安全审计、功能实验读数。首版产生的六类直接回归对象。 | Task-2、5、7～10、12、14、18、21、24～32、36 | Slice 现场留读数。Stage 按一次自迭代来源号串读日志、事件、审计和当前库。 |

## 7. Slices

每片只列该片首次取得的证据。Task 的实现可在独立窗口提前完成。依赖某项真实能力的实验，以该能力已经通过为前提。

### Slice-1 — 桌面交办有一封可回读的岗位来信

**依据与 Task**　Requirement-3、4、16，Decision-2、6、7。Task-1～5。

**入口与路径**　桌面选业务目录，打开 CEO 聊天发一条带可辨正文的交办，经本机协议、写线程和真实 SQLite 得到收件回执。

**能力测试与通过条件**　首次建在用库前，用随包 Node 24 和同一组消息、回执、唤醒事务，在两个临时库比较 4096、16384 字节页。两者均用 WAL、FULL、macOS fullfsync，记录版本、回读正确性、提交耗时和库/WAL 字节，按 Task-2 落定参数。Task-2 的临时库可写时，同批验证随包 Node 24 的 `node:sqlite.backup()`。固定读事务的 S 与引用集，让另一连接在复制期间提交带不同引用的新事务，从副本读 S、枚举引用并核摘要。只有副本与固定点一致且现场有并发提交才选用。若不成立，验证 `VACUUM INTO`，以副本内 S 和引用集为准。若仍不成立，只验证架构准许的读线程从一致快照分段复制成普通库文件的路径，同样核对；没有成立的路径按第 11 节处理。记录版本、并发提交和唯一选定路径供 Task-27 使用。再从空测试世界载入默认关系，发信后重开桌面，原岗读到同一消息号、正文、工作区引用和待唤醒位置。此时回执显示「已收件」。这片即可操作。

### Slice-2 — 一封来信能唤醒 Claude，老板看到原轮回复

**依据与 Task**　Requirement-1、3、4、8，Decision-1、3。Task-6～12、35、36。

**入口与路径**　沿 Slice-1 的聊天发问。写线程固定本轮归属并预留，守护启动树代理，可信宿主经 SDK 驱动真实 Claude Code。让它从选定目录读取一份含独特文字的材料，最终回复落回原岗。

**能力测试与通过条件**　在测试世界用本人确认设置限额和业务凭据授权。用无秘密的两份业务标记核对注入，只在获准进程看到对应标记，工作提示中无老板私料。核实厂商轮号、用量来源、回复正文、预留转实扣。只让业务账先到线，三种账的阈值归属由 Task-7 的固定输入覆盖。业务账到 80% 只见一次提醒，100% 后新派送停，已开轮能结束、信照收。本人提额后同一待唤醒项经三本账重新准入。缺测仍用带依据估值。用受控用量输入推动阈值，真实开轮和回复用实际 SDK，核对首轮消息中的工作区引用与持有机回报的卷号、文件号。

**汇合后验证拦截点**　在可丢弃会话加载本地 allow 规则，用真实 SDK、CLI、树代理和写独立标记的无害工具，核对回调收到的原请求和工具写出的标记。记录版本、认证、宿主及实际经过的回调。最长等待和两种 hook 的故障结果见[已完成的定路实验](../../architecture/EXTERNAL_SERVICES.md#claude-不可逆拦截的实测范围)。

### Slice-3 — 两个临时 Worker 在独立工作树交货

**依据与 Task**　Requirement-1、2、3、9、16，Decision-4、6。Task-13～17、33。

**入口与路径**　岗位经真实会话 MCP 派工，Worker 从同一仓库各建工作树、领单、测试、提交，登记产物与 PR 引用，从自己的会话交回原岗位。普通 CLI 与桌面均接相同公开操作。

**能力测试与通过条件**　在同源测试副本上使两个 Worker 的工作时间重叠。从各自的岗位会话取回真实 MCP 派单回执及工作区持有设备。用 Git 分别读回基准、工作树路径和各自提交的内容。让上级暂停，一个 Worker 仍能交货，另一个能回复原单。从岗位信箱核对领取者、测试结果、PR 和派单因果号。用 CLI 查询同一回执。只在参与者请求时收回 Worker，释放其工作树，已登记成果可查。

### Slice-4 — 老板能在原聊天纠偏，新会话能查回原话

**依据与 Task**　Requirement-2、5、6、12。Task-18～20。

**入口与路径**　从岗位及临时 Worker 列表分别打开聊天。对正在用工具的 Worker 插话，另选明确的轮次点打断。源动作和最终回报经持有者入库，记忆在后台按来源号追上。

**能力测试与通过条件**　同一轮中送入上级消息和老板的新要求。工具正常完成，老板要求优先，能看到实际进入哪一轮以及 Agent 随后的答复。打断另有原轮终态。直接上级从原行动打开纠偏，读到逐字原话、岗位、轮次、实际设定。其余岗位没有被主动转发。收回 Worker 后核对新会话首轮输入。由新会话主动读原岗信箱或原派单，从交货行取得原记录号，再沿显式关系找回归档原文、来源和持有者。

### Slice-5 — 受管合并只执行老板在两处看到的同一个决定

**依据与 Task**　Requirement-4、8、9、12，Decision-3。Task-21～23、34。

**入口与路径**　Claude 的执行前回调、受管 git/gh、显式申请都查原动作账。原聊天与统一收件箱打开同一事项。可信桌面取得本次本人证据，执行端消费后才能送往远端。

**能力测试与通过条件**　复用 Slice-2 的失败方向结论，以同源测试 PR 核对受管 git/gh、显式申请和厂商拦截均关联同一原动作。无批准的入口用独立标记取证。对一笔真实驳回，从另一入口及原岗读回原因与纠偏，并查远端未合并。另一笔本人批准只消费一次，读回远端实际结果提交，留给 Slice-7。目标改变需新决定，远端不能原子锁定所需 head/base 时拒绝。事项显示实测覆盖。[合并条件](../../architecture/EXTERNAL_SERVICES.md#合并主分支的执行条件)

### Slice-6 — 慢读、宿主回收和守护重启时仍能控制原轮

**依据与 Task**　Requirement-1、16，Decision-1、3、4。Task-24、25，消费 Task-8、9 的真实实现。

**入口与路径**　从普通控制客户端发原号请求，经独立控制连接到原树。守护与 SDK 宿主分别重接代理，代理继续持有 Agent 管道。

**能力测试与通过条件**　在同一 Mac 分别留三组记录。① Task-25 一接入真实宿主即先测，无须等待桌面审批卡、远端合并或本片另两组。在同一真实 SDK 宿主的不同会话中分别挂起 `PreToolUse` 与 `canUseTool`，按 Task-25 验证计划回收。前者移交前新到的回调仍由旧宿主应答，后者由新宿主接回同一 CLI、同一管道，按原请求号续答。获批工具只写一笔标记，到期未批的工具没有标记。同组另用 60 秒 matcher，在未获批准的 `PreToolUse` 待答时强杀宿主。保留树代理、原 CLI 和管道，记录强杀至新宿主接回并完成 initialize 的实际耗时。须在原调用仍待答且未超时时接回同一 CLI，确认原调用在新宿主下收束且无标记。超时前未接回判「未完成」，放行则按 Task-25 升级。② 在可丢弃实例把每树盘上未确认上限调到 256 KiB，在一棵真实 Claude CLI 活树上产生工具输出，放慢接收方，记录未确认字节实际到线，观察代理停止读取厂商输出。此时独立控制命令仍按原号应答，消费恢复后按水位补读。③ 用真实用户级 launchd 重启测试守护，例如对该实例服务运行 `launchctl kickstart -k`。比较前后 OS 身份、启动时刻、端点挑战、旧轮及原工具结果。同时读取守护、引擎、宿主和原树进程实际继承或设置的 RLIMIT_NOFILE 软上限，核对系统允许时达到 65,536；受硬限时核对实际值、启动位收紧与告警。三组均留控制与提交耗时、进程内存、代理未确认字节，区分控制应答与厂商终态。无需容量矩阵。

### Slice-7 — 已批准的远端提交有可验证的备份和签名候选

**依据与 Task**　Requirement-1、8、9，Decision-2，退出 2、4。Task-26～28，复用 Task-36 的持钥程序。

**入口与路径**　更新器收到已确认的实际合并回执，以更新号准备同一世界的升级基线并请求代签。在独立目录构建，测试与回退兼容通过后，请同一持钥程序签候选程序及构建清单。

**能力测试与通过条件**　取 Slice-5 的实际结果提交，用 Slice-1 已选定的复制路径准备一次升级。独立打开库副本读 S，逐项复核引用文件摘要，用实例公钥验签基线清单；同更新号再次准备仍指向首次完整基线。再验候选构建的清单、签名与批准关联，即使主分支前移仍是原提交。候选尚未取得真库执行权。[备份](../../architecture/ARCHITECTURE.md#备份)

### Slice-8 — 原实例能切换签名构建，旧版能接管当前库

**依据与 Task**　Requirement-1、9、16，Decision-1、2，退出 3、4。Task-29～31。

**入口与路径**　签名候选 → 隔离副本预检 → 原写者交锁 → 守护登记版本选择 → 世界库激活新代次。桌面和 CLI 能查询，回退入口能直达守护。

**能力测试与通过条件**　在测试世界把一封信送入已交锁、未激活窗口，观察原回执可以提交，新开轮等待。激活后下一轮报告实际构建号。随后从守护退回，用旧版在同一库回复这封新信。三笔原请求和切换时的新信在 Stage 的跨版本联验中一起核对。

### Slice-9 — 开发实例能改自己的构建，正式实例照常工作

**依据与 Task**　Requirement-9、16，Atom-124，退出 5。Task-32 复用 Task-36 的独立实例安装和各进程的实例身份。

**入口与路径**　在同一 macOS 用户下，由 Agent 从开发启动器选独立根和源码提交，首装开发持钥程序和引导更新器，在 `<实例根>/Library/Keychains/test.keychain-db` 建立专用测试钥匙串。开发端用自己的两项 Mach 服务、代码签名身份、构建公钥及模拟本人确认，与已启动的 `prod` 各自做真实握手。进入两边的桌面和 CLI，使用同名世界、岗位和工具。

**能力测试与通过条件**　Agent 自行首装，读回测试钥匙串版本 512。重启开发端，确认启动器解锁后持钥程序能用原钥，再派工、建放工作树，用开发持钥程序签候选程序和清单，以开发公钥验签后实际换版。交叉请求两实例的持钥服务均无签名，正式更新器拒绝开发候选。对照前后两边的数据库、端点、配置摘要、持钥 CDHash、证书指纹和钥匙串条目标识、在用版本、派单、工作树、会话 PID 与启动时刻，正式端各项保持原值。测试启动器清掉继承环境。另保留开发端显式编号，带入正式端环境，实握手返回 `INSTANCE_MISMATCH`。普通 CLI 对无害请求尝试签准被拒，正式桌面逐次系统本人确认。核对只用公开标识与回执。[同机多实例](../../architecture/ENGINEERING_STANDARDS.md#同机多实例)

## 8. Execution Graph

**Parallel Work Recommendation**　前置列只列施工实际消费的产物。各 Task 在独立工作树写第 9 节列出的文件，完成局部证明后单独提交。Astra 写后端，Opus 写桌面，审查意见交作者修改。每个施工会话直接施工并加载 `no-pitfall`。汇合接线另行提交，下表的功能作者不兼写公共入口。

| Task | 开写所需的 Task 或实测结果 | 执行者 → 代码审查 | 独立产出 |
|---|---|---|---|
| Task-1 | 文档仓 | Astra → Opus | 工作区清单、导出、首信与安装布局 |
| Task-2 | 1 | Astra → Neon | 首迁移、写事务及页/备份实验入口 |
| Task-3 | 1 | Astra → Opus | 预设、岗位与收件 |
| Task-4 | 1 | Opus → Neon | 桌面岗位及基础聊天 |
| Task-5 | 2、3 | Astra → Neon | 本机服务、稳定启动器与 CLI |
| Task-6 | 1、2 | Astra → Opus | 第二迁移、开轮与授权端口 |
| Task-7 | 6 | Astra → Neon | 预算、在岗与事项 |
| Task-8 | 6 | Astra → Opus | 原树管道、分段与控制 |
| Task-9 | 6 | Astra → Opus | Claude 会话、原请求、引擎重连 |
| Task-10 | 6、36 | Astra → Neon | 桌面登记与代签客户端、事务内验签和业务授权 |
| Task-11 | 4、6 | Opus → Neon | 预算、隐私与统一事项入口 |
| Task-12 | 5、7、8、9、10、35 | Astra → Neon | 实际首轮调度、持有机解析与归档 |
| Task-13 | 6 | Astra → Opus | 第三迁移、工作与批准引用 |
| Task-14 | 3、7、13 | Astra → Opus | 临时岗、认领、交货 |
| Task-15 | 12、13 | Astra → Neon | 真实工作树、成果及工具位置 |
| Task-16 | 2、13 | Astra → Opus | MCP 引擎处理与 CLI 适配 |
| Task-17 | 4、13 | Opus → Neon | Worker 与交货视图 |
| Task-18 | 9、12、13 | Astra → Opus | 同轮介入、打断与回执 |
| Task-19 | 13 | Astra → Neon | 来源原文与显式关系 |
| Task-20 | 17 | Opus → Neon | 聊天接管与原文视图 |
| Task-21 | 7、10、13 | Astra → Neon | 原动作及审批的一次消费 |
| Task-22 | 15、21 | Astra → Opus | 受管 git/gh、实际合并回执 |
| Task-23 | 11、13 | Opus → Neon | 规则与可复用审批卡 |
| Task-24 | 12 | Astra → Opus | launchd、守护接回与控制读数 |
| Task-25 | 12、34 | Astra → Neon | 安全点回收并续答原号 |
| Task-26 | 13 | Astra → Opus | 版本票据、清单与兼容入口 |
| Task-27 | 12、15、26、备份选型 | Astra → Neon | S、全引用与可验基线 |
| Task-28 | 26、36 | Astra → Opus | 独立 Mach-O 更新器、构建代签客户端与打包 |
| Task-29 | 12、16、21、27 | Astra → Neon | 交锁、写代次、激活 |
| Task-30 | 24、28 | Astra → Opus | 守护选择、稳定启动与退回 |
| Task-31 | 4、26 | Opus → Neon | 桌面换版重启与恢复聊天 |
| Task-32 | 4、15、24、30、36 | Astra → Neon | 双实例启动与验收入口 |
| Task-33 | 8、13 | Astra → Opus | Rust 回环 MCP 请求分段 |
| Task-34 | 9、21、Slice-2「汇合后验证拦截点」 | Astra → Neon | Claude 的 `PreToolUse` 拦截与原请求应答 |
| Task-35 | 6 | Astra → Opus | 运行设备的 macOS 进程身份 |
| Task-36 | 6 | Astra → Opus | 固定持钥程序、首装与维护、本人确认和构建签署两个 XPC 服务 |

**实测前置**　「备份选型」只等 Task-2 的临时库，在 Slice-1 页对比时一并取证。Slice-2 在首信接线（4、5）和首轮接线（11、12）后，用真实会话核对 `PreToolUse` 拦截点。Task-25 只等活树和 Task-34 的权限实现，使用同一审批处理器及原请求，接好即测。36 的局部证明用独立的签名客户端。10 的真实双版桌面完成标志等 28 的打包脚本。10 先交付客户端、引擎消费端及局部证明，12、21 取得各自其余施工前置后即可开工。其余 Task 达到表内前置即可开始，真实能力汇合时再装入各自实现。

**并行窗口**　1 完成可开 2、3、4。2 完成即可开 6，6 后可开 7、8、9、13、35、36，已有 4 时也可开 11。13 后可开 26。36 交付后 10 可开工，28 取得 26、36 后可与 10 并行。以下只按开工依赖以及备份选型、拦截定路两项实验计算，双版桌面联验不计入开工边。36 个 Task 的依赖偏序最大反链是 **13 个独立 Task 窗口**。例如 14、16、18、19、20、22、23、24、25、27、28、31、33 可以同时施工。把可达关系做二分图最大匹配得到 23 对，上界为 36 − 23 = 13。该数只计功能代码窗口，不把审查、公共入口接线或同一真机上的故障实验计入。

**公共文件的唯一写入者**　Task-1 独占根脚本声明、全部 pnpm 包清单、公开 exports、TS 配置与 pnpm-lock.yaml。Task-1/6/13/26 分别拥有本批 schema 和同名生成目录，运行生成命令时按组写入；各组自带本组的操作目录。Task-2 独占 writer.ts 并提供事务内校验端口，Task-29 只写写代次实现。Rust 代理 Cargo.toml 与 Cargo.lock 只归 Task-8，首次锁齐该目标在本段实际使用的依赖；Rust 协议 crate 的清单归 Task-6。各功能 Task 不改公共 index、入口或他人测试。

| 接线提交的固定作者 | 独占公共文件（后续各次修改仍归同一接线窗口） |
|---|---|
| 后端 Astra；Opus 或 Neon 按下表审 | `apps/{engine,supervisor,cli,driver-host}/src/main.ts`、`apps/tree-proxy/src/main.rs`。分别静态导入已交付的领域/写线程装配、启动/版本选择、公开命令、SDK/回调和代理通道。更新器由守护按独立可执行路径启动。 |
| 桌面 Opus；Neon 审 | `apps/desktop/src/{main.ts,preload.ts,renderer/App.tsx,renderer/Chat.tsx}`。在这些入口挂受限 IPC、导航和叶组件。统一收件箱沿用 Task-11 的 OwnerItems，审批卡以组件参数接入。 |

同一公共文件的接线提交串行。每行输入合入后才写该行接线；两个作者各提独立提交并接受独立审查。只需现有端口的局部证明在功能分支完成。下列早测在自己的可丢弃现场运行，其他 Slice 的界面或合并结果不构成前置。

| 汇合点 | 接线输入与实际调用 | 审查与能力证明 |
|---|---|---|
| Slice-1 | 4、5 接桌面、CLI、守护与写线程，调用 2、3。 | Neon 审前后端；页比较、备份选型先随 2 做，桌面回读首信。 |
| Slice-2 | 首信接线后把 7～10、35 接到 12。11 经桌面主进程调用 10，10 接到 36，同一已登记控制端供引擎验签。挂宿主及 Rust 代理入口。 | 后端 Opus 审，桌面 Neon 审。真实轮、一本预算账、本人确认和业务授权，随后立即测拦截。 |
| 宿主权限与回收（Slice-6 ① 提前） | 21、34 交付先接动作处理与宿主回调；25 合入立即接回收入口。在原厂商会话走真实 canUseTool 续答，不等 22、23、24。 | Neon 审后端；安全点回收、原号与一次标记取证一次，Slice-6 引用。 |
| Slice-3 | 14、15、16、33 合入后接引擎、CLI、Rust 代理与宿主 MCP 配置，17 接桌面。 | 后端 Opus 审，桌面 Neon 审；真实双 Worker 交货。 |
| Slice-4 | 18、19 合入后接轮控制、驱动及原文采集，20 接原聊天。 | 后端 Opus 审，桌面 Neon 审；插话、打断与主动查原话。 |
| Slice-5 | 21、22、34 接同一动作账和远端执行，复用已接的宿主权限入口；23 接 11 的收件箱及聊天。 | 后端 Opus 审，桌面 Neon 审；两处同号、一次真实驳回与一笔真实合并。 |
| Slice-6 ②③ | 24 接 12 的库存、8 的控制和 35 的身份接口。 | Opus 审；小上限真实停读及 launchd 接回，引用已取得的 ①。 |
| Slice-7 | 26～28 接基线、更新器和实际合并回执。28 经 36 对本次基线、候选程序及构建清单请求代签。 | 后端 Opus 审。消费 Slice-5 的结果提交，用原实例公钥独验基线和候选。 |
| Slice-8 | 29、30 接引擎写线程与守护的选择/激活；把写代次校验注入 2 的唯一写口，7 的准入、16/33 的原号回执、21 的消费均经此口。31 接守护通知与新桌面。 | 后端 Neon 审，桌面 Neon 审；交锁期间收信、旧版写当前库。 |
| Slice-9 及 Stage | 32 接 24、30 的实例服务和换版入口；全部接线完成后由 Astra 组装实际构建。 | Neon 审双实例及桌面，Opus 审后端交接；同机实握手和第 10 节自迭代。 |

## 9. Tasks

每项标题给目标，元数据给 Slice、上游依据与 Reasoning。第 8 节对应行即前置、作者、审查者和汇合约定。以下路径均相对仓库根。每项独占列出的源文件及对应的局部测试；未单列的测试写进所属包的 `test/task-<编号>/`。所有 pnpm 包导出与清单一次由 Task-1 登记。共享入口只在第 8 节约定的收口提交接线。除已点名的前置实现，所有新增项在第 3 节的起点均无同义实现。局部证明中的固定输入可以用端口替身。第 7 节要求真实边界的证据按实物取得。

### Task-1 — 建立首封信的构建入口与共享契约

Slice-1 · Requirement-4、16，Decision-2、6、7 · **Reasoning: Medium (7)**

- **目标与写面**　`package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`tsconfig.base.json`、首次消息组 `packages/contracts/schema/base.json`、`packages/contracts/generated/base/`、`packages/contracts/src/base.ts`、`scripts/{gen-contracts,build,test}.mjs`、`packages/command-runtime/src/ports.ts`。独占本段各 TS 工作区包的 package.json、tsconfig.json 和桌面 electron.vite.config.ts。一次声明 React/Electron、Claude SDK、quicktype-core、node-gyp、Vitest、electron-vite、@electron/packager、@electron/fuses 与各域包依赖，锁定版本。包清单显式列允许的公开子路径，不建汇总 index 去导入尚不存在的实现。 **新增依据**　文档仓没有构建清单、命令信封或可导出的类型。
- **动作**　固定 pnpm、严格 TS、Node 24。用 quicktype-core 从 JSON Schema 按组生成 TS 与 Rust（serde），生成脚本按组写入，迁移和公开操作目录同批分文件。根脚本用 tsc -b 检查已接入目标、electron-vite 构建桌面、@electron/packager 封装，Vitest 跑本地测试，Cargo 用 --locked。预登记 `pnpm test:compat` 调用 Task-26 的脚本。建 `pnpm gen:contracts`、`pnpm build`、`pnpm test` 入口，构建与测试只收当前已接入的包。冻结 `CommandEnvelope`、`Receipt`、实例/设备/世界/岗位地址、消息、逐岗回执、事务及只读端口。冻结 `WorkspaceRef {ownerDeviceId, rootId, relativePath}`，从首封信的业务绑定开始持久化。持有机登记用户所选根和本机路径，跨进程开轮只传引用。冻结首次打包就使用的布局。macOS 正式根由 `getpwuid(getuid())->pw_dir` 固定为 `<pw_dir>/Library/Application Support/RawDesk/instances/prod`。非 `prod` 由启动器分配独立绝对根，默认可用同级的实例号目录，证明构建以临时根为实例根。各根的相对布局一致，固定启动器 `bin/rawdesk-launcher`，只读构建 `versions/<build>-<digest>/` 内含 `RawDesk.app`、`bin/` 和随包运行时，`current` 指向已登记的构建。冻结桌面和更新器两种调用方身份，每个实例使用自己的本机自签代码签名证书指纹，加各自的程序标识 `com.rawdesk.desktop` 或 `com.rawdesk.updater`。实例短目录中守护固定 s.sock，引擎按启动号独占 `e-<launchId>.sock`，Task-5 实现此寻址。目录先登记 `organization.create` 应用预设、`conversation.send/read/subscribe`、`activity.query/subscribe` 和 `runtime.status`，明确调用身份、错误键及可生成的 CLI/MCP 映射。CLI 按域和动词分词，复合动词转短横线。
- **本地证明与完成标志**　生成 TS 后用同一信封编译发送与读取两个调用方。重复生成无差异，公开请求可带命令号、目标与预期版本，生成源可定位。这是首次共享合同。

### Task-2 — 世界库只在写事务提交后确认收件

Slice-1 · Decision-2、6，退出 1，提交耗时与领域事件 · **Reasoning: Medium (7)**

- **目标与写面**　`packages/sqlite-store/src/{world-db,writer,read-worker}.ts`、`packages/sqlite-store/migrations/001-world.sql`、`packages/sqlite-store/test/{page-size,backup-snapshot}.ts`、`packages/command-runtime/src/execute.ts`。复用 Task-1 事务端口。 **新增依据**　信封只描述请求，持久原子提交由存储与写线程实现。
- **动作**　每个世界使用一个数据库和一个专用写线程，在同一事务读权威行、执行业务判断、写当前行、事件、回执、信箱、唤醒及发件箱。用世界、认证来源设备、主体、来源代次、命令号查重，另存规范参数摘要。提交后应答。外部动作留给执行器。写线程入口在 BEGIN 后、任何领域写入前调用同一事务内的写权校验端口，覆盖所有写命令；Task-29 提供代次校验并由 Slice-8 接线注入，writer.ts 只归本 Task。读线程按提交序查询。发布设置含 WAL、FULL、fullfsync、secure_delete、INCREMENTAL，独立连接做 WAL 检查点。保留从首笔起的原文、持有者、因果号和当时设定引用。
- **本地证明与完成标志**　固定命令同号同参取原回执，同号异参报冲突，预期版本过时报 `WRITE_CONFLICT`，失败提交没有已收回执。页大小实测归 Slice-1，可在本 Task 具备建库入口时先执行。两种页均正确时采用相同工作量下提交尾耗时较低者，耗时同值看 WAL 字节，再同取 4096。写下选定参数及适用 Node/SQLite 版本后才为首个正式使用的世界建库。

### Task-3 — 默认世界能按岗位持久收下第一封信

Slice-1 · Requirement-2、3、4、12，Decision-5、6 · **Reasoning: Medium (5)**

- **目标与写面**　`presets/default/{world.json,roles/}`、`packages/domains/organization/src/preset.ts`、`packages/domains/conversations/src/mailbox.ts`、`packages/domains/wakeups/src/mail.ts`。领域只依赖 contracts 值类型并返回本域变更，由 command-runtime 用 Task-1 的事务端口提交。 **新增依据**　通用信封不持有组织关系和岗位收件规则。
- **动作**　复用安装时生成的设备编号，建世界时另分配世界编号。按 Task-1 的 WorkspaceRef 保存业务绑定，首封信和唤醒项沿用同一引用。套用预设产生有版本的岗位关系，CEO/Leader/PM/Worker 职责、Worker 末端和上级查看标签都在预设中。初始岗位无常驻助手。两类来信共用发送处理器，按消息号与收件岗固定成员版本、完整正文、逐岗投递和可合并的待唤醒标记。
- **本地证明与完成标志**　用固定预设和一份消息调用同步领域接口。取到独立世界地址、有向上下级、含持有设备号的业务引用和一封可追到发信人的待投递消息。换显示名不改变原岗位地址。

### Task-4 — 老板从 Electron 岗位列表发出交办

Slice-1 · Requirement-4、5、16 · **Reasoning: Medium (5)**

- **目标与写面**　`apps/desktop/src/{main/shell.ts,preload/mail.ts,renderer/Roster.tsx,renderer/ChatBody.tsx,renderer/errors.ts}`。复用 Task-1 的操作与错误键。 **新增依据**　此前只有线协议，需要可操作的桌面入口。
- **动作**　Electron 启动前按实例设置用户数据目录、锁和目标端点。主进程只经受限 IPC 调用客户端。本机选目录时登记持有设备、根标识及本地映射，发送与回读使用 WorkspaceRef。React 提供选择工作目录、岗位列表、聊天输入和原信回读。按快照水位续订。将已收、待送、提交冲突和错实例映射到文案，能保留待更正的草稿。
- **本地证明与完成标志**　组件用一条确定回执渲染原岗、消息号和「已收件」，检查发送参数及 preload 导出类型。桌面包能独立编译，渲染层仅消费公开状态。

### Task-5 — 独立后台向桌面和 CLI 提供同一世界事实

Slice-1 · Requirement-1、16，Decision-1、7，本机日志与 CLI · **Reasoning: Medium (6)**

- **目标与写面**　`apps/engine/src/server.ts`、`apps/supervisor/src/start.ts`、`apps/cli/src/mail.ts`、`apps/supervisor/native/launcher.c`、`packages/device-transport/src/local.ts`、`packages/diagnostics/src/local-log.ts`。接 Task-2 写线程与 Task-3 公开领域入口。 **新增依据**　领域变更和界面已经有入口，尚无持库进程或独立查询客户端。
- **动作**　选定实例根 → 启动 supervisor → 启动 engine → 连接客户端。安装时持久保存设备编号，各端挑战并核验实例，身份来自连接。实例的 0700 短目录中，守护稳定监听 s.sock，每个引擎按启动号独占 `e-<launchId>.sock`（完整路径 ≤96 字节），守护登记当前持写权端点。代理保有自己的控制/输出端点，持久连接可经守护找到当前写者。稳定启动器由 xcrun clang 编译，启动后台进程时用 getrlimit/setrlimit 提高 RLIMIT_NOFILE 再 exec，让子进程继承实际值。目标至少 65,536，受系统限制时按实际值收紧本机启动位并告警。首次建世界走 Task-3。普通 CLI 显示目标实例并经协议读 `runtime.status` 与岗位信箱。写本机轮转结构化日志，保留构建、组件、命令号、结果、耗时，省去令牌、密钥、登录秘密。
- **本地证明与完成标志**　本地服务和 CLI 编译后，读状态响应中的实例号与提交序号。用合成令牌检查输出没有原值。Slice-1 可从真实桌面收信，后续注册点在引擎入口。

### Task-6 — 冻结开轮、树代理和本人控制的跨进程边界

Slice-2 · Decision-1、3、4，Requirement-8 · **Reasoning: Medium (6)**

- **目标与写面**　`packages/contracts/schema/{round,tree,driver,owner}.json`、`packages/command-runtime/src/round-ports.ts`、`packages/sqlite-store/migrations/002-round.sql`、`packages/contracts/generated/{round,tree,driver,owner}/`、`packages/contracts/generated/rust/{Cargo.toml,Cargo.lock,src/lib.rs}`、`packages/system-integrations/src/darwin/owner-port.ts`。依 Task-1 的生成源产出 TS 类型与可独立编译的 Rust 协议 crate。 **新增依据**　普通收件回执不能表达运行代次、在途批准或管道水位。
- **动作**　冻结双向消息头的发送设备号/实例号、接收设备号/实例号。引擎、driver-host、树代理按真实连接核对后传给目标端。开轮帧只带 WorkspaceRef，不设 cwd 或绝对路径字段。冻结持有机解析后的卷号、文件号回报，以及 Task-10/11 共用的本地接口 `confirmAndSign(challenge, operationDigest) → signedProof | cancelled`。沿用 Task-1 的每代端点约定：按守护登记、设备/实例、引擎启动号重新握手，活轮和厂商请求号继续沿用。固定启动号、运行设备回报的进程启动身份、树/连接代次、活轮与请求号、连续水位及缺口，分开控制、原始输出和 MCP 请求。固定一次开轮凭证、已用/预留/订正、作用域授权、本人挑战/决定、原厂商应答和原轮终态。加执行状态/三本账/原文来源/审计的存储约束。公开登记 B-1、B-2 中的 `privacy.setGrant`、`inbox.list`、`inbox.read`、运行状态及本段用到的控制接口，明确老板项只在可信端可用。
- **本地证明与完成标志**　用可分辨的两端地址做 TS→Rust 请求及 Rust→TS 应答，收发地址和原号逐项匹配，缺设备或实例字段的报文不能通过校验。厂商接受和消费分别编码。两种语言的类型、迁移和端口可独立构建，供 7～11 同时消费。

### Task-7 — 每次新开轮只占一笔预算

Slice-2 · Requirement-1、8，预算事件及安全审计 · **Reasoning: Medium (8)** · **Criticality: Sensitive**

- **目标与写面**　`packages/domains/budget/src/{reserve,settle,limits}.ts`、`packages/domains/occupancy/src/attempt.ts`、`packages/command-runtime/src/admit-round.ts`、`packages/domains/owner-inbox/src/{item,budget-alert}.ts`。复用 Task-6 的开轮与账目端口。 **新增依据**　收件允许在额度耗尽时继续，开轮需要预算 owner 自己作准入和结算。
- **动作**　同事务固定业务、世界、可选账号窗口、执行设备及实例、岗位代次、实际账号配置、规则及目标轮，预留并签发单次凭证。Worker 沿用业务归属，接回活轮沿用原消费号。两本金额账共用消费号，定点计价。订阅窗口独立记基点。按官方用量去重，缺配额注明估算依据、时间与可信度，缺价按已定估价规则。终态转实扣，晚到证据按原号追加差额。80% 提醒与 100% 停新派送写同一事实，保持在途和收信。由 owner-inbox 在同事务建立带来源的事项，供原岗和统一收件箱读取。限额改变消费本人证据并审计。
- **本地证明与完成标志**　给同一轮重复预留、重复用量并送晚到订正，核对原消费号的一笔预留、净消费和订正，以及账号窗口的用量基点。迟到代次领不到新凭证。以三组输入分别让业务、世界和账号先到 80% 和 100%，核对触发账本、单次提醒和阻止新预留。[预算语义](../../architecture/ARCHITECTURE.md#预算的三本账)

### Task-8 — Rust 树代理独立持有管道、缓冲和控制端点

Slice-2 · Decision-1、4，实验的控制耗时与未确认缓冲 · **Reasoning: Medium (8)**

- **目标与写面**　`apps/tree-proxy/src/{lib,process,spool,control}.rs` 与 `apps/tree-proxy/{Cargo.toml,Cargo.lock}`。复用 Task-6 生成的线类型。 **新增依据**　线类型不能持有跨引擎寿命的 OS 管道和句柄。
- **动作**　代理接令前核对两端设备号与实例号。每树以独立会话、独立描述符持有原 CLI、stdout/stderr 与控制套接字。原始帧按树、代次、序号分段持久化。消费者只确认已持久的连续位置，按最小水位回收。按规范限制未确认内存、分片和磁盘缓冲，从实例配置读每树盘上未确认上限，默认 1 GiB；到线上游停读，水位推进后恢复。代理启动时将 RLIMIT_NOFILE 提到系统允许值并回报，供守护按 Task-5 的规则控制启动位。控制走独立连接和处理容量。Slice-2 仅开管道与控制端点。
- **本地证明与完成标志**　用固定分段制造中间序号缺口及一条旧代确认，读回连续水位和保留段。用固定分段计数核对无配置时 1 GiB 到线停读。cargo test --lib 可独立编译并报告未确认字节，正式背压由 Slice-6 测。[控制与落盘](../../architecture/ENGINEERING_STANDARDS.md#控制与落盘资源)

### Task-9 — 可信 driver-host 把真实 Claude 回报绑定原轮

Slice-2 · Requirement-1、4、8，Decision-1、3 · **Reasoning: Medium (7)**

- **目标与写面**　`apps/driver-host/src/{session,checkpoint,engine-link}.ts`、`packages/driver-claude/src/{sdk,events}.ts`。只在 Claude 绑定加载 SDK，消费 Task-6 的代理接口。 **新增依据**　原生代理只持有 I/O，官方会话对象与回调由可信宿主持有。
- **动作**　以 `spawnClaudeCodeProcess` 接代理持有的真实 CLI，以官方登录配置引用和明确可执行路径启动。按会话使用持有机解析出的本地 cwd 调 SDK，获取获准凭据、岗位设定与实际版本。会话传 `--setting-sources=user,project,local`、`extraArgs["system-prompt-snapshot"]="off"`、`DISABLE_AUTOUPDATER=1`，保留真实 HOME，仅另选目录时传 `CLAUDE_CONFIG_DIR`。订阅额度从 `rate_limit_event.rate_limit_info.unifiedWindows` 读取。共用宿主不改进程全局环境或当前目录。首轮用 CLI 原生工具读材料，显式会话配置只发布已接好的服务，RawDesk MCP 在 Task-16 接好后才加入。可信端按连接核对两端的设备号、实例号及开轮凭证，独占发送权。只断引擎连接时，宿主保持 SDK、原管道和待答回调，按守护登记与新写者重握手并报活轮、原请求与水位。引擎连接代次可换，厂商连接仍须有效；真实厂商断连、超时或取消按原状态处理。保存会话号、原请求、活动轮、读取位置后才确认代理。报告最终正文、工具结果、实际配置、usage 与额度窗口的依据。
- **本地证明与完成标志**　用自制脱敏报文核对相同来源的重复用量、终态与单独的工具结果。检查适配器包以外的导入。固定版本的宿主可与代理端口编译对接，真实 SDK 结论在 Slice-2 取得。

### Task-10 — 引擎验证本人的单次授权，业务凭据按执行归属注入

Slice-2 · Requirement-8，Atom-4、62、69，安全审计 · **Reasoning: Medium (7)** · **Criticality: Critical**

- **目标与写面**　`packages/domains/privacy/src/{grant,injection}.ts`、`packages/command-runtime/src/owner-authorize.ts`、`packages/system-integrations/native/macos/owner/{owner-proof.mm,binding.gyp}` 及各包的 Task-10 用例。复用 Task-6 挑战、Task-36 的 C 语言 XPC 客户端和已有事务。**新增依据**　桌面需把本次操作交给持钥程序确认，引擎需核验原操作及一次消费。
- **动作**　可信桌面主进程继续从 `Resources/native/owner-proof.node` 调用 `enrollControl()` 和 `confirmAndSign(challenge, operationDigest)`。原生模块用锁定的 Electron headers 和 node-gyp 编译，链接 KeyAgentIPC 的 C 目标。由桌面冻结同一份挑战快照并作规范编码，连同所展示的操作摘要提交本人 XPC 服务，保持现有返回形状。首次需要可信控制端时，经持钥程序确认登记，主进程按原格式原子写 `owner-control.json`。已有登记直接使用。桌面展示的摘要和整份挑战须相符，持钥程序逐次系统确认后返回签名，取消时返回取消结果。引擎以本实例已登记公钥核对控制端、实际命令、目标版本、有效期和随机挑战，在业务事务内消费。业务凭据逐引用核对已认证连接、执行归属与冻结授权版本再注入。工作提示只取获准的工作设定。审计只记身份类型、授权版本、引用、动作与结果。`binding.gyp` 只编译客户端，装包归 Task-28。
- **本地证明与完成标志**　用合成业务 A/B、重放、错摘要、错目标和过期挑战核对无越权或变更。用两版同证书同标识、CDHash 不同的签名桌面连接同一持钥程序，以临时根作为编入的非 `prod` 实例根，在 `<临时根>/Library/Keychains/test.keychain-db` 上读回 512，使用系统本人验证后端由本人登记一次，分别确认新挑战，两次签名均以原登记公钥对收到的原字节验过。双版真实桌面联验用 Task-28 打包步骤。取消一次无签名、无业务提交，第二版无钥匙串访问授权弹窗。共享 Node 或普通 Agent 直接请求本人服务被拒，公开操作须有逐次确认的有效授权才能改三个刹车。核对系统确认框中的操作、目标、目标版本和实例，金额和 PR、提交明细由桌面展示。沿用既有原因键。[持钥证明环境](../../architecture/ENGINEERING_STANDARDS.md#macos-固定持钥程序)

### Task-11 — 可信桌面能设预算和业务授权

Slice-2 · Requirement-4、8，Atom-3、4、62、64、69 · **Reasoning: Medium (5)**

- **目标与写面**　`apps/desktop/src/{main/owner-control.ts,preload/owner.ts,renderer/Budget.tsx,renderer/Privacy.tsx,renderer/OwnerItems.tsx}`。用 Task-6 的控制端协议和 Task-4 的受限 IPC。 **新增依据**　普通聊天入口没有逐次系统本人确认的权限。
- **动作**　显示本轮适用的业务/世界金额、订阅百分比、读数来源和估算。预算提醒在原聊天和收件箱引用同一事项。每次改限额、凭据授权均展示规范摘要、目标和影响，通过 Task-10 请求持钥程序做系统本人确认，只把当次签名响应送引擎。控制密钥留在系统保护边界内。
- **本地证明与完成标志**　从渲染层类型与两份固定事项核对文案、同号跳转和确认取消后无提交。按 Task-6 的本地接口独立编译，Slice-2 的桌面接线连上 Task-10 的原生实现。

### Task-12 — 信箱的一个唤醒兑现为可追溯的真实回复

Slice-2 · Requirement-1、4、8、12，Decision-1、3 · **Reasoning: Medium (7)**

- **目标与写面**　`apps/engine/src/execution/{wake,dispatch,ingest}.ts`、`apps/supervisor/src/{inventory,start-tree}.ts`、`packages/artifact-store/src/raw-segments.ts`。组装 Task-5 的写者、7～10 的准入、启动和回报。 **新增依据**　开轮、管道和 SDK 各有实现，需要按同一已提交的来信兑现并归档结果。
- **动作**　按稳定启动号登记，由运行设备核对系统句柄、PID、启动时刻和代理挑战后回报引擎，回报携带两端地址，用 Task-35 提供的本机进程身份。收到开轮 WorkspaceRef 后由持有机查根映射、解析相对位置，回报卷号和文件号，仅将解析所得 cwd 交本地 SDK。按本次业务绑定开轮。写发送意图后才交输入，分开已排队、可能已写、厂商接受、原轮消费，已发未确认留待核对。消费推进连续水位，轮终检查未读和唤醒标记。规整最终行动、消息和结果，从第一笔保存原文、来源、持有者、岗位/轮/设定和命令号。运行设备的代理暂存原始帧，世界主机的归档线程按业务归档封段，提交摘要和范围后确认。CLI/桌面从已提交状态看在途工作与实际引擎构建。
- **本地证明与完成标志**　固定一次回报及一份迟到确认，核对原尝试只记一次、缺口仍在、轮终可拾起期间到信。由同一执行器接到正式 SDK 与代理即可运行 Slice-2。

### Task-13 — 冻结派单、纠偏和批准共同引用的对象

Slice-3 · Requirement-2、5、6、8、9，Decision-2、4、6 · **Reasoning: Medium (6)**

- **目标与写面**　`packages/contracts/schema/{work,intervention,original,approval}.json`、`packages/command-runtime/src/work-ports.ts`、`packages/sqlite-store/migrations/003-work.sql`。另独占 `packages/contracts/generated/{work,intervention,original,approval}/`。在现有轮号和授权上扩充对应分组的操作、类型与端口。 **新增依据**　轮次标识不能表达原派单、可交付版本、原行动与老板决定的关系。
- **动作**　固定派单/认领版本、原岗位信箱、工作树基准与产物版本、原行动/纠偏/设定引用、实测拦截范围、老板事项/批准/目标/消费号。登记本段用到的派工、工作树、产物、记忆原文关系、插话/打断及审批操作。冻结领域行、唯一约束、接线端口与投影视图输入。公开操作只随实际处理器开放。
- **本地证明与完成标志**　同一份派单、原行动和请求样本能分别作为交货、纠偏、审批处理器的输入，CLI/MCP 生成表只给普通主体公布普通操作。各窗口按固定字段独立实现。

### Task-14 — 岗位能派出 Worker，一份单只有一个领取者

Slice-3 · Requirement-1、2、3，派单与交货事件 · **Reasoning: Medium (7)**

- **目标与写面**　`packages/domains/{organization/src/workers,assignments/src/work,occupancy/src/close-worker}.ts`、`packages/command-runtime/src/assignment-commands.ts`。复用 Task-3 的岗位/信箱、Task-7 的预算和 Task-13 的派单端口。 **新增依据**　基本岗位和来信不记录领取者、竞争版本或交货归属。
- **动作**　按预设及调用意图创建临时岗，按已有开轮入口唤醒。`assignments.dispatch/claim/deliver` 经各 owner 同事务写领取者、预期版本、给原岗的消息、成果引用和回执。回复/返工指回原单。收回时结束在岗、吊销该代令牌，归档岗位引用与历史。在岗和唤醒的普通暂停/恢复操作只改变指定上级的新轮兑现。已派出的 Worker 与上级的当前会话独立。执行者决定何时交货或收回。
- **本地证明与完成标志**　两份竞争认领读同一版本，只有一次条件写成功，另一份可见实际领取者。用暂停的上级记录调用交货，原岗位信箱新增一封且有因果号。

### Task-15 — 工作树和交货产物都能定位到持有机与提交

Slice-3 · Requirement-4、9、16，Atom-77、95、123 · **Reasoning: Medium (6)**

- **目标与写面**　`packages/domains/workspaces/src/trees.ts`、`packages/system-integrations/src/git/{resolve,worktree}.ts`、`packages/artifact-store/src/delivery.ts`。用 Task-13 的工作树、产物端口。 **新增依据**　消息引用无法标识持有机上的真实检出和产物字节。
- **动作**　根据用户选择的目录在持有机登记仓库、基准、独立检出路径、所属实例与 Worker。工作树复用首信的 WorkspaceRef 和 Task-12 的持有机解析端口，绑定独立工作树的根和相对位置。由持有机核对工作区号、用户路径、实际路径及卷/文件身份，恢复时重新解析。通过真实 Git 建树、识别、释放调用者指定的树。登记原派单、提交、测试命令/结果与 PR 引用，版本摘要随产物保存。Agent 自用 `gh issue view` 等已有命令读 issue 和 PR。引擎只记录可核对事实。实例启动时跳过有 RawDesk 标记的包装目录，解析并固定真实 git/gh 路径供 Task-22 复用。
- **本地证明与完成标志**　用本地临时 Git 仓建放一棵登记的树，持有机从引用解析的顶层、基准和提交等于 Git 的实际结果，产物能反查原单。两个真实 Worker 同时提交在 Slice-3 证明。

### Task-16 — 会话 MCP 与 CLI 可以调用同一项普通操作

Slice-3 · Requirement-2、9、16，Decision-4 · **Reasoning: Medium (6)**

- **目标与写面**　`apps/engine/src/mcp/{server,identity}.ts`、`apps/cli/src/tool.ts`、`packages/command-runtime/src/session-caller.ts`。按 Task-6、13 冻结的请求帧与操作目录对接 Task-2 的命令回执；Rust 转发和实际派工处理器由 Slice-3 接线提交装入。 **新增依据**　代理只保留请求字节，工具解释与主体判定归引擎。
- **动作**　引擎处理 MCP 初始化、列工具、参数校验和令牌核验。CLI 使用按岗位代次可吊销的会话令牌。接收方从认证连接确定设备、世界、岗位、作用域和代次。代理按自身实例号和请求序号标识一次调用，重接取原回执。显式重送同一业务命令时保留该命令号。普通客户端可查决定、申请批准，不能签准。会话令牌只存摘要，按代次吊销。MCP 的目录与参数解释全部留在引擎。
- **本地证明与完成标志**　同一认证来源经两个传输入口提交同号同参，命中同一处理器并取到同一回执。字段错误指到 schema 路径。工具表可由官方会话实际加载。

### Task-17 — 从原派单能打开临时 Worker、工作树和交货

Slice-3 · Requirement-3、5、9、16 · **Reasoning: Low (4)**

- **目标与写面**　`apps/desktop/src/renderer/work/{Workers,Assignment,Delivery}.tsx`。用 Task-4 的岗位导航、Task-13 的普通操作与只读投影。 **新增依据**　基础岗位列表没有派单、临时岗及成果之间的可操作入口。
- **动作**　列表显示岗位与临时 Worker 的实际运行状态，点入复用同一聊天。派出、领取、交货、收回和工作树操作调用普通公开处理器。交货行展示提交、测试结果与 PR 来源，按引用可返回原派单或聊天。
- **本地证明与完成标志**　使用两个同名、不同编号的 Worker 投影，点开各自的真实引用并检查发出的目标和操作键。收回后的交货仍能从原单打开。

### Task-18 — 轮中插话与指定轮打断各有自己的回执

Slice-4 · Requirement-2、5、12，Atom-57、60、92、109，控制事件 · **Reasoning: Medium (7)**

- **目标与写面**　`packages/domains/{conversations/src/delivery,occupancy/src/interrupt}.ts`、`apps/engine/src/execution/intervene.ts`、`packages/driver-claude/src/control.ts`。复用信箱、Task-9 的真实轮句柄及 Task-13 来源引用。 **新增依据**　普通来信回执不能证明轮内消费或所选轮已停止。
- **动作**　多条来信保留各自编号，原生工具运行时合并送达下一步，标出老板要求优先。按证据分别显示本轮已消费、下轮送达或待核对。显式打断绑定代次、会话、轮尝试号。未登记发送时撤销待发并释放该笔预留，可能已发时待原轮 `cancelReady` 后向原句柄发送一次。分记应答、原轮终态及未确认，保留纠偏原话、原行动和设定版本。
- **本地证明与完成标志**　固定输入覆盖先结束后到取消应答，以及已发未确认的新信。迟到回报不会取消下一轮，消费水位只跨过有证据的消息。可按原命令号查询插话与打断。

### Task-19 — 后台把已提交的行动与纠偏配对保存

Slice-4 · Requirement-5、6、12，Atom-12、42、43、58、61、97 · **Reasoning: Medium (6)**

- **目标与写面**　`packages/domains/memory/src/{originals,relations}.ts`、`packages/search-views/src/original-links.ts`、`apps/engine/src/memory/consume-final.ts`。回读首笔起的领域事实并持续消费提交序号。 **新增依据**　源域保存各自的事实，跨归档会话的最终原文和显式关系归记忆。
- **动作**　依持有实例和来源对象编号追加正式原文，保存持有者、作者、岗位、轮次、设定和来源。纠偏及审批驳回另有记录号，显式引用原行动。后台失败保留采集缺口，源域照常提交。按已知记录号经 `memory.graph` 追回复、交货及纠偏两端的授权原文。上级入口按预设标签与当时关系读取，是否通知别人由上级决定。回收 Worker 保留原文。新会话只获得查询工具。原派单及岗位信箱的交货行给出原记录号，可从空的新会话主动找到查询起点。
- **本地证明与完成标志**　回放两个同文异源事件再重放其中之一，得到两条逐字原文。纠偏链接只到指定原动作。重启采集能从水位接续，没有复制正文或改写原行动。

### Task-20 — 老板在聊天里直接接管，上级能打开原话

Slice-4 · Requirement-5、6、12 · **Reasoning: Medium (5)**

- **目标与写面**　`apps/desktop/src/renderer/chat/{Intervene,TurnStatus,Originals}.tsx`。复用 Task-17 的 Worker 聊天、Task-13 的送达与原文结构。 **新增依据**　基础聊天只显示消息，接管需要有目标轮的操作和来源导航。
- **动作**　插话留在当前输入框流程，打断按钮带明确目标轮。分别呈现未送达、厂商接受、当前轮确认、待核对与实际终态。聊天行动行和上级专门入口打开原文、设定及纠偏引用。普通新会话保持空历史输入。
- **本地证明与完成标志**　用有原轮终态和仅有取消应答的两份投影操作组件。按钮指向正确轮，界面能分辨两种回报。历史链接按记录号导航。

### Task-21 — 原动作、老板事项和批准消费在同一事务核对

Slice-5 · Requirement-4、8、12，安全审计及原岗答复 · **Reasoning: Medium (8)** · **Criticality: Critical**

- **目标与写面**　`packages/domains/{approvals/src/decision,owner-inbox/src/approval-item}.ts`、`packages/command-runtime/src/managed-action.ts`。复用 Task-2 回执、Task-10 本人证据、已有老板事项接口及 Task-13 的目标。 **新增依据**　本人证据只证明当事人，原动作及决定的一次消费归审批领域。
- **动作**　命中老板不可逆清单时持久化原动作和唯一事项。批准绑定实例/设备、岗位代次、会话/活连接、轮次、厂商调用、参数摘要、目标版本、规则版本、策略和有效期。执行前同事务复核活请求、权限、规则与目标，消费一次，并在外发前登记可能已发/已放行未确认。原轮取消或真实连接失效使旧卡失效，单换引擎而回调仍活可续。驳回结果及原因送回来源岗并发出纠偏事件，由 Agent 继续判断。安全审计关联本人决定、原动作与结果。
- **本地证明与完成标志**　用同一份有效批准竞争消费，只有一笔生效。更换 head、规则、原轮或过期均无消费，同号重查保留原结果。两处事项读同一 ID。普通主体不能改规则。

### Task-22 — 受管 git/gh 按原决定执行远端合并

Slice-5 · Requirement-8、9，Atom-5、66、104、107、124 · **Reasoning: Medium (8)** · **Criticality: Critical**

- **目标与写面**　`packages/system-integrations/src/git/{managed-tools,merge}.ts`。复用 Task-15 固定的真实程序和 Task-21 的原动作账。 **新增依据**　远端负责核对合并条件并返回实际提交。
- **动作**　会话的受管 git/gh 按真实仓库、操作及规范参数匹配规则，与显式申请和 Task-34 的厂商拦截共享原动作号及消费结果。将仓库、PR、目标分支、确切 head、合并策略、有效期及适用的 base 条件写入决定。普通 merge API 传批准的 head SHA。须原子校验双方提交并遵守分支保护而该接口做不到时，执行端拒绝且保留原因。失联按原动作核对远端 PR 与**实际结果提交**，未证实则保持未知。

- **本地证明与完成标志**　把一次批准投到固定的 merge 请求，核对远端前置参数、双端不支持的拒绝以及与 head 可不同的实际结果 SHA。源代码、包装入口与回执已接通，是否可认可由 Slice-5 的独立标记和远端证据决定。

### Task-23 — 老板从原聊天或统一收件箱处理同一张审批卡

Slice-5 · Requirement-4、8、12，Atom-64、69、104、107 · **Reasoning: Medium (5)**

- **目标与写面**　`apps/desktop/src/renderer/approval/{RuleList,DecisionCard}.tsx`。复用 Task-11 的本人确认 IPC、预算事项入口及 Task-13 的审批结构。 **新增依据**　预算事项视图缺少合并目标、有效条件和驳回原因。
- **动作**　让老板管理清单，原聊天和 Task-11 的 OwnerItems 共用 DecisionCard，以同一事项号读取；卡片挂载归桌面接线提交。显示原岗、目标、head/base 条件、策略、有效期及受管路径的实测覆盖。批准或带原因驳回均逐次验证。过期、目标改变、待核对以服务端状态呈现。可从决定打开原岗消息与原行动。
- **本地证明与完成标志**　对同号卡片的两个视图执行一次交互，二者产生相同目标摘要，渲染层未取得签名权，过期投影可读原因。

### Task-24 — launchd 能接回原树，控制链能在输出积压时应答

Slice-6 · Decision-1、4，服务管理器与背压实验 · **Reasoning: Medium (7)**

- **目标与写面**　`apps/supervisor/src/{launchd,reconnect,control}.ts`、`apps/supervisor/resources/macos/LaunchAgent.plist`、`apps/tree-proxy/tests/control-pressure.rs`。复用 Task-12 的库存及其已接入的 Task-8 独立端点与 Task-35 进程身份。 **新增依据**　进程库存没有系统服务注册与重启后在运行设备上的身份核对。
- **动作**　用户级 LaunchAgent 指向 Task-1 的固定 bin/rawdesk-launcher，按实例注册，设置 KeepAlive、ProcessType、AbandonProcessGroup 及描述符限额。树代理 setsid、独立描述符。复用 Task-35 的原生读取，守护重启后在运行设备以启动号、系统句柄、PID/启动时刻和挑战核对原树及旧轮，带发送及接收设备号、实例号回报世界引擎。控制容量独立于输出读取。公开控制应答号、发起和提交耗时、进程内存、代理未确认字节，以及厂商单管道仍待确认的实际位置。
- **本地证明与完成标志**　校验 plist，并以相同 PID、不同启动时刻的库存样本核对不会认领错树。控制和输出端点可分别寻址。真实 launchd 与停读点留给 Slice-6。

### Task-25 — 安全点回收 SDK 宿主可以续答原厂商请求

Slice-6 · Decision-1、3，退出 3 · **Reasoning: Medium (7)**

- **目标与写面**　`apps/driver-host/src/reattach.ts`、`packages/driver-claude/src/reattach.ts`、`apps/supervisor/src/recycle-host.ts`。复用 Task-9 持久化的会话、读取位置与 Task-12 的活树身份、Task-34 已接入的原厂商权限回调。 **新增依据**　普通会话启动无法接回存活连接上原号挂起的厂商请求。
- **动作**　计划回收时逐会话核对待答回调。旧宿主只保留有待答 `PreToolUse` 的会话并继续应答，其他会话照常移交。每个会话只在移交当刻没有待答 `PreToolUse` 时交给新宿主。移交前新到的回调仍由旧宿主应答，全部会话移交后旧宿主才退出。若持续有待答回调，旧宿主继续运行，内存超限时只告警。全程保持控制流及正在运行的 Agent。按厂商与版本拉起接班宿主，用 `spawnClaudeCodeProcess` 接回原代理持有的同一 CLI，重做 initialize，与持久请求号核对 `pending_permission_requests` 和重新触发的 `canUseTool`。只有经验证的匹配请求可递交原决定。先落恢复状态再确认水位，其他无法恢复的回调保留真实缺口。
- **本地证明与完成标志**　以固定的待答、错号和已结束请求读取检查点，只有原活请求可续，原输入不进入待发列表。可按同一原请求号查询接班前后的证据。用同一宿主的两个真实会话分别挂起 `PreToolUse` 与 `canUseTool` 后计划回收。前者仍待答时，核对原宿主继续持有该会话，新宿主已接回后者并能按原号续答。分别覆盖原审批得到答复和到期答 `deny` 两种收尾。原审批答完后，在移交前立即再触发一个清单内调用，核对旧宿主仍持有会话并应答，新调用未获批准时没有标记。核对会话移交当刻无待答回调，全部移交后旧宿主才退出。以原 CLI 身份、活控制流及原轮后续输出证明 Agent 持续运行。
  - 强杀后经代理接回另用 60 秒测试 matcher。在未获批准的 `PreToolUse` 待答时强杀宿主，保留树代理、原 CLI 和管道，拉起新宿主经代理接回同一 CLI 并重新 initialize。记录原回调的截止时刻和强杀至接回完成的实际耗时。只有在超时前完成接回、接回时原调用仍待答、随后原调用在新宿主下收束且独立标记文件未出现，才通过。超时前未接回判「未完成」。若代理接回时实测放行，按 [Stage-2 的升级条件](../../architecture/stages/Stage-2.md#升级与停止条件)标记 `ARCHITECTURE DECISION REQUIRED`，重开 Decision-3。

### Task-26 — 冻结更新票据、当前库兼容窗口和构建清单

Slice-7 · Decision-1、2，退出 2～4，直接回归 · **Reasoning: Medium (6)**

- **目标与写面**　`packages/contracts/schema/update.json`、`packages/command-runtime/src/update-ports.ts`、`packages/sqlite-store/migrations/004-update.sql`、`fixtures/upgrades/`、`packages/contracts/generated/update/`、`scripts/test-compat.mjs`（由 Task-1 的根命令调用）。引擎继续使用现有 `UpdaterPort`，持钥程序的 XPC 协议归 Task-36。**新增依据**　普通动作回执未定义两个构建对同一当前库的读写、选择和激活位置。
- **动作**　沿用 Task-1 的布局，current 选择含 RawDesk.app 和 bin/RawDeskUpdater 的版本目录，固定持钥程序位于其外。更新票据带已消费批准与实际合并回执。基线清单带本更新号、库 S、库及引用摘要。构建清单带来源仓库、结果提交、源码树和产物摘要，自更新另带更新号和首次基线摘要。两份清单均在规范 UTF-8 JSON 消息字节上用 ECDSA P-256/SHA-256 签名，X9.62 DER 签名用标准 Base64 编码。`manifestDigest` 是消息字节的 SHA-256 小写十六进制。`publicKeyRef` 是 `sha256:` 加实例根 `build-public-key.x963` 的 65 字节公钥点的 SHA-256 小写十六进制。固定版本选择、交锁票据、写代次、激活及观察结果。记录结构版和可读写本库的最低引擎版。窗口默认前 3 个，首更只取实际留存的旧版。兼容迁移只作窗口内可由旧版继续读写的增加。未知事件原样保存，未知待执行动作留待新版或核对。
- **本地证明与完成标志**　用现有清单夹具和实例公钥独立核验摘要及签名。用最小格式样本编译新旧读者、回读未知字段与待执行项。兼容入口能接收实际保留的构建和当前库副本。首个版本无历史项，首更必须纳入首版。

### Task-27 — 在持续写入时固定可独立校验的升级基线

Slice-7 · Decision-2，退出 4，升级前备份 · **Reasoning: Medium (8)**

- **目标与写面**　`packages/sqlite-store/src/backup/{snapshot,verify}.ts`、`packages/artifact-store/src/pin-references.ts`。复用 Task-26 的更新号、Task-2 的提交序号、Task-12 的封段引用和 Task-15 的成果文件。 **新增依据**　在线库和分段摘要不能单独证明一个固定快照的完整性。
- **动作**　用 Slice-1 在并发写入中实测成立的唯一复制方式。Stage-1 基线只交四样：一致的世界库副本、从副本读出的提交点 S、该副本引用的全部文件及其摘要（保留相应原文件）、签名清单。作业先登记保留，读取快照引用的资产、分段和配置，核对文件与副本中的水位，再把待签清单和更新号交 Task-26 的更新器端口。独立原生 RawDeskUpdater 核对已消费的老板批准、更新号及副本/引用摘要，请本实例持钥程序签这份清单。普通 engine 只持验签公钥。验签通过才原子发布并绑定首次完整清单摘要，重试取同一基线。分块去重、按业务加密、跨次增量及保留周期归 Stage-4。
- **本地证明与完成标志**　固定副本少一个引用或库内 S 不符时校验器不给发布回执，同一更新号只认首次合格基线。复制接口的并发证据引用 Slice-1，签后独验由 Slice-7 取得。

### Task-28 — 独立更新器从远端实际合并提交构建并取得签名

Slice-7 · Requirement-9，Atom-66、124，退出 2、4，签名审计 · **Reasoning: Medium (8)** · **Criticality: Critical**

- **目标与写面**　`packages/system-integrations/native/macos/updater/{Package.swift,Sources/RawDeskUpdater/main.swift,Sources/RawDeskUpdater/BuildSigning.swift}`、`scripts/package-macos.mjs`。以 `swift build -c release --product RawDeskUpdater` 构建，装入版本目录的 `bin/RawDeskUpdater`。更新器只作 Task-26 端口的实现、Task-36 的代签客户端及公钥验签方。**新增依据**　批准后的自动换版由独立签名的更新器请求清单及代码签名。该身份限制直接 XPC 调用，同用户可写的构建输入仍会影响送签结果。
- **动作**　首装及后续打包将同一实例号和规范化绝对根编入引导与候选更新器。`main.swift` 用传入的实例号核对编入值，`prod` 根按 `getpwuid(getuid())->pw_dir` 钉死，非 `prod` 从编入的独立根解析登记、世界库、版本和暂存区，拒绝与正式根重叠。由 `<实例根>/bootstrap/bin/RawDeskUpdater` 用自身已验证的实例证书核验首装登记、构建公钥摘要和所选提交，构建首版，首版清单省略 update。首个 `current` 生效后移除引导副本。后续核对已消费批准、更新号和远端实际合并 SHA。基线核对副本 S、库及引用摘要后请求签清单。干净检出后执行 `pnpm install --frozen-lockfile`、`cargo build --release --locked --manifest-path apps/tree-proxy/Cargo.toml`、`pnpm build`、`pnpm test` 和 `pnpm test:compat`。打包脚本装入 Node 24、Rust 代理、原生组件和桌面客户端，关闭 RunAsNode、EnableNodeOptionsEnvironmentVariable、EnableNodeCliInspectArguments，开启 ASAR 完整性校验和只从 ASAR 加载。更新器核对这些 fuse、候选布局和程序权限，向构建 XPC 服务交暂存目录及按签名顺序排列的相对路径、程序标识和 entitlements。日常打包只链接 C 客户端。用已签产物计算摘要，按 Task-26 组装构建清单，请持钥程序签原字节。安装前以实例构建公钥验签，核对批准、SHA、源码树、产物摘要和每项代码签名的身份、runtime 标志及实际权限，再安装并记审计。
- **本地证明与完成标志**　用不同的 PR head、远端结果和当前分支头核对来源。以临时根为非 `prod` 实例根，实读 `<临时根>/Library/Keychains/test.keychain-db` 为 512，用该独立根的引导更新器构建首版，再让现场重建、同证书同标识但不同 CDHash 的更新器实际请求基线和下一版候选签署。两版用同一固定持钥程序，关闭钥匙串交互，以首装公钥验过两类清单，从引导更新器和每个已签候选项（含更新器、Node、桌面及嵌套组件）读回签名身份、hardened runtime 标志和实际 entitlements，逐项核对持钥规则及所需权限。核对引导及两版更新器均无 entitlements。对真实更新器和桌面验证 hardened runtime 拒绝 DYLD 环境注入，测试库未加载、测试方未取得签名。直接调钥匙串签名或导出、直接 XPC 及发出后 exec 冒充的拒绝证据复用 Task-36。本项验收覆盖正常批准链及这些直接调用，不证明更新器能抵御同用户对世界库、暂存区或工具链的篡改。核对首版生效后引导副本已移除，更新期间固定持钥程序的 CDHash 未变。篡改一个产物字节或使用错批准均拒绝安装，原选择仍在。Slice-7 再以真实合并回执验这条链。[持钥证明环境](../../architecture/ENGINEERING_STANDARDS.md#macos-固定持钥程序)

### Task-29 — 交锁期间原请求可继续，只有激活代次能开新轮

Slice-8 · Decision-1、2，退出 3、4，更新领域事件 · **Reasoning: Medium (8)** · **Criticality: Critical**

- **目标与写面**　`apps/engine/src/runtime/{prepare,handoff,activate}.ts`、`packages/sqlite-store/src/writer-epoch.ts`、`packages/command-runtime/src/activation.ts`。复用 Task-26 的票据、Task-27 的已验基线接口、Task-12 的运行状态、Task-16 的原号 MCP 回执及 Task-21 的审批消费。 **新增依据**　备份证明数据可恢复，交锁后谁能开轮由当前库决定。
- **动作**　预检临时空间、数据库/WAL、资产、代理缓冲。候选在隔离副本验迁移、依赖、读写与协议。两个引擎同时运行时各绑自己的短套接字；候选预检只读写隔离副本。旧引擎持权直到停领、记 S 与代理水位并交锁。候选持票接锁，提升写代次，在真库只做已验兼容迁移。守护据接锁回执登记当前写者端点，客户端与活宿主按原实例重握手。将 writer-epoch 注入 Task-2 写线程事务内的必经校验口，以同一代次约束新轮准入与动作消费。交锁至激活之间允许既有工具结果、活审批回原请求、MCP 回原派单回执与新信持久应答。保持宿主、厂商回调及代理端点，新写者从连续水位接回。守护登记选择后，唯一写线程按更新号核对、提交激活，才开放新副作用。接回活轮用原凭证、原消费、原 prompt。
- **本地证明与完成标志**　固定旧代、交锁未激活和已激活三种状态，验证迟到写者无效，未激活只可办理上述在途事项，匹配选择后才发新轮凭证。按更新号可读回执行权。

### Task-30 — 守护登记版本选择，退版从现行库继续

Slice-8 · Requirement-1、16，Decision-1、2，退出 3、4 · **Reasoning: Medium (7)**

- **目标与写面**　`apps/supervisor/src/runtime/{select,rollback,launcher}.ts`、`apps/cli/src/runtime.ts`、`apps/supervisor/test/handoff-cuts.ts`。复用 Task-28 的验签候选、Task-26 的票据。只按 Task-26 的激活协议调用；真实写者由 Slice-8 独立接线提交接入。 **新增依据**　库内激活记录不负责启动哪个可执行文件，版本选择属于守护。
- **动作**　持久登记更新号、构建、写代次后才请求激活。回包丢失查原号，两处记录不符先核对，旧健康版凭当前库和活代理接管。交锁超时或激活后的健康观察期内异常，守护选回上一健康构建，记录原因并送老板事项、原发起岗。守护以 Task-24 的固定启动器及服务登记启停目标版本；选择与真库激活核对一致后，向桌面报已激活的版本目录，退回同理。版本目录只切指针，活代理和 CLI 进程继续使用原文件，仍被引用的驱动/解码器保留。桌面/CLI 的 `runtime.rollback` 可直达守护。关桌面仍可只读查在途与更新。以可控中断点供 Stage 验各持久边界。
- **本地证明与完成标志**　用已选择未激活、已激活回包丢失两份记录查询相同更新号，返回实际代次，不能重复开轮。退版目标指向同一世界库。观察和退回入口不依赖候选 UI。

### Task-31 — 桌面能看见切换结果，并从原聊天接着工作

Slice-8 · Requirement-1、4、16，退出 2～4 · **Reasoning: Low (4)**

- **目标与写面**　`apps/desktop/src/renderer/runtime/{UpdateStatus,Rollback}.tsx`、`apps/desktop/src/main/runtime-route.ts`。复用 Task-4 的订阅水位和 Task-26 的状态结构。 **新增依据**　旧聊天能回读消息，仍需从可信桌面看到实际构建和退回结果。
- **动作**　展示实际运行构建、已选候选、激活、失败原因和回退入口。收到守护已选且世界库已激活的同一构建后，旧桌面保存实例、聊天和订阅游标，退出并释放该实例的桌面锁。守护从对应只读版本目录启动 RawDesk.app 的实际新主程序；新桌面以同一实例重新握手并恢复聊天、事项和在途结果。CLI 查后台构建，桌面同时报告自身实载构建。请求退回走守护端口。
- **本地证明与完成标志**　两份版本选择相同、激活事实不同的投影显示各自实际状态。重开聊天保持原岗和原请求引用，组件可随候选构建打包。

### Task-32 — 开发实例在自己的资源上启动、工作和换版

Slice-9 · Requirement-9、16，Atom-124，退出 5 · **Reasoning: Medium (6)**

- **目标与写面**　`apps/supervisor/src/dev-instance.ts`、`apps/supervisor/test/two-instances.ts`。复用 Task-5 的实例握手、Task-15 的工作树登记、Task-30 的启动/更新入口、Task-4 的 Electron 用户目录与锁，以及 Task-36 的本机安装工具。 **新增依据**　单实例的身份检查已存在，开发启动器负责清理继承环境、选择并收回自己的资源。
- **动作**　开发启动器分配独立编号和根，清除继承的 `RAWDESK_*` 与会话令牌，使用本实例数据库/WAL、日志、短端点、动态端口、服务名、包装目录、会话配置、受管钥匙串项名、备份及更新通道。开发包默认选自己，`prod` 明示目标。所有实际参与的端点均核验实例。开发启动器只分配非 `prod` 编号及与正式根互不重叠的规范化绝对根，交给本实例的持钥程序和更新器编入。Agent 调用 Task-36 从所选干净提交首装持钥程序和引导更新器，在本实例根的 `Library/Keychains/` 下创建专用测试库，关闭睡眠和空闲上锁。随机测试密码保存在本实例根的私有文件，启动器每次启动持钥程序前用它解锁。开发持钥程序在自己的服务处理模拟本人确认、用自己的证书和构建私钥签候选，开发更新器用本实例公钥验签。测试默认关闭开机启动与自动更新，显式换候选只改开发通道，收尾只停自己的树和服务。正式持钥程序只含系统本人验证。
- **本地证明与完成标志**　固定两组同名对象、混入对方环境标记，对比启动参数、标识派生与目标选择，错号返回 `INSTANCE_MISMATCH`。从落盘的测试钥匙串读回版本 512，核对两项自动上锁设置均已关闭。锁住测试库后重启开发实例，启动器可自行解锁。核对开发首装无需老板输入密码，持钥 CDHash、两项 Mach 服务、证书及两个用途的公钥均分属实例。实握手、自行签署并换版、跨实例拒签与拒装、普通 CLI 无法签准由 Slice-9 一次取得。

### Task-33 — 会话 MCP 的原请求由树代理落盘转发

Slice-3 · Decision-4，Requirement-2、9 · **Reasoning: Medium (5)**

- **目标与写面**　`apps/tree-proxy/src/mcp.rs`。复用 Task-8 的分段/水位及 Task-13 的会话调用结构。 **新增依据**　Slice-3 的真实会话首次需要 HTTP MCP 入口。
- **动作**　代理为会话监听回环随机端口和随机路径令牌，核对来源和 Host，按 HTTP 请求切分，以代理实例号和序号原样落盘。重接引擎保留调用号，按序取回原应答。工具解释与鉴权走 Task-16 的引擎入口。
- **本地证明与完成标志**　固定请求重送后原编号和字节一致，水位前进后可回收。Slice-3 通过接线把该端点放进真实 Claude 会话配置。

### Task-34 — Claude 在 PreToolUse 回调中核对不可逆审批

Slice-5 · Requirement-8、9，Atom-104、107，Decision-3 · **Reasoning: Medium (7)** · **Criticality: Critical**

- **目标与写面**　`packages/driver-claude/src/pre-tool.ts`、`apps/driver-host/src/permission.ts`。复用 Task-9 的活回调与 Task-21 的一次决定。 **新增依据**　原动作账不持有厂商回调，必须由可信宿主把已验证的决定递交给原请求。
- **动作**　可信宿主只在本进程内注册 SDK 的 `PreToolUse`。未命中老板不可逆清单时答 `{}`，交给 CLI 处理 allow 规则和后续 `canUseTool` 询问。命中时复用 Task-21，将决定绑定原活调用，回调与包装端引用同一消费记录。最外层 `try/catch` 覆盖等待、答复构造和返回前的校验。答复模板以锁定 SDK 导出的 `HookJSONOutput` 类型约束，运行时核对决定和字段，任何异常或非法值均返回固定的合法 `deny` 答复。正式 matcher 在会话初始化时固定 `timeout: 10800`（秒），取实测覆盖的 3 小时作兜底。审批卡最迟在该回调的截止时间到期。卡到期按现有语义置 `expired`，宿主主动答 `deny`，给 Agent 的原文为「审批已过期，未执行；需要时可再次调用发起新审批」。再次调用产生新卡。只换引擎时，原宿主按 Task-9 重握手并核对原活请求后递交有效决定。
- **本地证明与完成标志**
  - 在加载本地 allow 规则的真实 SDK、CLI 和树代理上，先验证清单外回调答 `{}`，再用清单内获批的无害调用写出标记。另由老板驳回一笔清单内调用并填写原因，核对独立标记文件未出现，原 Agent 收到的拒绝文字包含老板填写的原因。对清单内未获批准的调用分别注入回调抛异常、答复不合法、回调超时、宿主强杀和断连。逐次核对原请求和独立标记文件，五项均未产生标记才通过。前两项核对宿主外层返回的固定 `deny` 已被该版本 SDK 接受。超时项让回调保持无应答，用 5 秒 matcher 验证 CLI 到点拒绝。另核正式初始化配置为 10800 秒，并用先到期的短效卡验证 `expired`、主动拒绝的原文与再次调用的新卡号。
  - 强杀项保留树代理、原 CLI 和管道，在回调待答时强杀宿主，不拉起新宿主。观察至测试 matcher 的 5 秒超时，按原请求核对工具结果与独立标记文件，确认工具未执行。断连项只断开宿主与代理的连接，也核对到原调用收束或测试超时。
  - 能力陈述与审批卡「实测覆盖」记录版本、登录模式、管道接法和各项标记结果。现有拒绝证据来自直连管道，树代理接回时待答 `PreToolUse` 的结果未测。SDK 在新宿主找不到 `callback_id` 时可能放行，属源码推断。验收后按证据更新。实际出现找不到回调即重开 Decision-3。[实验依据](../../architecture/EXTERNAL_SERVICES.md#claude-不可逆拦截的实测范围)

### Task-35 — 运行设备回报 macOS 进程身份

Slice-2 · Decision-1，真实执行与交付、退出 3 · **Reasoning: Medium (5)**

- **目标与写面**　`packages/process-platform/native/macos/process-identity.c`、`packages/process-platform/src/darwin/process-identity.ts`。消费 Task-6 的运行设备身份回报格式。 **新增依据**　Task-12 第一次启动真树就需核实 OS 身份。
- **动作**　用 Xcode Command Line Tools 的 `xcrun clang -O2 process-identity.c -lproc -o process-identity` 构建，随版本安装在 bin/process-identity。在运行机以 libproc 取进程列表、父进程、进程组和启动时刻，按代理挑战/启动号核对库存，回报两端设备及实例。
- **本地证明与完成标志**　以本机运行的子进程比对真实 PID/启动时刻，用错启动时刻的库存项不能匹配。Task-12 启动与 Task-24 重连共用此实现。

### Task-36 — 固定持钥程序按调用方身份使用本实例的三把私钥

Slice-2，供 Slice-7 复用 · Requirement-8、9，Atom-66、69、124，安全审计 · **Reasoning: Medium (8)** · **Criticality: Critical**

- **目标与写面**　`packages/system-integrations/native/macos/key-agent/` 下的 `install.sh`、`Package.swift`、`Sources/{RawDeskKeyAgent,RawDeskKeyInstall,KeyAgentIPC}/`、用户级 `Resources/RawDeskKeyAgent.plist` 模板，以及 `packages/system-integrations/test/task-36/`。KeyAgentIPC 是带公开头文件的 C 目标，node-gyp 与 SwiftPM 可分别编译链接。此 Task 只消费 6 的本人挑战。独立的安装和服务证明使用自带的最小客户端，首次安装完整产品时安装脚本再编译 Task-28 的引导更新器。
- **动作**　按[固定持钥程序](../../architecture/ENGINEERING_STANDARDS.md#macos-固定持钥程序)实现从指定干净提交首装、持钥程序更换及旧文件丢失后的恢复。首装时，ad-hoc 持钥程序按编入的后端自行发起确认（正式实例与真人证明均用系统本人验证），确认后在已解锁的钥匙串内建立本地代码签名身份和构建私钥，签发唯一安装登记，全程免输钥匙串密码。首装发现已有登记或已装固定文件就停止并报告，须显式选择续装、维护或清除重装。续装核对钥匙串原件、已装程序 CDHash 和已建各钥分区，只补缺失的磁盘公开副本。固定文件缺失或核对不符时停止续装，保留原钥的恢复走显式维护。安装工具以 hardened runtime 签名，在本进程内使用一次输入的维护密码调用 `SecKeychainItemSetAccessWithPassword` 增列、撤销 CDHash。首次桌面登记时建控制私钥。已有安装登记时拒绝再签。安装工具校验并编入实例号及规范化绝对实例根。持钥程序按 `getpwuid(getuid())->pw_dir` 核对 `prod` 的固定根和登录钥匙串，正式实例只用系统本人验证。非 `prod` 使用编入的独立根和根内测试库，拒绝与正式根重叠或使用登录钥匙串。启动自检在访问钥匙串或提供服务前执行。持钥程序开启 hardened runtime、无 entitlements，参数和环境均不能改钥匙串或服务名。LaunchAgent 注册按实例命名的本人和构建两个 Mach 服务。激活前用 `xpc_connection_set_peer_code_signing_requirement` 在监听器上按每条消息核对本实例证书和对应客户端标识，客户端反向核对登记的持钥 CDHash。两服务各报版本、独立处理。本人服务只按固定字段提示、核对摘要和期限、逐次验证本人并签全部原字节，兼容附加字段。构建服务只限清单字节长度，代码签名核对暂存范围和两个客户端标识的固定路径。每一项强制 hardened runtime，拒绝 `get-task-allow` 和 `allow-dyld-environment-variables`，引导更新器和候选更新器必须无 entitlements，其他组件按结构化权限键值核验后生成签名块。世界库、清单结构、候选布局、签名顺序及其余权限选择归更新器。
- **本地证明与完成标志**

  - **钥匙串与首装。** 编入非 `prod` 实例号和作为实例根的临时根，在 `<临时根>/Library/Keychains/test.keychain-db` 实读 512。关闭钥匙串交互，A 建钥并多次签名，异 CDHash 的 B 查到原钥但签名被拒。用标识独立于 A、B 的 `RawDeskKeyInstall` 完成维护。安装工具只接收一次临时库密码，增列 B 并读回分区，以原公钥验过 B 的签名，再由同一安装工具撤 A，验证 A 被拒而 B 仍可签。对三类落盘私钥，用 `SecAccessGetOwnerAndACL` 读原始条目，记录各条授权及代码签名要求原文，核对签名授权限定持钥程序标识，并单独读回 CDHash 分区。读取失败即验收失败。独立普通进程查到同一钥匙后签名、导出均被系统拒绝。首装重复或中断只产生一份登记，取消本人验证无登记，旧持钥文件丢失后用原公钥、证书和控制端号完成恢复。前后比对用户钥匙串搜索列表。
  - **实例与重装。** 分别以 `prod` 请求模拟后端、非固定根、非登录钥匙串，以非 `prod` 请求正式根、登录钥匙串或实例根外的库，覆盖路径别名，并证明改变 `HOME` 不会改变正式根及登录钥匙串。对不符组合，安装工具均须在改动文件或服务登记前拒绝。对未经过安装工具、编入上述不符组合的持钥程序，验证其启动自检退出，未访问钥匙串、未提供服务。已有登记或已有固定文件时，即使两者匹配，首装也须停止并显示原仓库、首提交、CDHash 和当前状态。显式续装时，已装 CDHash 与原件一致、每把已建钥的落盘分区只含该哈希，才可补回缺失的公开副本。固定程序缺失或任一分区、哈希不符时，核对无自动续装、补签或覆盖。
  - **代码签名。** 从安装工具及持钥程序签出的每一项（含引导更新器）读回 hardened runtime 标志和 entitlements。两种更新器请求任何非空 entitlements 均拒签。其他组件请求任一禁用键或提交原始权限块均拒签。对更新器及桌面做 DYLD 环境注入负测，测试库未加载，测试方未取得签名。桌面配置所需的 JIT、库验证例外后仍须通过此项。
  - **XPC。** 以本实例本地自签叶证书及角色标识作要求，测两个 XPC 服务真实消息收发。合法客户端各得本用途的签名，以原公钥验过。普通 Node、同证书错标识、同标识错证书、错实例、合法客户端跨服务均无签名。普通程序发出请求后 exec 成已签更新器或已签桌面，两种情况也均拿不到签名。替换为另一 CDHash 的服务时，两个客户端均拒绝其回复。带附加字段的挑战按完整原字节验过，删去附加字段验不过。本人请求等待时，构建请求仍能签完，长度内含未知内容的清单字节可原样验签。越出暂存区或两个客户端标识与路径错配时均拒签。版本不兼容报告实有及所需版本，在用构建继续工作。生产控制签名另须逐次本人确认。上述拒签证明只覆盖直接调用、exec 冒充及所测注入方式。构建私钥和代码签名私钥不防同用户改动更新器输入后借其代签。两版实际桌面和更新器的正向联验证据分别归 Task-10、28。

## 10. Verification

### Task Local Proofs

按第 9 节对单个包、端口、SQL 约束或组件取证。Task-1 建好入口后可用 `pnpm exec tsc -b <该包的 tsconfig.json>`。Rust 用 `cargo test --manifest-path apps/tree-proxy/Cargo.toml <用例名>`。同号同参/异参和版本冲突归 Task-2，预算预留与订正归 Task-7，迟到代次及连续水位缺口归 Task-7、8，批准一次消费归 Task-21。接口变更按所属组运行 `pnpm gen:contracts --group <组名>` 检查生成差异。全仓测试和兼容读写用于真实候选构建。

### Slice Capability Tests

按第 7 节的入口和判据执行。同片汇合后用一份证据。Slice-1 的页大小实测在首次建在用库之前。Slice-1 同场确定备份接口，Slice-2 汇合后用真实独立标记核对 Task-34 所用的 `PreToolUse` 回调。Slice-6 的三组进程实验取原号、OS 身份与真实停读点。Slice-7 独验所选路径生成的基线及构建签名。Slice-9 由 Agent 自行首装开发实例，以真实握手、实例签名和换候选证明写入归属及普通 CLI 的权限。厂商证据记 macOS 与架构、实际 SDK/CLI 版本、认证模式、宿主构建、会话配置摘要及原请求号。运行数据放实例受保护的本机位置。仓库中只保留可重复执行的程序和脱敏最小夹具。

### Stage Module Test

| 顺序与现场 | 操作和新增证据 |
|---|---|
| 建立在用基线 | Task-1～36 及接线提交已合入后，本人首装固定持钥程序，经引导更新器常规构建取得首份签名版本，记录持钥程序 CDHash、源码提交/树、产物摘要、签名和实载构建号。老板使用它作为 `prod`。Agent 在另一实例根从同源提交自行首装开发持钥程序及引导更新器，记录独立 Mach 服务名、CDHash、证书及构建公钥，用开发公钥验过开发首版。保存角色、未读、有效审批、账目、工作树、原会话及提交水位供跨版本比较。Slice-9 使用这对实例。确认真实官方登录配置引用、同源仓权限及实际系统本人确认可用。 |
| 从桌面交办到交货 · 退出 1、6 | 在 `prod` 的 CEO 聊天交办有可辨行为变化的真实 RawDesk issue。岗位用 gh 读原 issue 并判断，按预设派两个临时 Worker，各在同仓不同树测试、提交、以 PR 交货。让上级暂停直到收下一份货，再恢复。老板从列表进任一聊天补充要求，从原行动读纠偏与当时设定。收回 Worker 后由新会话主动读取归档原文。保留真实派单、交货、PR 和可重做的行为输入。阈值、打断与凭据覆盖直接引对应 Slice 记录。 |
| 切换前保留三笔在途工作 · 退出 3 | 在老板批准前，使三个会话分别保有可核对输出的长工具、一个待答活审批、一笔已派出且尚待取回原回执的 MCP 派单。记录 Agent 与树代理的 PID 和启动时刻、会话/轮/请求号、原派单次数、收件及消费水位与未决缺口。记录旧构建处理 issue 验收输入时的行为。 |
| 本人批准、自动换版 · 退出 2 | 老板从原聊天或统一收件箱打开同一事项，在可信桌面核对目标并经系统本人确认。读取远端合并的实际结果 SHA，沿原批准和更新号核对源码树、本仓测试、回退兼容检查、签名和安装前查验。构建和换版期间无追加钥匙串授权，持钥程序 CDHash 与首装一致。交接期间再从聊天向原岗发一封信。 |
| 在原实例用出改进并收回旧轮结果 · 退出 1、3 | 在同一个 `prod` 上重做验收输入，看到 issue 要求的行为，核对桌面主程序路径及自身构建号属于新目录、后台实载构建号也已切换。比对原 Agent 和代理的 PID、启动时刻，查到长工具的原结果、由新版桌面答到原请求且通过原控制端公钥验签的活审批、同号 MCP 回执且只派过一次，以及交接中的新信。已确认水位未退、缺口可定位、原 prompt 未重发，下一轮报告实际新构建号。 |
| 同源可丢弃实例的拒绝与中断 · 退出 2～4 | 引用 Slice-5 在同源可丢弃实例取得的实际 PR 驳回、远端未合并和原岗纠偏记录。在同源测试 PR 和测试世界让一笔有效批准丢失合并回执，按原动作号与 PR 远端结果核对，批准仍只消费一次。针对同一对可辨签名构建，在**准备、交锁、登记构建选择、激活提交、激活回包丢失**处分别中断，恢复时按原更新号核对选择、实际写者、激活记录、代理和新增事实。覆盖空间不足、验签失败仍由原健康版控制，并能查原因。备份库内 S 与全部引用的校验结果直接取自 Slice-7。 |
| 退回并继续真实写入 · 退出 4、5 | 新版在当前库写入新信、批准消费、费用和回复后，请求旧健康版接管同一库与活代理。旧版从实际留存的岗位继续派活、写回复，核对新信仍在、一次批准、费用不倒退、工作树归属与原会话。开发端更换候选期间正式端的独立资源用 Slice-9 实握手记录，跨版仅复核当时在途的内容。 |
| 关桌面查同一运行 · 四项运行义务 | 关掉 `prod` 桌面，运行 `rawdesk --instance prod runtime status` 和 `rawdesk --instance prod runtime update-status`。由来源命令号查世界事件中的派单、交货、插话、打断、更新、扣费。比对本机日志的构建与状态、安全审计的三刹车决定/原动作/消费/签名，确认输出剔除秘密。引用功能实验已有的控制与提交耗时、进程内存、代理未确认缓冲。 |

成功链使用同一个在用实例。故障分支用可丢弃世界各自的起点。页大小、拦截失败方向、宿主回收、背压与服务重启的记录直接引用对应 Slice。

**Verification Authority**　Agent 负责可机械复核的构建、CLI、SQL 水位、Git 内容、标记文件与进程身份。Human 负责官方登录、真实系统本人确认和实际使用改进后行为的判断。External 的执行事实取自 GitHub 的 PR/实际结果提交、官方 SDK/CLI 的原请求与结果、macOS 的身份和签名验证回执。模型叙述不能代作这些证据。

## 11. Exception Routing

| Owner | 触发与交回内容 |
|---|---|
| Blueprint | 目标路径/调用方失实、共享文件有并写、Task 仍需猜关键语义或局部证明不足。列当前 Task、缺口、实际文件/回执和被挡的后继，在本合同内修正拆分或排序。 |
| Architecture | 核实 SDK/CLI、认证、宿主及原号后，两种拦截均放行，或不能保全活回调/控制/在途动作、备份及既定备选不能验证 S、旧版无法读写现行库，或须改领域写权、模块依赖、Stage 范围/验收。保留原健康构建，列失败组合、证据、受阻退出条件和需要重开的决定。场地、真实登录、签名或授权仓库不足以完成整链时，同样交回具体未证缺口。 |
| Product | 只有更改三刹车的老板所有权、数据归属、用户可见产品结果或首版承诺才能继续时，给出 Requirement、Atom、受影响行为、证据和所需裁决。 |

触发时写 `BLOCKED`，附 Owner、Gap、Evidence、Blocks、Required Resolution。已有架构备选按原退出条件复验。假想风险按 planning-guardrails 的证据门槛处理，本合同没有额外准入的假想风险或历史缺陷修复项。

## 12. Completion

**Dry Run**　从第 3 节的文档仓开始，Task-1 给出第一条可构建入口。2、3、4 分别提供写事务、岗位信箱和桌面，5 将首封真实来信持久化。6 固定本人挑战后，36 即可交付两个 XPC 服务。13、26 分别冻结动作引用和更新清单格式。7～12 和 35 让同一信箱唤醒真实 Claude。14～23、33、34 复用 13 的派单、原行动、审批和工作树引用，分别使双 Worker 交货、聊天接管、原文追查和本人合并成立。24、25 在原树验证控制与续答。26～28 为远端实际结果备份、检查兼容性，通过已安装的持钥程序取得签名。29～31 将该结果切入原实例，旧版仍能写当前库。32 以两个独立实例确认开发操作归属。常规构建先提供在用起点，随后由它自行组织的下一版才用于证明自迭代。

**Completion Gate**　已核对唯一冻结契约、真实入口、10 项纳入需求及其 binding Atom、六项退出条件、四项运行义务和六类直接回归对象。每项义务在第 6～10 节有施工者、真实调用面和证据位置。36 项 Task 都有前置、独占写面、局部证明与完成标志，Reasoning 仅 Low 或 Medium。公共修改、独立代码审查与汇合分别有归属。契约已给出的备选在实测失败时采用，范围外能力留在路线图。未决实验的结果由施工现场产生，均有明确判据和归口。

**停止条件**　当且仅当第 10 节从真实 issue 走到原实例实际使用的改进，六项退出条件、架构不变量、直接回归和四项运行义务都有可查证据，才结束施工。届时给架构阶段契约留实际构建、环境、结果摘要及仍有效的复议项。本次结论是施工蓝图已通过 Completion Gate。

READY
