# Product Atoms

> 两个会话（Claude Code、Antigravity）同时在写本文件。写之前先重读；新编号取文件里当前最大编号加一；只追加或做小范围替换，不整段重写别人的条目。

## Product-wide Rules

### Atom-1

Statement: RawDesk 的引擎不使用 Orca 的代码；Orca 里值得学的做法只学思路，全部重写。
Kind: Rule
Belongs To: Product Rule
Status: Confirmed
Rationale: 老板要原创底座，不被成熟项目带着走。

### Atom-2

Statement: 第一阶段引擎对接三家 Agent：Anthropic（Claude Code）、OpenAI（Codex）、Google（本机为 Antigravity 命令行 `agy`）；三家全部走本机订阅账号，通过各家官方 SDK / ACP 等程序接口连接。
Kind: Rule
Belongs To: Capability — 物种
Status: Confirmed
Rationale: 面向非程序员开源用户，优先零 API Key 门槛；厂商条款风险在架构与发布策略中应对，不改变本机订阅账号优先的产品立场。

### Atom-3

Statement: 预算刹车：预算分业务预算和全局预算两级，不设岗位预算；临时 Worker 也受它所在业务和全局预算的控制，任意一级用满就不让跑。也支持按不同账号分别设置预算刹车，只要从 RawDesk 平台派送任务，均由系统层级统一拦截（不依赖 Agent 自觉）；用到 80% 提醒老板一次，用到 100% 停止该业务、全局或该账号范围内的新派单和定时唤醒，正在运行的任务不杀；由老板通过决策卡选择提额、换轻模型/换账号或保持暂停。
Kind: Rule
Belongs To: Product Rule 3
Status: Confirmed

### Atom-4

Statement: 老板的私人偏好不进入工作 Agent 的提示词；业务凭据只在所属业务内可用。
Kind: Rule
Belongs To: Product Rule 3
Status: Confirmed

### Atom-5

Statement: 不可逆操作物理刹车：由用户自己定义和增删哪些操作属于不可逆（例如合并主分支、删除数据、花钱、对外发布），命中后平台一律停下来等人批准。平台只提供拦截与审批刹车本身，不替用户预置复杂审批分级或「同类自动放行」规则。
Kind: Rule
Belongs To: Product Rule 3
Status: Confirmed
Rationale: 贯彻「不替用户/Agent 定官僚规则」原则，审批规则完全由用户自己配置。

### Atom-6

Statement: 平台判断一件事归不归自己做，用三把尺子：Agent 自己写脚本能否可靠做到；换一个无关行业是否仍然需要；是给 Agent 加杠杆还是加枷锁。
Kind: Rule
Belongs To: Product Rule 1
Status: Confirmed

### Atom-7

Statement: 对外宣传的能力陈述必须真实，对外说产品能做到的事必须是做出来并验过的。（注：`宣传理念-v10.md` 里「下周发布」与「基于 Orca 构建」属于旧项目历史语境，与新自研引擎项目无关。）
Kind: Rule
Belongs To: Product Rule 1
Status: Confirmed

### Atom-8

Statement: RawDesk 完全免费，以后也不收费；支持 macOS、Windows、Linux。引擎、CLI（含带本人确认的老板命令）、MCP 工具、接口定义、驱动、守护、进程代理，以及刹车所需的安全部件（签名、本人确认、换版验签）以 MIT 协议开源；桌面端基础版也以 MIT 开源，Pro 界面和品牌闭源（2026-12-03 老板改定；2026-12-08 老板定「基础版开源，Pro 闭源」）。
Kind: Rule
Belongs To: Product Core
Status: Confirmed

## Capability — 组织

### Atom-9

Statement: 默认岗位体系为 RAW → Leader → PM → Worker；注意力逐级提炼，老板只看最值得看的那一页。这是 RawDesk 自带的一份预设，不是引擎写死的结构（见 Atom-37）。
Kind: Relationship
Belongs To: Requirement-3
Status: Confirmed

### Atom-10

Statement: 「数百个 AI 员工」并不是指预先建几百个固定岗位，而是随着模型调度能力增强，由 Agent 动态拉起大量并行的 Worker（把原本关在黑盒里的 Sub-Agent 变成透明的玻璃工位 Worker）。
Kind: Acceptance
Belongs To: Capability — 组织
Status: Confirmed
Rationale: 固定岗位不必很多，但引擎必须能支撑高并发动态拉起与透明展示大量并行 Worker。

## Capability — 掌控

### Atom-11

Statement: 每个 Agent 的工作对老板透明可见；老板可以随时伸手接管任何一个 Agent，不伸手时世界自己运转。
Kind: Behavior
Belongs To: Capability — 掌控
Status: Confirmed

## Capability — 记忆

### Atom-12

Statement: 记忆属于用户：模型被替换后记忆仍在；全量保留、随时召回、不失忆。
Kind: Rule
Belongs To: Capability — 记忆
Status: Confirmed

## Capability — 本能

### Atom-13

Statement: 每个岗位有自己的 Skill、岗位记忆和固化的 SOP，经验沉淀下来，下次做得更好。
Kind: Behavior
Belongs To: Capability — 本能
Status: Confirmed

## Capability — 永动

### Atom-14

Statement: RAW 岗位用整个世界的运行数据反哺决策，形成「组织 → 记忆 → 本能 → 再组织」的循环。
Kind: Behavior
Belongs To: Capability — 永动
Status: Confirmed
Horizon: Future

## Product Core — 目标人群

### Atom-15

Statement: AI 写代码、Vibe Coding、GitHub 这套工作方式是必须支持的基础能力，不能丢。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Rationale: 这是现代人使用 AI 的基础功能，目标人群会用 AI 写代码。

### Atom-16

Statement: 不为专业程序员特化：面向程序员的终端管理这类功能可以舍弃。不特化不等于不支持编程。
Kind: Rule
Belongs To: Product Rule 11
Status: Confirmed

## Ideal Product State — 多机统一调度

### Atom-17

Statement: 老板只通过 RAW 一个入口，给自己所有机器上的所有 Agent 下指令。
Kind: Behavior
Belongs To: Capability — 多机统一调度
Status: Confirmed
Horizon: Future

### Atom-18

Statement: 调度范围包括多台电脑上的 Agent，以及服务器上 24 小时运行的 Personal Agent。
Kind: Relationship
Belongs To: Capability — 多机统一调度
Status: Confirmed
Horizon: Future
Depends On: Atom-17

Representative Example:
老板有 5 台电脑，上面共有 500 个 Agent，另有一台服务器 24 小时运行 Personal Agent；老板只对 RAW 说话，RAW 调度全部这些 Agent。

### Atom-19

Statement: 能力量级参照：一套系统能承接一个 100 万的企业定制化项目；一天能产出 50 条视频。
Kind: Acceptance
Belongs To: Ideal Product State
Status: Confirmed
Horizon: Future

## Capability — 浏览器

### Atom-20

Statement: Agent 能独立用浏览器分析跨境电商数据、独立站的 SEO 和流量。
Kind: Behavior
Belongs To: Capability — 浏览器
Status: Confirmed

### Atom-50

Statement: 浏览器采用 RawDesk 内置的 AI-Native Agent 浏览器，必须支持拟人操作等面向真实网站运营的能力（而非仅外挂普通浏览器），同时遵守业务凭据与环境隔离。
Kind: Rule
Belongs To: Requirement-7
Status: Confirmed
Horizon: Current
Related: Atom-20, Atom-4, Atom-45
Rationale: 真实网站运营、跨境电商、社媒与 SEO 需要抗风控、可由 Agent 深度操控且必要时可由老板直接介入登录的原生浏览器能力。

## Capability — 云端

### Atom-21

Statement: 云端能力之一：在用户租的服务器上让世界 24 小时运转。
Kind: Behavior
Belongs To: Capability — 云端
Status: Confirmed
Horizon: Future

### Atom-22

Statement: 云端能力之二：分布在多个地区的项目，它们的 Agent 通过云端串联在一起协作。
Kind: Behavior
Belongs To: Capability — 云端
Status: Confirmed
Horizon: Future
Related: Atom-17

## Product Core — 使用者与身份

### Atom-23

Statement: RawDesk 没有账号体系；它就是一个运行在老板机器上的程序，归老板本地所有。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Rationale: 作为开源项目，做账号没有意义；多人协作现在不考虑。

## Capability — 多机统一调度（续）

### Atom-24

Statement: 某台机器关机或断网时，它上面的工作暂停，它本机上的记忆、记录和成果在离线期间也不可查；等这台机器回来后再恢复可见并继续，不自动转到别的机器。
Kind: State
Belongs To: Capability — 多机统一调度
Status: Confirmed
Depends On: Atom-17
Rationale: 每台机器只对自己的本机数据负责，不做跨机离线全量同步复制。

## Capability — 云端（续）

### Atom-25

Statement: 多地区 Agent 串联时，中转服务器由用户自己提供；RawDesk 不提供、不运营任何云服务。
Kind: Rule
Belongs To: Capability — 云端
Status: Confirmed
Constrains: Atom-22
Related: Atom-5

## Capability — 掌控（续）

### Atom-26

Statement: 「玻璃工位」通过结构化的聊天与工作记录展示每个 Agent 在做什么；接管通过聊天界面完成，不依赖底层终端画面，不做终端接管。
Kind: Rule
Belongs To: Capability — 掌控
Status: Confirmed
Depends On: Atom-16
Rationale: 目标人群不是专业程序员，接管入口统一为进入任意 Agent 的聊天界面，而非切进终端。

## Product Core — 贡献

### Atom-27

Statement: 不向社区索取贡献；对接新 Agent、Skill 与岗位模板、插件、引擎代码，哪一类贡献都接受。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Rationale: 架构含义：这四类扩展点都要对外开放、能被外人放心地往上写。

## Core Product Loop — 老板与 Agent 的分工

### Atom-28

Statement: 对接客户、建立信任、向客户交付，由老板本人做。
Kind: Relationship
Belongs To: Core Product Loop
Status: Confirmed

### Atom-29

Statement: Agent 开工前，实时向老板说明还缺哪些材料，每一样都说清楚；材料不够不开工。
Kind: Behavior
Belongs To: Core Product Loop
Status: Confirmed
Rationale: 这是希望 Agent 采用的工作方式，通过 Skill 和系统提示词交给 Agent；平台只提供「向老板要材料」这个工具，不在引擎里设开工关卡（见 Atom-31）。

### Atom-30

Statement: 材料足够后，Agent 自己开工，按需求做到达标为止，中途不需要老板参与。
Kind: Behavior
Belongs To: Core Product Loop
Status: Confirmed
Depends On: Atom-29, Atom-32

## Product-wide Rules（续）

### Atom-31

Statement: 只给 Agent 手脚，不给 Agent 定规则——「不替 Agent 擦屁股，也不给 Agent 加限制」。平台不规定工作流程，不定义做完和达标的标准，不做程序级的死循环/空转检测与提醒，也不写死岗位自动换新或强制关停 Worker 的规则；何时停止、何时关闭干完活的 Worker，都交由模型能力、Skill 和提示词决定。硬性限制只有三个物理刹车，它们管的是钱、隐私和不可逆后果，属于 Agent 之上的上层约束，不干涉 Agent 运行规则。
Kind: Rule
Belongs To: Product Rule 1
Status: Confirmed
Rationale: 老板定的底线。平台是帮 Agent 协作和放大的工具，不是替模型兜底或限制它的官僚系统。

### Atom-32

Statement: 一件事是否达标，由 Agent 判断，通常是找它办这件事的那个 Agent。
Kind: Behavior
Belongs To: Core Product Loop
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原为「交办这件事的上级 Agent」。
Depends On: Atom-31

## Current Minimum Complete Outcome

### Atom-33

Statement: 第一阶段验收之一：Agent 从 0 到 1 独立做成一个网站，包括代码、SEO、运营、根据反馈迭代，直到日活达到 5000。
Kind: Acceptance
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Horizon: Current

### Atom-34

Statement: 第一阶段验收之二：Agent 独立完成一个 50 万的企业订单；订单类型不限，可能是实体行业、软件定制、系统定制、AI 嵌入工具定制等。
Kind: Acceptance
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Horizon: Current
Related: Atom-28

### Atom-35

Statement: 第一阶段验收之三：Agent 对 GitHub 上的 issue 做出准确判断，并准确地迭代 RawDesk 平台本身。
Kind: Acceptance
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Horizon: Current
Related: Atom-5, Atom-14

### Atom-36

Statement: 老板通过聊天界面和 RAW 说话。聊天界面新写，可以参考现有 RawDesk 界面的风格和实现方式，不用它的代码。
Kind: Behavior
Belongs To: Capability — 聊天入口
Status: Confirmed
Horizon: Current
Related: Atom-1

## Requirement-2 — Agent 之间的协作方式

### Atom-38

Statement: 引擎底层要足够扎实，能支持 Agent 之间多种多样的交互形式，例如圆桌会议、群聊、群体讨论、相互派活、打回返工、相互循环。这些只是例子，在引擎里用的是同一套底层，不需要一上来逐个做成功能。用哪种方式、什么时候用，由 Agent 自己决定（见 Atom-31）。
Kind: Behavior
Belongs To: Requirement-2
Status: Confirmed
Horizon: Current

## Requirement-3 — 岗位预设

### Atom-37

Statement: 岗位和职责是可以自由规定的。RawDesk 自带一套预设的岗位体系；别人可以通过插件提供不同的岗位层级预设。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-9, Atom-27
Rationale: 自带预设第一阶段就要有；用插件提供别的预设属于插件能力，Horizon 跟插件一致（Near）。

## Current Minimum Complete Outcome（续）

### Atom-39

Statement: 第一阶段的范围是跑成 Atom-33、34、35 这三件事需要的全部东西，不只是引擎；聊天界面、浏览器、记忆等都在内。
Kind: Rule
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Rationale: 替代之前「第一阶段只做引擎」的说法。

### Atom-40

Statement: 第一阶段就要支持局域网里的几台电脑互相协作：老板有几台电脑，上面是不同的 AI 账号和不同的文件，从一开始就要能一起干活。经云端串联多地区的机器放到以后。
Revision: 2026-12-01 原为「第一阶段在一台电脑上跑」，老板改为局域网多机协作第一阶段就做。
Kind: Rule
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Related: Atom-17

## Requirement-5 — 玻璃工位（续）

### Atom-41

Statement: 老板可以进入任意一个 Agent 的聊天界面，在运行中途随时打断它并直接发话纠偏。
Kind: Behavior
Belongs To: Requirement-5
Status: Confirmed
Horizon: Current
Related: Atom-11, Atom-26

## Requirement-12 — 永动（续）

### Atom-42

Statement: 永动自我进化的工作方式是 Agent 自主行动（仅受三个物理刹车约束），所有行动对老板全程透明可见，老板随时可以纠偏。
Kind: Rule
Belongs To: Requirement-12
Status: Confirmed
Horizon: Future
Related: Atom-14, Atom-31

### Atom-43

Statement: 老板对 Agent 的每一次纠偏（代表 Agent 的行为或判断与老板不一致），都作为该岗位/世界的训练数据留存下来，用于持续让 AI 更像老板。具体从全量记录中如何抽取训练样本属于算法与强化学习实现问题，不在产品层限定死规则。
Kind: Behavior
Belongs To: Requirement-12
Status: Confirmed
Horizon: Future
Depends On: Atom-42
Related: Atom-12, Atom-41
Rationale: 架构塑形：底座需全量留存 Agent 行动轨迹与老板的互动/纠偏上下文，把样本抽取留给算法层，避免未来做进化与训练时缺少原始对齐数据。

## Capability — 组织与归属（续）

### Atom-44

Statement: RawDesk 支持未来存在多个彼此完全独立的世界；当前聚焦在单个世界下的层级发力，但底层对象以「世界」为顶层归属单位，使扩展为多世界自然成立。
Kind: Relationship
Belongs To: Capability — 组织
Status: Confirmed
Horizon: Future

### Atom-45

Statement: 业务与部门不强行塞进同一个物理文件夹；业务可以有单独文件夹，每个部门也可以是单独文件夹，业务通过项目逻辑将多个文件夹聚合在一起。（原写「不同业务之间的数据与记忆严格隔离」，2026-12-01 老板否定：平台不做程序化隔离，见 Atom-54。）
Kind: Relationship
Belongs To: Capability — 组织
Status: Confirmed
Horizon: Current
Rationale: 强行塞进一个文件夹不符合 Agent 的工作习惯；引擎不能假设一个业务只对应一个物理目录。

## Requirement-12 — 永动与对齐数据（续）

### Atom-46

Statement: 老板的纠偏数据与通用经验在数据量足够后可跨业务复用；第一阶段先落在 RAW 岗位上，用于模拟老板的思考过程与说话语气，其他岗位以后再拓展（底层保持可按岗位拓展）。模拟老板放到首版发布以后做，纠偏数据从第一阶段起照常留存。（2026-12-03 老板定首发顺序：「就只有云服务器那边，我觉得可以后面做。然后本地模型后面做，其他的都还好。」）
Kind: Behavior
Belongs To: Requirement-12
Status: Confirmed
Horizon: Future
Related: Atom-43, Atom-4
Rationale: 区别于 Atom-4 隔离的私人生活隐私，工作思考过程、判断标准与说话语气是老板希望世界沉淀的对齐资产；先聚焦 RAW 跑透，底层不写死、方便后续推广到其他岗位。

## Product Core — 开放与导出

### Atom-47

Statement: 开源做到极致可导出、零锁定：数据可导出、单个岗位信息可导出、整套世界模板可一键脱敏导出（剥离私密记忆、客户资料与凭据，保留岗位结构、职责、SOP、Skill）供社区导入复用。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Horizon: Near
Related: Atom-8, Atom-12, Atom-27

## Capability — 手机端与跨机协作（续）

### Atom-48

Statement: 老板出门在外通过 RawDesk 手机端 App 连接自己的电脑掌控世界；暂不做网页端。RawDesk 不提供连接服务，只提供标准连接接口，由用户用自己的服务器接入。
Kind: Behavior
Belongs To: Requirement-15
Status: Confirmed
Horizon: Future
Related: Atom-23, Atom-25
Rationale: 架构塑形：引擎必须把所有控制与聊天/审批接口做成可远程接入的独立契约，不能锁死在桌面端本机内部调用里。

### Atom-49

Statement: 跨机器协作时，在线机器上的 Agent 可以像操作自己本机目录一样，浏览、读取、写入另一台在线机器上的文件夹。
Kind: Behavior
Belongs To: Requirement-13
Status: Confirmed
Horizon: Current（局域网内）；经云端跨地区为 Future
Depends On: Atom-17
Related: Atom-22, Atom-45
Rationale: 架构塑形：引擎对业务/部门文件夹的抽象需要带机器归属意识，为未来跨机透明读写文件夹留出边界，避免把路径写死为纯本机路径。

## Requirement-1 — 世界自己运转

### Atom-51

Statement: 没人叫的时候世界也自己干活。Agent 可以按定时任务醒来，也可以不停地自我循环、没有休息的概念，还可以被外部事件 Hook 触发（例如 GitHub 新 issue、外部 webhook、文件变动等）。这三种唤醒方式平台都提供，用哪种、醒来后怎么做完全由 Agent 和岗位设置决定。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Related: Atom-3, Atom-31, Atom-35
Rationale: 一直运转意味着唯一能让世界停下来的硬性手段是预算刹车；第一阶段即需支持 GitHub 新 issue 等事件唤醒。

## Requirement-3 — 组织结构

### Atom-52

Statement: 默认组织按真实人类社会的组织架构来：世界 → 业务 → 部门 → Worker。世界对应 RAW，业务对应 Leader，部门对应 PM，部门下面是干活的 Worker。业务、部门、Worker 这套结构属于公司模板；它们之间的上下级由公司模板规定，引擎底层只有链接关系（Atom-129）。
Kind: Relationship
Belongs To: Requirement-3
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原为「目前它们之间是上下级关系」。2026-12-09 老板更正：底层没有上下级，公司模板要规定自己的组织架构（Atom-129）。
Related: Atom-9, Atom-37

### Atom-53

Statement: 「世界」是一个真实存在的实体，是全部业务的外壳；但实际属于世界本身的东西很少，东西基本都属于各个业务。将来可以有多个世界。
Kind: Concept
Belongs To: Requirement-3
Status: Confirmed
Horizon: Current（多个世界为 Future）
Related: Atom-44

### Atom-54

Statement: 分层的目的是让每个 AI 的上下文保持干净：每个岗位只管自己那部分，跟人在公司里一样。平台不做程序化的隔离；希望 Agent 不去读某些内容，用提示词和 Skill 告诉它，不在程序里挡住它。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Rationale: 平台不给 Agent 擦屁股，也不给它做限制；现在 Agent 本来就能跨工作区执行。有人认为层级架构会造成信息损耗；老板的看法是把每个岗位干的活定下来更重要。这套层级只是 RawDesk 自带的预设，规则都是预设自己定的，别人可以用插件整套替换（Atom-37）。

### Atom-55

Statement: 每个岗位干的活是固定的，岗位上的 Agent 像 Personal Agent 一样越来越懂它负责的业务。
Kind: Behavior
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-13

## Requirement-5 — 接管

### Atom-56

Statement: 接管就是老板直接和某个 Agent 对话。
Kind: Behavior
Belongs To: Requirement-5
Status: Confirmed
Related: Atom-11, Atom-26

### Atom-57

Statement: 接管时，老板说的话优先于别的 Agent 派活的要求，因为这是老板主动介入。
Kind: Rule
Belongs To: Requirement-5
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原为「上级派活」。
Depends On: Atom-56

### Atom-58

Statement: 老板和某个 Agent 说了什么，平台给找它办这件事的一方一个专门查看的渠道；平台不主动转发给其他 Agent，其他 Agent 要不要知道由这一方决定。这条只管「主动推给谁」，不是读取限制：平台不做程序化隔离，别的 Agent 查记录也查得到（Atom-54）。
Kind: Rule
Belongs To: Requirement-5
Status: Confirmed
Depends On: Atom-31, Atom-57
Rationale: 平台提供的是「找它办事的一方能查」这只手；替这一方决定通知谁，就是在定规则。交货是否达标同理，由这一方自己判断，平台不规定按哪个要求判断。
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原为「直接上级」。

### Atom-59

Statement: Agent 认为老板的改动和整体需求冲突时，问找它办这件事的一方；是老板找的，就直接问老板。谁都能找谁，不设走不通的路。
Kind: Relationship
Belongs To: Requirement-5
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），并定「我们项目只承载无序的多 agent 联通」。原为「问直接上级：PM 问 Leader；Leader 直接问老板；RAW 也直接问老板。Leader 到 RAW 这条路先不打通」。
Depends On: Atom-57
Related: Atom-52

### Atom-60

Statement: 接管不让 Agent 停下来。老板说完话就可以走，Agent 带着新要求接着干；老板不用办「交还」手续。
Kind: Behavior
Belongs To: Requirement-5
Status: Confirmed
Depends On: Atom-56

## Requirement-6 — 记忆（续）

### Atom-61

Statement: 记忆由 Agent 自己去查：平台给它查记忆的工具，平台不在新会话开始时自动把记忆塞进上下文。
Kind: Behavior
Belongs To: Requirement-6
Status: Confirmed
Related: Atom-12, Atom-31
Rationale: 新会话不失忆不一定是好事；有时清空上下文就是为了让它忘掉。Atom-12 的「不失忆」指记忆数据一直都在、随时查得到。

## Requirement-8 — 预算（续）

### Atom-62

Statement: 预算用完后，只有老板能加；Agent 不能给自己或别人加预算，也不能在预算之间挪用。
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-3

## Requirement-3 — 组织由谁来改

### Atom-63

Statement: 组织老板能改，Agent 也能用平台给的工具自己改：加岗位、撤岗位、给岗位换担任的 Agent 或模型。
Kind: Behavior
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-31, Atom-37, Atom-62
Rationale: 预算只有老板能加（Atom-62）；新岗位受所在业务和全局预算控制。

## Requirement-4 — 需要老板出面的事

### Atom-64

Statement: 所有需要老板出面的事（要材料、问冲突、等批准、预算提醒和决策卡）两处都有：统一汇到一个地方，同时也留在各自 Agent 的聊天里。
Kind: Behavior
Belongs To: Requirement-4
Status: Confirmed
Related: Atom-29, Atom-59, Atom-3, Atom-5

## Requirement-8 — 预算（续）

### Atom-65

Statement: 预算两种算法都支持，看用的是哪种账号：订阅账号按额度百分比算，API key 按钱算。
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-3, Atom-62

## Requirement-1 — 平台自我更新

### Atom-66

Statement: RawDesk 更新自己的时候，不打断正在干活的 Agent。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Related: Atom-35
Rationale: 老板问「能不能更新时不打断 Agent」，表示希望如此。怎么做到由架构决定。老板批准合并后，自动换成新版本。
Revision: 2026-12-07 首发前先不做。老板原话「删删删，我最讨厌了留着旧逻辑污染上下文！」：做到这一条要靠新旧两版程序互通，首发前没有新旧版本，这套代码先删；首发前作为发布要做的一项重新做。首发后的产品行为不变。

## Requirement-2 — 派 Worker

### Atom-67

Statement: 一个岗位的活干不完，就由这个岗位派 Worker 去干；不需要让一个岗位同时坐多个 Agent。
Kind: Behavior
Belongs To: Requirement-2
Status: Confirmed
Related: Atom-38, Atom-52
Representative Example: 一天要出 50 条视频，负责视频的岗位派出多个 Worker 一起剪。

## Product-wide Rules — 平台本身是 Agent 的工具

### Atom-68

Statement: RawDesk 平台本身也做成 Agent 能用的工具：平台上的任何东西，Agent 都能用工具改，包括组织、岗位、Skill、系统提示词。老板跟 Agent 说了要改，Agent 就能改。
Kind: Rule
Belongs To: Product Rule 1
Status: Confirmed
Related: Atom-31, Atom-63
Rationale: 架构含义：老板在界面上能做的事，Agent 都要能通过工具做。

### Atom-69

Statement: 三个物理刹车不在「Agent 都能改」的范围内：预算只有老板能加（Atom-62），不可逆操作的清单由老板定（Atom-5），凭据隔离由老板设。Agent 改不了刹车本身。
Kind: Rule
Belongs To: Product Rule 3
Status: Confirmed
Depends On: Atom-68
Rationale: 若 Agent 能改刹车，刹车就不成立。老板确认：三个刹车只有老板能改。

## Requirement-1 — 热切换与交接（续）

### Atom-70

Statement: 长周期运行中的上下文压缩依赖各家 Agent Harness 自带能力；同时支持在任意岗位上随时自由切换模型、切换 Harness（跨 A/O/G）与切换 Agent——任务做到一半也能直接切换并接着干。换 Agent 时只有一个开关：是否携带上下文。携带即无感交接（带着当前任务进度延续，系统把之前的原文材料写进新 Agent 的提示词）；不携带即开新会话，默认带一份交出岗位的 Agent 写的摘要，让新 Agent 大概知道要干嘛。什么都不带的清空不在换 Agent 的选项里，单独放在上下文管理（Atom-88 的重置上下文）。两种方式下新 Agent 要更多信息都自己查记忆。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Horizon: Current
Related: Atom-2, Atom-12, Atom-31, Atom-61
Rationale: 架构塑形：活跃任务会话必须支持跨模型/跨 Harness 任务中途热切换与两种方式交接，且不由引擎程序化规定何时必须换新。
Revision: 2026-12-10 老板定「原会话里直接换」：同一个 Agent、同一个账号、同一台执行机上只换模型、思考力度或权限模式，不走交接，在原会话里直接换，聊过的都还在；换 Harness、换 Agent、手动换岗位账号仍走上面的交接。额度用完自动换账号见 Atom-86。2026-12-10 老板把 12-07 的三种交接（原文、摘要、清空）改成一个选项：「就是是否携带上下文，就这么简单」「不带上下文就是默认有摘要这个，到时候上下文那个清空的话，我们单独做那个上下文的管理里面」。

## Requirement-5 — 玻璃工位（续）

### Atom-71

Statement: 老板打开工作台第一眼通过架构图快速定位全局运行中的 AI（含动态拉起的并行 Worker）；页面具体交互巧思后续可参考现有 RawDesk 设计，界面本身新写。
Kind: Behavior
Belongs To: Requirement-5
Status: Confirmed
Horizon: Current
Related: Atom-10, Atom-11, Atom-36

## Requirement-10 — 插件

### Atom-72

Statement: 插件是高开放度的 Harness 级扩展体系：不仅可扩展底层能力（新 Agent 对接、岗位层级预设、Skill 与工具），也允许插件在 RawDesk 界面上添加自己的功能页面与卡片；同时仍受三个物理刹车（尤其是隐私与业务凭据隔离）约束。
Kind: Behavior
Belongs To: Requirement-10
Status: Confirmed
Horizon: Near
Related: Atom-27, Atom-37, Atom-4, Atom-69
Rationale: 架构塑形：前后端都必须从底座预留清晰的插件扩展槽位（UI 页面/卡片扩展 + 后端能力扩展 + 隔离边界），不能把插件限死在无界面脚本层。

## Requirement-6 — 记忆删除与纠错（续）

### Atom-73

Statement: 记忆默认全量保留（平台不擅自丢弃），但必须支持老板查看、纠正并彻底物理删除——遇到记忆错误或企业客户结项要求销毁资料时，老板可以直接从记忆中彻底清除干净。
Kind: Rule
Belongs To: Requirement-6
Status: Confirmed
Horizon: Current
Related: Atom-12, Atom-45, Atom-61
Rationale: 架构塑形：底层存储不能做成完全不可清除的单一不可变黑箱账本；必须支持按条或按业务彻底销毁记忆与客户资料。

## Requirement-1 — 厂商额度用完

### Atom-74

Statement: Agent 干到一半厂商额度用完，由 Agent 自己按厂商规则停下或报错；引擎不另加拦截。按 Atom-86 换号成功就继续，否则单子按派单回执排队，恢复后自动开工。
Kind: State
Belongs To: Requirement-1
Status: Confirmed
Related: Atom-3, Atom-63
Rationale: 2026-12-12 老板原话：「权限分两层，一层是agent自带的完全访问等。一层是引擎的，引擎能做到的例如预算就是给agent发消息之前就掐断。不要把这两层混了，我们没有改任何agent本来的规则」。

## Requirement-7 — 内置浏览器与 Cookie 复用（续）

### Atom-75

Statement: 每个岗位和每个 Worker 拥有各自独立的内置浏览器实例（互不干扰），但浏览器的 Cookie / 登录态与实例解耦、可复用——例如 Worker 可以复用所属 PM 浏览器的 Cookie，也可以使用自己独立的浏览器环境；同时支持从外部导入 Cookie。
Kind: Behavior
Belongs To: Requirement-7
Status: Confirmed
Horizon: Current
Related: Atom-50, Atom-4, Atom-67
Rationale: 架构塑形：浏览器登录态（Cookie）必须作为可挂载、可复用、可从外部导入的独立资产，不能和单个浏览器实例或单个 Agent 会话死绑。

## Requirement-2 — 通用多方交互底座（续）

### Atom-76

Statement: 引擎的 Agent 间通信底座必须支持多种多样的交互形式（一对一、一对多、多对多、圆桌讨论、群聊、相互派活、打回返工、相互循环及未来扩展形态），不能写死成单一的「上下级派活」通道；不把具体某种会议流程写死成产品规则。
Kind: Rule
Belongs To: Requirement-2
Status: Confirmed
Horizon: Current
Related: Atom-38, Atom-31
Rationale: 架构塑形：圆桌会议/群聊只是未来多种交互形式的代表，底层通信原语必须天然支持任意多方拓扑。

## Requirement-9 — 代码并行基础原语（续）

### Atom-77

Statement: 虽不为专业程序员特化，但 AI 写代码所需的基本能力（例如 Git Worktree 独立工作副本等基础开发原语）必须原生提供，保证多个并行 Worker 同时修改同一个代码仓库时互不覆盖冲突。
Kind: Behavior
Belongs To: Requirement-9
Status: Confirmed
Horizon: Current
Related: Atom-15, Atom-16, Atom-67

## Product-wide Rules — 旧 RawDesk

### Atom-78

Statement: 现在 RawDesk 里的数据完全独立、不迁到新系统。现在 RawDesk 已有的功能是新系统的需求来源：功能按需搬过来，实现从零重写。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Related: Atom-1, Atom-16
Rationale: 老板确认旧系统与新系统彻底独立、旧数据不迁；现在 RawDesk 的实现存在历史包袱，面向程序员的终端管理已确定舍弃（Atom-16）。

## Requirement-4 — 多模态聊天与交互式成果渲染

### Atom-79

Statement: 聊天入口暂不做原生语音输入（用户可用外部语音工具），但必须原生支持拖拽发送文件、在聊天内直接预览图片/视频/PDF 等多模态成果，并支持直接渲染交互式内容（动画演示、HTML 及类似网页端 AI 对话生成的交互式小玩具/小组件）。
Kind: Behavior
Belongs To: Requirement-4
Status: Confirmed
Horizon: Current
Related: Atom-36, Atom-19
Rationale: 架构塑形：引擎与界面之间的消息协议不能是纯文本，必须原生承载多模态附件与沙箱化交互式 HTML/动画渲染块。

## Requirement-1 — 版本回退与全量可导出恢复

### Atom-80

Statement: 自我更新与自我进化（包括软件自身版本更新以及轻量对齐产物如 LoRA 权重）均保留多个历史版本快照以便随时回退防变砖；系统内任何数据与资产均支持全量导出，满足重装系统或换机恢复。
Kind: Rule
Belongs To: Requirement-1
Status: Confirmed
Horizon: Current
Related: Atom-43, Atom-46, Atom-47, Atom-66
Rationale: 架构塑形：更新机制与对齐权重（如 MB 级 LoRA）必须按多版本快照设计，支持一键回退；导出能力覆盖系统全部资产以支撑换机/重装恢复。

## Requirement-16 — 旧 RawDesk 功能

### Atom-81

Statement: 旧 RawDesk 的功能逐条由老板标了要不要，结果在旧 RawDesk 功能清单里，那份清单就是这部分需求的原文。清单已移出仓库，原文在 Git 提交 3902df4 的 `research/架构输入/旧RawDesk功能清单.md`。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-78

### Atom-82

Statement: 待办清单、6 种待办状态、有先后依赖的任务图、等待某个条件满足后再继续，都是给 Agent 的工具；状态是显示方式，不是平台规定 Agent 必须怎么走。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-31

### Atom-83

Statement: 代码编辑器一定要做，它同时是文本编辑器，老板要用它写文案。
Kind: Behavior
Belongs To: Requirement-16
Status: Confirmed
Horizon: Current

### Atom-84

Statement: 其他 Agent（OpenCode、Gemini 等）以后再接，统一做一层对接，新 Agent 都走这一层。GitLab、Jira、Linear 等以后做成插件。插件排期靠后，但现在就要为插件做好准备。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-2, Requirement-10

## Requirement-1 — 本地模型/LoRA、多账号池与原生 Computer Use（续）

### Atom-85

Statement: 除 Claude Code、Codex、Antigravity 外，平台原生支持接入本机或用户自备服务器上的本地开源模型并挂载自训 LoRA 权重（多版本留存，见 Atom-80），且与外部 Agent 享有同等的一等公民地位，可在岗位上无缝切换。放到首版发布以后做，适配层的位置从现在起保留。（2026-12-03 老板定首发顺序：「就只有云服务器那边，我觉得可以后面做。然后本地模型后面做，其他的都还好。」）
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Horizon: Future
Related: Atom-2, Atom-46, Atom-70, Atom-80, Atom-84
Rationale: 架构塑形：统一的 Agent 适配层不能只面向外部云厂商 CLI/SDK，还必须支持本地推理引擎 + 可热挂载/多版本回退的 LoRA 权重。

### Atom-86

Statement: 默认选本机 Agent，无需先登记账号。多账号可选。Claude Code、Codex 可另加账号目录，分别记账和设预算。agy 切换共享登录，见 Atom-118。「额度用完自动换账号」是三家共用的开关，默认关。开启后，只有 Agent 明确报告额度用完才在本轮结束后换号。百分比估算、用量快照和普通 429 限流都不触发。按老板排的顺序在同一家里轮换，跳过已用完、未登录和已暂停的账号。下一轮优先接回原会话，接不上就开新会话。老板能看到岗位、原账号、新账号、原因和另开会话的情况。无号可换时按 Atom-74 排队。
Revision: 2026-12-12 老板原话「1开关」。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Horizon: Current
Related: Atom-2, Atom-3, Atom-65, Atom-74
Rationale: 由老板决定是否轮换同一家 Agent 的账号，平台不自行更换厂商。

### Atom-87

Statement: 平台原生提供桌面软件操控能力（Computer Use）作为「感官与手」执行原语之一，用于驱动剪映、PS、本地桌面办公软件等没有网页版的原生应用。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Horizon: Current
Related: Atom-6, Atom-19, Atom-50
Rationale: 架构塑形：与内置 AI-Native 浏览器、文件系统/Git Worktree 并列，同属平台原生执行原语，支撑视频生产与实体行业定制等全能场景。

## Requirement-3 — 管理岗位上的 Agent

### Atom-88

Statement: 谁都能完全管理任何岗位的 Agent：启动、关闭、替换、重置上下文等，每次都记下来。
Kind: Behavior
Belongs To: Requirement-3
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原为「上级可以完全管理下级的 Agent」。
Related: Atom-63, Atom-68

## Requirement-16 — 待办状态

### Atom-89

Statement: 待办的状态不一定只有 6 种，可能更多；状态是显示方式，不写死成固定的几种。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-82

## Requirement-13 — 局域网多机协作

### Atom-90

Statement: 局域网多机协作的形态：每台电脑各有一套世界（自己的 RAW 和岗位），彼此能互相发消息、互相读写文件；第一阶段没有一个管所有电脑的总入口。
Kind: Relationship
Belongs To: Requirement-13
Status: Confirmed
Horizon: Current
Related: Atom-17, Atom-40, Atom-49
Rationale: 一个 RAW 入口调度所有机器（Atom-17）仍是 Future。

### Atom-91

Statement: 哪几台电脑能互相连上，由老板在两台电脑上配对决定；没配对的电脑连不进来。
Kind: Rule
Belongs To: Requirement-13
Status: Confirmed
Related: Atom-4
Rationale: 每台电脑上有不同的 AI 账号和文件，连上就能互相读写，属于隐私与凭据刹车的范围；只有老板能定，Agent 改不了（Atom-69）。

## Requirement-1 & Requirement-2 — 多 Agent 引擎消息与生命周期逻辑

### Atom-92

Statement: 引擎处理消息送达坚持极简统一逻辑：不论是老板发话还是其他 Agent 发来消息，统一按实时打断/介入的同一套产品逻辑处理，不为不同消息来源设计繁杂的多套差异化规则（具体底层最优并发调度由工程决定）。
Kind: Rule
Belongs To: Requirement-2
Status: Confirmed
Horizon: Current
Related: Atom-41, Atom-56, Atom-76
Rationale: 老板强调逻辑越简单越好，不在消息路由层叠复杂状态机。

### Atom-93

Statement: Worker 与派它的岗位当前会话/运行态解耦：即使派它的岗位暂停、额度用完停机、或更换模型/会话，正在运行的 Worker 不受影响、照常干完并将成果交回派它的「岗位」的持久化存储里堆放，等那个岗位恢复或新接班 Agent 醒来后收货处理。
Kind: Rule
Belongs To: Requirement-1
Status: Confirmed
Revision: 2026-12-06 老板定「上下级也不存在，只有链接关系」（Atom-129），原文按上级、下属写。
Horizon: Current
Related: Atom-3, Atom-67, Atom-70, Atom-74
Rationale: 引擎作为 Agent 之上的稳固上层建筑，岗位停机或换人不应打断或弄丢下属交付的成果。

## Requirement-3 — 一台电脑与世界的关系

### Atom-94

Statement: 当前阶段定为「一台电脑就是一个世界」；多设备之间的多世界管理及单机多世界放到后期演进（底层仍保持「世界」实体标识，不写死成全局唯一，便于后续自然扩展）。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Horizon: Current
Related: Atom-44, Atom-90
Rationale: 老板收口：当前按一台电脑一个世界最清晰简单，后期再做多设备多世界统一管理。

## Requirement-4 — 交材料

### Atom-95

Statement: 老板交材料两种方式都可以：在聊天里直接发文件，或者放进业务的文件夹。
Kind: Behavior
Belongs To: Requirement-4
Status: Confirmed
Related: Atom-29

## Requirement-3 & Requirement-6 — Worker 末端边界与资产归档

### Atom-96

Statement: 在 RawDesk 自带的默认组织预设里，Worker 是执行末端，不能再往下派更小的 Worker（自己做完）；但引擎底层不限制第三方插件自定义其他嵌套或层级预设。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Horizon: Current
Related: Atom-37, Atom-52, Atom-67

### Atom-97

Statement: 临时 Worker 干完活被关闭后，其全部聊天记录、行动轨迹与老板的纠偏数据完整保留归档，供追溯、记忆检索与训练使用，不随 Worker 关闭而删除。
Kind: Rule
Belongs To: Requirement-6
Status: Confirmed
Horizon: Current
Related: Atom-12, Atom-43, Atom-67

### Atom-98

Statement: 岗位或部门被撤掉后，其过去积累的岗位记忆、工作记录与纠偏数据全部归档留在世界里继续可查可用，不随撤销一起清空；只有老板主动执行记忆物理删除（Atom-73）才会真正销毁。
Kind: Rule
Belongs To: Requirement-6
Status: Confirmed
Horizon: Current
Related: Atom-63, Atom-73, Atom-97

## Requirement-8 — 预算层级（续）

### Atom-99

Statement: 预算只分业务和全局两级（另可按账号设），不设岗位预算；临时 Worker 受它所在业务和全局预算控制，任意一级用满就不让跑。
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-3, Atom-62, Atom-65
Revision: 2026-12-01 原为「预算细化到每个岗位」，老板认为岗位预算没必要、太麻烦，取消。

## Requirement-1 — 空闲进程释放

### Atom-100

Statement: 两轮之间空闲的 Agent 可以先释放进程，有新消息时自动恢复原会话；正在跑的一轮不碰。
Kind: Behavior
Belongs To: Requirement-1
Status: Confirmed
Related: Atom-66

## Product Core — 新仓库

### Atom-101

Statement: 新引擎在新仓库从零写；沿用原名 RawDesk，旧仓库归档。分两个仓：开源仓 rawdesk（MIT）放引擎和 CLI，由研发维护；闭源仓 rawdesk-desktop 放 Pro 界面和品牌，由产品维护；桌面端基础版放开源仓，也由产品维护（见 Atom-8；2026-12-04 老板改定，2026-12-08 改为基础版开源）。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Related: Atom-1, Atom-8
Rationale: 新仓库要用原名，旧仓库要先归档并改名；归档和改名是对外操作，执行前单独跟老板确认。

## Requirement-13 — 跨世界协作

### Atom-102

Statement: 允许跨世界协作（例如局域网配对后的多台电脑、各自作为一个世界，彼此之间可以直接协作互通）。
Kind: Behavior
Belongs To: Requirement-13
Status: Confirmed
Horizon: Current
Related: Atom-90, Atom-91, Atom-94

### Atom-103

Statement: 多设备与多世界的演进路径为「平等联邦 → 可选总入口」：第一阶段每台电脑即一个世界、配对后平等协作；后期每台设备仍独立持有本机世界与数据（离线暂不可查），老板可在桌面或手机端查看切换所有在线世界，并可指定一台设备（如 24 小时服务器或主力机）作为总 RAW 入口跨世界统一调度；未来如单机需多世界再挂独立世界空间。
Kind: Relationship
Belongs To: Requirement-13
Status: Confirmed
Horizon: Future
Related: Atom-17, Atom-24, Atom-44, Atom-48, Atom-94, Atom-102
Rationale: 架构塑形：核心对象天然携带「公司 + 设备」归属标识，本机与跨世界通信共用统一寻址语义，保证从单机到多机零重写平滑演进。

## Requirement-8 — 审批驳回流转（续）

### Atom-104

Statement: 不可逆操作审批卡被老板点击「驳回」后，代表老板不同意该行为；系统将驳回结果及原因发回给对应 Agent，由该 Agent 自行调整方案继续推进（不直接判任务失败作废），同时该次驳回本身也属于老板纠偏信号。
Kind: Behavior
Belongs To: Requirement-8
Status: Confirmed
Horizon: Current
Related: Atom-5, Atom-43, Atom-64

## Product-wide Rules — RawDesk 不是 Harness

### Atom-105

Statement: RawDesk 不做 Harness，不自己直接调模型。Claude Code 走 Agent SDK，Codex 走 `codex app-server`，Antigravity 走 `agy acp`。默认用本机 Agent 现有的登录；没登录时可以在 RawDesk 里点登录，走 Agent 官方的登录流程。Claude Code 和 Codex 可走浏览器登录，Codex 也可用设备码，agy 保留终端登录。非 macOS 上只为查询 Claude 额度重置券，驱动临时读取所选目录的 OAuth 令牌并请求官方用量接口，不保存、不转发令牌。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Related: Atom-2, Atom-86
Rationale: 2026-12-12 老板确认对照 T3 Code 和 Orca 的六项做法：「6点感觉他们做的没问题啊」。关于重置券的读取，老板原话：「啥玩意原则，有借口不用不傻逼吗」。

## Current Minimum Complete Outcome — 验收方式

### Atom-106

Statement: 第一阶段工程验收用能重复跑的代表性场景分批进行；网站日活 5000、50 万订单、迭代 RawDesk 这三件事作为真实业务继续跑，不卡工程验收。
Kind: Acceptance
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Related: Atom-33, Atom-34, Atom-35

## Product-wide Rules — 不可逆刹车的范围

### Atom-107

Statement: 不可逆操作刹车只保证拦住经过审批通道的操作（厂商审批回调和 RawDesk 自己的工具）；不收走 Agent 手里的凭据，绕开通道的操作不保证拦住，对外按这个范围说明。
Kind: Rule
Belongs To: Product Rule 3
Status: Confirmed
Related: Atom-5, Atom-104

## Requirement-8 — 用量和额度怎么计量

### Atom-108

Statement: 用量、额度和预算的计量方法，学现有成熟实现（旧 RawDesk 的统计页、开源的额度统计项目），由我们自己重写，不再拿来问老板。 空闲时也查额度：Claude 用 SDK `get_usage`，Codex 用 `account/rateLimits/read`，agy 用 `usage --json`。额度快照与实际消费、预算预留分开。
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-65, Atom-99
Rationale: 老板原话：别人已经做过且成熟的内容，就直接学人家的方法，自己实现。「全局预算」先按「这台电脑上的这家公司」理解（一台电脑就是一个世界，Atom-94）。

## Requirement-2 — 消息送达（工程落法）

### Atom-109

Statement: Atom-92「统一逻辑」的工程落法：不论老板还是 Agent 发来的消息，统一先进收件人的信箱；收件人正在跑一轮时，在它下一步开始前把新消息一起交给它（插话），多条合并成一次，不硬打断它正在用的工具。另外老板有单独的「打断这一轮」操作。
Kind: Behavior
Belongs To: Requirement-2
Status: Confirmed
Related: Atom-41, Atom-92
Rationale: 老板对 Antigravity 说过「逻辑越简单越好，工程上有更好的办法就按工程做」。调研的四家（t3code、Orca、Paperclip、Multica）没有一家让所有消息都硬打断；20 个 Worker 同时交货时，每条都硬打断会让派活的岗位没法连续思考。

## Requirement-16 — 旧功能口径

### Atom-110

Statement: 旧功能清单 #35「全公司搜索」要做：RawDesk 自己的全部工作记录都能搜，包括聊天。#40「历史会话搜索」不做：它在旧系统里指扫描本机、SSH、WSL 上各家命令行在 RawDesk 之外留下的会话。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-61, Atom-97

### Atom-111

Statement: 旧功能清单 #11「老板资料」不做，指平台把老板偏好拼进提示词。RAW 模仿老板的思考和语气（Atom-46）照做，方式是 RAW 自己查老板的纠偏记录，不靠平台往提示词里塞。
Kind: Rule
Belongs To: Requirement-16
Status: Confirmed
Related: Atom-4, Atom-46, Atom-61

## Requirement-1 — 登录失效

### Atom-112

Statement: 每次探测都直接问本机 Agent。界面读取最近一次探测的登录和额度状态、来源和时间，查不到显示未知。自动定期刷新，异常或未登录时缩短到 30 秒，也能手动重新查找。Agent 实际报登录失效时发系统提醒，不进「找老板的事」。下一次探测显示已登录就解除提醒，不要求原账号身份证据、原会话或手动「继续」。
Kind: State
Belongs To: Requirement-1
Status: Confirmed
Related: Atom-74, Atom-105

## Product-wide Rules — 改组织和提示词

### Atom-113

Statement: 「改组织、改提示词」默认不放进不可逆操作清单，不需要老板审批。想让 Agent 谨慎对待，就用文字写成给 Agent 的规则（Skill、系统提示词）。每次修改仍存版本、可回退，并发一条系统通知告诉老板改了什么；通知不进「找老板的事」（2026-12-06 老板定「找老板的事」只放 Agent 发的卡）。
Kind: Rule
Belongs To: Product Rule 1
Status: Confirmed
Related: Atom-5, Atom-63, Atom-68

## Requirement-12 — 模仿老板的模型

### Atom-114

Statement: 模仿老板（思考过程和说话语气）先在本地调一个 3B～7B 的小模型来做，放到首版发布以后。（2026-12-03 老板定首发顺序：「就只有云服务器那边，我觉得可以后面做。然后本地模型后面做，其他的都还好。」）
Kind: Behavior
Belongs To: Requirement-12
Status: Confirmed
Related: Atom-43, Atom-46, Atom-85
Rationale: 云端的 Claude、Codex 挂不了 LoRA。这个小模型和 RAW 岗位怎么配合（直接担任 RAW，还是给 RAW 当顾问），留到架构阶段再定，不阻塞交接。

## Current Minimum Complete Outcome — 全量版本与拆分

### Atom-115

Statement: 现有产品文档就是全量版本，基本是最终形态。交给架构时整体交出去，由架构拆成几个阶段：第一阶段砍到只跑核心，核心跑通后再一块块加上其他东西。

2026-12-01 补：老板纠正「架构文档是写全部，不存在第一期这个东西」。架构文档写全量目标形态，不分期；拆阶段不在架构文档里做，施工时再拆。
Kind: Rule
Belongs To: Current Minimum Complete Outcome
Status: Confirmed
Related: Atom-39, Atom-106


## 2026-12-01 运行期评审后老板的决定

### Atom-116

Statement: 某个账号的订阅额度读不准时，用估算值继续跑，不停下来等。老板原话：「不准就不准呗，就估算呗。」
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-65, Atom-74, Atom-108

### Atom-117

Statement: 群聊里一个 Agent 说话，所有人都能看到，但默认只叫醒被它艾特的人；没被艾特的，下次醒来时再读到。老板原话：「群里说话默认叫醒被艾特的那个人。」
Kind: Rule
Belongs To: Requirement-2
Status: Confirmed
Related: Atom-38, Atom-92, Atom-109

### Atom-118

Statement: 照 Orca 保存多个 agy 订阅账号。老板在 agy 登录后点「保存当前账号」。添加下一个时先在 agy 登出，再登录、保存。切换时写入 agy 当前使用的钥匙串条目或凭据文件，并重新查询、核对登录。保存的登录放在实例数据目录，仅本用户可读写，删除账号时一并删除，不能删除当前账号。
一台机器同一时间只有一份 agy 登录。新会话用选中的账号，运行中的会话保持原账号直到重启。不能让两个新会话各自绑定不同账号，额度不合并。按 Atom-86 自动切换须等本机所有 agy 轮次都结束。
Revision: 2026-12-12 老板原话「2跟orca」，推翻 2026-12-01「先按A定，B以后再做也行」的决定。
Kind: Rule
Belongs To: Requirement-8
Status: Confirmed
Related: Atom-105

### Atom-119

Statement: 厂商自带的子代理（如 Claude Code 的 Task）不做程序限制，只在默认预设的提示词里写建议：Worker 以上的岗位要分活时，建议派 Worker，不建议用厂商子代理；Worker 自己要用子代理可以用，但也不推荐。老板原话：「这个东西不是程序级限制，这个也是这个提示词级限制。」
Kind: Rule
Belongs To: Requirement-2
Status: Confirmed
Related: Atom-113

## Product Core — 一人公司三大核心人群

### Atom-120

Statement: RawDesk 的目标人群聚焦当代一人公司的三大典型角色：个人开发者（Vibe Coding）、自媒体作者/博主、电商运营。因此基础 IDE 能力（代码兼文案编辑器、Git Worktree、Diff、Git Graph、GitHub）、多模态与桌面操控（Computer Use）、内置 AI-Native 拟人浏览器与 Cookie 复用同为刚需，共同构成一人公司全能工作台，仅舍弃面向专业程序员的终端管理。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Related: Atom-15, Atom-16, Atom-50, Atom-77, Atom-83, Atom-87

## Requirement-3 — 岗位预设（续）

### Atom-121

Statement: 默认组织预设不自带常驻助手岗位，世界启动时也不自动补建。需要助手的，老板或 Agent 自己建一个普通岗位。老板原话：「不带，自己建。」
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-113, Atom-120


## Requirement-7 — 浏览器（续）

### Atom-122

Statement: 内置浏览器的内核同时支持 Chromium 和 Camoufox。默认用 Chromium；某个账号需要时，可以单独换成 Camoufox。老板原话：「对两种都支持就行」。
Kind: Rule
Belongs To: Requirement-7
Status: Confirmed
Related: Atom-50, Atom-75
Rationale: Chromium 用户最多、兼容最好、能导入老板自己 Chrome 的登录和插件；Camoufox 自带内核级防检测，适合在 Chromium 上老被拦的站点。

## Product Rules（续）

### Atom-123

Statement: 引擎的每一样实现都必须是从业务反推出来需要的通用能力。不为某个业务、外部平台或软件做架构级适配；通用能力做到头部水平即可，不追求创新。老板原话：「确保所有的实现都是业务反推出来需要的通用能力，这个也写进原则」。
Kind: Rule
Belongs To: Product Rules
Status: Confirmed
Related: Atom-6, Atom-31, Atom-120
Rationale: 2026-12-01 调研桌面操控、自媒体、电商、本地模型时，调研员写出了剪映适配器、视频管线、店铺接口等业务适配，偏离了「只做手脚」。已写进引擎原则第 13 条。

### Atom-124

Statement: 施工的第一个阶段，目标是 RawDesk 能自迭代：用 RawDesk 组织多个 Agent，继续开发 RawDesk 自己。老板原话：「到时候让他们写架构文档的时候第一个 stage 是要求 rawdesk 可以自迭代，也就是用 rawdesk 组织多 agent 继续做 rawdesk」。
Kind: Goal
Belongs To: Product Rules
Status: Confirmed
Related: Atom-115, Atom-77, Atom-120
Rationale: 2026-12-02 定。架构文档仍写全部目标形态、不分期（对齐记录第 36 轮）；分阶段写在架构之外的施工顺序里，第一阶段的验收就是 RawDesk 能派 Agent 在独立工作树里开发、测试、提交 RawDesk，老板批准合并后，正在运行的 RawDesk 换成新版本，Agent 的工作不中断。架构要保证这件事做得到，例如同一台电脑上开发中的 RawDesk 与正在用的 RawDesk 互不干扰。

### Atom-125

Statement: 一台机器可以只作为「执行机」给世界贡献 Agent 的运行能力，不承担整个世界的存储和计算：世界的数据库、岗位、信箱、记忆、成果和三个刹车留在世界所在的主机，执行机只跑官方程序、Agent 调用的工具和工作目录，经配对连接接受主机派来的轮次并把输出、用量和交货送回。执行机可以是局域网里的低配电脑，也可以是用户自己的云服务器。局域网低配电脑正式上线第一版要有，调度要在施工的前几个 Stage 实现；云服务器执行机放到第一版发布以后。老板原话：「新的需求有一个让一台机器贡献agent的运行能力，但是不必承担整个公司的储存和计算负担。这个能不能做到，以后在低配电脑和云服务器上让我们的公司可以作为远端的算力中心呢」「放第一版，甚至在前几个stage就要实现调度低配机局域网的功能」。
Kind: Capability
Belongs To: Capability — 多机统一调度
Status: Confirmed
Related: Atom-18, Atom-24, Atom-40, Atom-91, Atom-118, Atom-124
Rationale: 2026-12-02 定；2026-12-03 老板改定云服务器部分：「就只有云服务器那边，我觉得可以后面做。」模型推理在厂商云端，执行机贡献的是官方程序常驻、工具执行（编译、测试、浏览器）和工作目录。官方程序在执行机上由老板自己登录，保存的 agy 登录留在执行机本地（Atom-118）；开轮先在主机预留预算，审批仍回主机由老板决定，连接断开时按既有规则不执行。哪两台机器配对仍只由老板定（Atom-91）。

### Atom-126

Statement: 默认预设里最上面的岗位叫 RAW（原名 CEO）。老板只对 RAW 说话，RAW 调度下面的 Leader、PM、Worker。这个名字是复合的：一方面是岗位应有的品质，R、A、W 分别是 Reasoning（理解意图、思考、判断）、Agency（自主行动、调用工具、组织 Agent）、World（连到数字世界，逐步延伸到物理世界）；另一方面代表项目本身，Raw 有原始、本真、原生的意思，体现 RawDesk 用原生 Harness、最大程度保留模型能力、不人为限制智能的主旨。只改这个岗位的名字，品牌 RawDesk、引擎、CLI 和命令都不改名。老板原话：「我们把CEO这个岗位改成R.A.W吧，有点类似于贾维斯的感觉」「不用改名不用改名，我们这个品牌和这个命令等等都没问题，只不过这个项目里的这个岗位我们改名而已」「它是一个复合的，你不能说单单的就这个方面。一方面作为他的岗位，他有这些这种品质。一方面他作为这个项目，证明我们项目有这种特征和这种产品的主旨」。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-4, Atom-9, Atom-17, Atom-37, Atom-121
Rationale: 2026-12-05 定。名字写作 R.A.W 或 RAW，含义取老板挑定的 Reasoning · Agency · World。RAW 照贾维斯定位的几样做成 RAW 岗位模板里的可选项，老板原话：「都能设置，把这些都做成可选项」。做法：每个开关对应 RAW 系统提示词里的一段或一组 Skill，打开就把原文加进岗位设置，老板看得见、改得了；平台不另往提示词里拼东西（Atom-111）。开关与默认值：说话像贴身管家，主动汇报和提醒（默认开）；不算世界里的员工、站在老板身边替老板管世界（默认关，默认仍在组织最上面）；也管老板私事（默认关，打开即老板自己放开 Atom-4 的隔离）；一个 RAW 管所有电脑不做开关，总入口仍是 Future（Atom-17）。默认值是研发按现有原则提出的，老板可改。名字首发前要做商标和重名核查。

### Atom-127

Statement: 装着全部业务的那一层外壳叫「世界」（英文 World，原名公司）。取自 RAW 的 W：每个世界由一个 RAW 主理，R 理解老板的意图，A 调度这个世界里的 Agent 干活，W 是这个世界本身，从数字世界逐步延伸到物理世界。开几个就是几个平行世界，界面上是「新建世界」「切换世界」「世界设置」。老板原话：「我觉得我们不要叫公司，公司有点太土了，有没有换一个叫法？」「就是科幻一点，你那些都还是太幼稚了」「有没有和这个raw能就是结合起来的？我想自洽一点、科幻一点，就是可想象空间大一点。」「就叫世界」。
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-94, Atom-126
Rationale: 2026-12-06 定。界面、给 Agent 看的说明、系统消息和文档都改叫世界；引擎内部代码名一并改成 world（研发定：开源前改最省事，代码、接口和界面用同一个词，改名时旧的开发和测试数据作废重装）。组织层级仍照真实社会的公司来设计，只是最外层叫世界（同日后定：业务、部门、岗位这套结构归公司模板，岗位之间没有上下级，见 Atom-129、Atom-130）。「一人公司」作为目标人群的市场说法照用；产品定位那句「AI 原生公司的操作系统」要跟着换，具体说法待老板定。名字首发前和 RAW 一起做商标和重名核查。

## Product-wide Rules — RawDesk 不是 Harness（续）

### Atom-128

Statement: 岗位干活的 Agent 直接用这台电脑上它自己的登录和配置，跟老板在终端里用的是同一份。Claude Code 用 `~/.claude`，Codex 用 `~/.codex`（宿主已设 `CODEX_HOME` 时沿用它），agy 用它自己的默认目录。老板已经登过的 Agent 在 RawDesk 里不用再登。Claude Code 和 Codex 可另选账号目录，agy 按 Atom-118 切换本机共享登录。启动和重新查找时读取登录 shell 的 PATH，发现和工作会话共用，失败沿用原环境。做法照 T3 Code 和 Orca。老板原话：「这不合理，完全删掉以前的方案，学习 t3 和 orca」。
Kind: Rule
Belongs To: Product Core
Status: Confirmed
Related: Atom-105, Atom-118
Rationale: 2026-12-12 定。新实例把本机已登录的 Codex 显示成未登录，老板推翻了 2026-12-06「单独目录登一次」和岗位不加载老板个人规则、记忆、插件和全局 MCP 的隔离方案。T3 Code 和 Orca 默认沿用本机登录和配置，另选账号才指定目录，Claude 正式会话加载用户、项目和本地设置。老板自己的 MCP 照常加载，RawDesk 在上面叠加 `rawdesk` 工具服务和岗位选用的 MCP，同名由 Agent 自己合并。权限分两层。Agent 自带的权限模式按官方参数透传，参数与个人设置的优先级由 Agent 决定，RawDesk 不改它的规则。引擎在给 Agent 发消息前独立检查预算等约束，超限就停止派送。

## Requirement-3 — 链接关系和 RAW（续）

### Atom-129

Statement: 引擎底层岗位之间没有上下级，只有链接关系：引擎记下谁因为哪件事找了谁，被找的一方做完，照这条链接回复找它的一方（回复仍是写明收件人的传话）。上下级和分几层由模板规定：公司模板规定自己的组织架构，别的模板可以全平级。老板原话：「上下级也不存在，只有链接关系，比如这个事是 a 找我的那我做完可以回复 a。」
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-32, Atom-52, Atom-58, Atom-59, Atom-88, Atom-93
Rationale: 2026-12-06 定，同日老板还说「我们项目只承载无序的多 agent 联通，不涉及任何写死的模板」。原来按上级定的事改按链接定：达标、冲突、老板改要求后的查看入口，都归找它办这件事的一方；谁都能管理任何岗位的 Agent、停临时 Worker，每次都记下来。
Revision: 2026-12-09 老板更正：没有上下级说的是底层，模板要规定自己的组织架构。原话「我说的Agent之间没有上下级关系，是我们就是这个原生的关系。但是它这个模板里头就是要给它规定这种……我们不同的模板就要给它规定不同的这种组织架构。我们既然开了公司模板……就要规定这个公司模板的组织架构。……那这个东西就是按模板来的，我们底层是没有上下级的，但可以后期规定」。原为「不管装哪套模板都一样」。

### Atom-130

Statement: 每个世界都有一个 RAW，不归哪套模板，模板去不掉；它是这个世界的精神中心，定位照贾维斯。引擎里只有 RAW 这一个自带的角色，其余层和角色都归模板。老板原话：「raw 是每个世界都有，类似贾维斯的定位，是个精神中心。」
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-126, Atom-127
Rationale: 2026-12-06 定。底层叫世界、往里装整套模板（公司模板默认，带业务、部门、岗位和 Leader、PM、Worker）；老板同日定「先不做第二套模板」「不能换只能加，做好兼容」。

### Atom-131

Statement: 世界里装上的模板只能加，不能删，也不能整套换；删了模板，按它建出来的岗位和 Agent 就没有归属。老板原话：「不能换只能加，做好兼容」「只能加是只这种模板类型，避免删模板导致 agent 无归属。」
Kind: Rule
Belongs To: Requirement-3
Status: Confirmed
Related: Atom-127, Atom-130
Rationale: 2026-12-06 定「不能换只能加」，2026-12-07 老板解释「只能加」的用意。每个岗位记住自己来自哪套模板；加模板的功能随第二套模板一起做（「先不做第二套模板」），现在只保证装上的模板去不掉。
