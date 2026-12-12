# Product Definition

## 1. Product Core

**RawDesk：AI 原生公司的操作系统。** 一个人用它组建并经营一个由 AI 员工组成的世界：世界有组织、有记忆、有不断沉淀的岗位经验，最终能自己持续运转、自我改进。

Audience: External — 完全免费的项目，面向会用 AI 做事的人；以后也不收费。引擎和 CLI 以 MIT 开源，桌面端闭源（Atom-8）。

产品叙事是原创的一人公司工作台，不是 Orca 的分支或换壳。

## 2. Users & Outcomes

- **老板（使用者）**：RawDesk 只有这一个使用者，没有账号体系，它就是一个在老板机器上运行的程序。老板用它经营一个或多个 AI 世界；结果是生产力随组织规模放大，只看最值得看的那一页，需要时可以伸手接管任何一个 Agent。
- **目标人群**：当代「一人公司」的三大典型人群——**个人开发者（Vibe Coding）、自媒体作者 / 博主、电商运营**（会用 AI 做事，但不是传统重型程序员团队）。因此平台需要同时备齐三类人群的核心生产工具：轻爽的 IDE 级能力（代码/文案编辑器、Worktree、Diff、Git Graph、GitHub）、多模态内容与桌面软件操控（图/视频/PDF 预览、Computer Use），以及内置拟人运营浏览器与多账号 Cookie 复用；只舍弃重型程序员终端管理。
- **贡献者**：不强求、不设限。对接新 Agent、Skill 与岗位模板、插件、引擎代码，哪一类都可以贡献。
- **老板的客户**（企业定制项目里）：只和老板打交道。建立信任、提供材料、接收交付，都经过老板本人。

## 3. Core Product Loop

以企业定制项目为例：

1. 老板接单，和客户建立信任，把需求交给 RAW。
2. Agent 拆解需求，实时向老板说明开工还缺哪些材料，每一样都说清楚是什么、为什么要。
3. 老板向客户要材料，交给 RAW。
4. Agent 认为材料足够后自己开工，按需求做到达标为止，中途不需要老板。是否达标由 Agent 判断，通常是找它办这件事的那个 Agent。
5. 老板把成果交付给客户。

老板只出现在两头：对外（客户的信任、材料、交付）和缺东西时。中间的执行全部由 Agent 完成。

## 4. Product Rules

2026-12-01 老板逐条确认的 13 条底线原则。每条的完整说明，以及旧系统里不再沿用的做法，见 [引擎原则](引擎原则.md)。所有 Agent 施工前必须先读。

1. **只给手脚，不定规则。** 平台只提供能力和渠道，不替 Agent 做决定：不定流程、不定达标标准、不替 Agent 决定通知谁、不设开工关卡、不做程序化隔离。希望 Agent 怎么做，用 Skill 和系统提示词。
2. **平台只做三类事。** 手脚、放大器、刹车。Agent 自己写脚本或装 Skill 能做好的事，平台不做。
3. **只有三个刹车，只有老板能改。** 预算（业务和全局两级，也可按账号设，任意一级用满就不让跑，只有老板能加）；隐私与凭据（含电脑配对）；不可逆操作（清单由老板定）。除此以外没有任何硬性限制。
4. **透明。** 每个 Agent 随时看得见、随时能接管；需要老板出面的事汇在一处，也留在各自聊天里。
5. **干净。** 每个岗位只管自己那部分，上下文保持干净；记忆由 Agent 需要时自己查，不硬塞。
6. **自由。** 组织扁平分层都行；默认组织只是可替换的预设；老板和 Agent 都能改组织，谁都能完全管理任何岗位的 Agent；引擎底层岗位之间没有上下级，只有链接关系，上下级由模板规定（Atom-129）。
7. **平台本身就是 Agent 的工具。** 老板在界面上能做的，Agent 都能用工具做，刹车除外。
8. **模型可以换，世界不变。** 岗位、记忆、经验属于用户；换模型、换会话都不丢。
9. **不打断。** 更新不打断 Agent；关机就暂停，回来接着做；额度用完就停止。
10. **本地所有。** 没有账号体系；RawDesk 不运营云服务，中转用用户自己的服务器。
11. **不为某一行、某一工种特化。** 不做行业专用界面；编程是基础能力，但不围绕程序员工具设计。
12. **能力陈述必须真。** 对外说能做到的，必须做出来、验过。
13. **能力从业务反推，只做通用的。** 每样实现都必须是业务反推出来需要的通用能力；不为某个业务、外部平台或软件做架构级适配，通用能力做到头部水平即可。专门做法交给 Agent 的脚本、Skill 或插件。

## 5. Business Model

Not Applicable — 完全免费开源，以后也不收费。

## 6. Market & Competitive Reality

Not Applicable — 不做开放市场定价和获客决策。已知事实：老板的企业订单用现有 RawDesk（基于 Orca）跑通了这套工作模式。

## 7. Capability Map

| 能力 | Classification | Horizon | Architecture-Shaping |
|---|---|---|---|
| 组织：自带一套组织预设（默认 世界/RAW → 业务/Leader → 部门/PM → Worker），岗位和职责可自由规定；分层让每个 AI 的上下文干净 | Core | Current | Yes |
| 自己运转：定时醒来、不停自我循环、Hook 触发 | Core | Current | Yes |
| 协作：引擎底子扎实，支持 Agent 之间多种多样的交互（如圆桌会议、群聊、派活、打回返工、循环，只是例子，同一套底层） | Core | Current | Yes |
| 掌控：每个 Agent 的工作全程透明，可进入任意 Agent 聊天界面随时打断与纠偏 | Core | Current | Yes |
| 物种：原生接入多家 Agent，换模型不换岗位 | Core | Current（A/O/G 三家） | Yes |
| 记忆：默认全量保留、随时召回、归用户所有，支持老板纠错与按业务彻底销毁 | Core | Current | Yes |
| 唤醒：通用定时唤醒与外部事件唤醒（如 GitHub issue、webhook 等） | Core | Current | Yes |
| 本能：岗位 Skill、岗位记忆、SOP 持续沉淀 | Core | Near | Yes |
| 永动：Agent 自主行动、全程透明、老板随时纠偏，纠偏沉淀为训练数据反哺进化 | Core | Future | Yes |
| 多机协作：局域网里几台电脑上的 Agent 互相协作、跨机读写文件夹（Current，Atom-40）；一个 RAW 入口调度多台电脑和服务器上的全部 Agent（服务器和跨地区为 Future） | Core | Current（局域网）/ Future | Yes |
| 浏览器：内置 AI-Native Agent 浏览器（含拟人操作），支持数据分析、SEO、流量分析与网上运营 | Core | Current | Yes |
| AI 写代码：Vibe Coding、GitHub 工作流 | Supporting | Current | Yes |
| 插件（高开放度扩展：支持新 Agent、岗位层级预设、底层工具，以及界面功能页面与卡片） | Supporting | Near | Yes |
| 聊天入口：老板通过聊天界面和 RAW 说话 | Core | Current | Yes |
| 手机端 App：出门在外经用户自己的服务器直连电脑掌控世界（暂不做网页端） | Expansion | Future | Yes |
| 云端：用户自己的服务器 24 小时运行；多地区 Agent 经用户自己的服务器串联 | Expansion | Future | Yes |

## 8. Ideal Product State

**三年后的一天：老板只通过 RAW 一个入口，给自己所有机器上的所有 Agent 下指令。** 例如家里 5 台电脑上有 500 个 Agent，另有服务器上 24 小时运行的 Personal Agent，全部由 RAW 统一调度。这支队伍什么都能做：电商、视频、软件开发。

能力的量级参照（老板原话举例）：
- 一套系统能承接一个 100 万的企业定制化项目；
- 一天能产出 50 条视频；
- 能自己用浏览器分析跨境电商数据、独立站的 SEO 和流量。

云端在这个形态里的位置：在用户租的服务器上让世界 24 小时运转；分布在多个地区的项目，它们的 Agent 通过用户自己的服务器串联在一起协作。RawDesk 不提供、不运营任何云服务。

## 9. Current Minimum Complete Outcome

**Outcome**：在局域网里老板的几台电脑上，Agent 世界真实跑成三件事：

1. **独立做成一个网站**：从 0 到 1，自己写代码、做 SEO、做运营，根据反馈持续迭代，直到网站日活达到 5000。
2. **独立完成一个 50 万的企业订单**：订单可能是实体行业的，也可能是软件定制、系统定制、AI 嵌入工具定制等。
3. **自己迭代 RawDesk**：对 GitHub 上的 issue 做出准确判断，并据此准确地改进平台本身。

**Primary Actors**：老板；RAW 及其下属的 Claude Code、Codex、agy 三家 Agent。

**Core Journey**：老板在聊天界面把事情交给 RAW → Agent 之间用各种方式协作（派活、讨论、打回返工）→ 缺材料时向老板要 → Agent 自己做到达标 → 老板对外交付；不可逆的操作等老板批准。

**Must-Have Capabilities**：Requirement-1 到 Requirement-9。Requirement-1 里的本地模型与 LoRA 放到首版发布以后，见第 14 节。

**Required Product Rules / Failure Semantics**：
- 只给 Agent 手脚，不定规则：平台不定义流程和达标标准（Rule 1）。
- 预算到 100% 停止新派单，正在跑的不杀（Atom-3）。
- 不可逆的操作一律等老板批准，包括合并 RawDesk 的主分支（Atom-5）。
- 电脑关机或断网，工作暂停，回来后接着做（Atom-24）。
- 换模型、换会话，岗位和记忆都不丢（Rule 8）。

**Visible Result**：老板在聊天界面看到三件事的进展和结果；每个 Agent 在做什么都看得见，也可以随时接管。

**Completion Boundary**：正式生产使用，不是演示；第一阶段的范围就是跑成这三件事需要的全部东西（Atom-39），在局域网里的几台电脑上（Atom-40）。第一阶段的工程验收不等三件事全部做成，见第 12 节。

**Explicitly Not Current**：见第 14 节。

## 10. Candidate Requirements

```text
Requirement-1 引擎核心
Requirement: 原生接入 Claude Code、Codex、agy（全部走本机订阅账号，经官方 SDK / ACP 接口连接）；岗位和担任岗位的 Agent 分开，随时自由切换模型/Harness/Agent（任务做到一半也能切并接着干），换 Agent 时只有一个开关「是否携带上下文」：携带即无感交接，不携带即带摘要的新会话；清空上下文单独放在上下文管理里；支持动态拉起大量并行 Worker；提供通用定时与外部事件唤醒原语（如 GitHub 新 issue）；能连续运行几个月，重启后接着做。
Product Rationale: 三件事都要持续几周到几个月。
Related Outcome / Rule: Outcome 1–3；Rule 8
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-2 Agent 之间的协作方式
Requirement: 同一套扎实的底层，支持 Agent 之间多种多样的交互形式（圆桌会议、群聊、派活、打回返工、循环等只是例子，不逐个做成功能）；是否达标由 Agent 判断。
Product Rationale: 大项目要多个 Agent 配合完成，配合方式由 Agent 自己选。
Related Outcome / Rule: Outcome 1–3；Rule 1
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-3 岗位预设
Requirement: 自带一套岗位预设（默认 RAW → Leader → PM → Worker）；岗位和职责可自由规定；每个岗位可以挂 Skill 和系统提示词。最上面的 RAW 岗位自带一份模板，照贾维斯定位的几样（贴身管家口吻、站在老板身边、也管私事）做成老板可开关的提示词段落和 Skill（Atom-126）。
Product Rationale: 想让 Agent 按某种方式做事，靠 Skill 和系统提示词，不靠平台规定。
Related Outcome / Rule: Outcome 1–3；Rule 1
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-4 聊天入口
Requirement: 老板在聊天界面和 RAW 说话；Agent 能通过它向老板要材料、汇报结果。暂不做原生语音输入，但必须原生支持拖拽文件、预览图片/视频/PDF 等多模态成果，以及直接渲染动画演示、HTML 等交互式小组件。界面新写，可参考现有 RawDesk 的风格和实现方式。
Product Rationale: 老板只出现在两头：交代事情和补材料。
Related Outcome / Rule: Core Product Loop
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-5 玻璃工位
Requirement: 通过架构图第一眼定位全局运行中的 AI（含动态拉起的并行 Worker），每个 Agent 的工作全程透明，老板可进入任意 Agent 的聊天界面随时打断与纠偏（不做终端接管）。
Product Rationale: 老板不伸手时世界自己运转，伸手时随时能进入任意岗位打断纠偏。
Related Outcome / Rule: 掌控
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-6 记忆
Requirement: 默认全量保留、随时召回、归用户所有，换模型后仍在；同时支持老板纠错以及在记错或客户结项时彻底物理销毁指定记忆或整块业务数据。
Product Rationale: 网站运营和订单都要跨几个月记住来龙去脉。
Related Outcome / Rule: Rule 8
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-7 浏览器
Requirement: RawDesk 内置 AI-Native Agent 浏览器（支持拟人操作），每个岗位与 Worker 拥有独立浏览器实例，且 Cookie/登录态可跨岗位与 Worker 复用（如 Worker 复用 PM 的 Cookie）并支持从外部导入，供 Agent 独立做数据分析、SEO、流量分析和网上运营。
Product Rationale: 网站运营离不开防风控、可深度操控且可随时让老板介入登录的内置浏览器。
Related Outcome / Rule: Outcome 1
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-8 三个物理刹车
Requirement: 预算分业务和全局两级，也可按不同账号设置，任意一级用满就不让跑并在平台系统层级拦截派送；私人偏好与业务凭据隔离；不可逆操作等人批准。
Product Rationale: 三件事都会花钱、对外发布、改主分支。
Related Outcome / Rule: Rule 3
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-9 AI 写代码与 GitHub
Requirement: Agent 能写代码、用 GitHub 的工作方式（issue、分支、合并请求），并提供 Git Worktree 等基础代码并行原语，支持多个 Worker 同时安全修改同一代码仓库。
Product Rationale: 网站和自我迭代都要写代码；自我迭代要读 issue。
Related Outcome / Rule: Outcome 1、3；Rule 11
Horizon: Current
Product Priority: Must Together
Architecture-Shaping: Yes

Requirement-10 插件
Requirement: 高开放度 Harness 级插件体系：支持扩展新 Agent 对接、Skill 与岗位模板、岗位层级预设、底层工具，也允许插件在界面上新增自己的功能页面与卡片。
Horizon: Near
Architecture-Shaping: Yes

Requirement-11 本能沉淀
Requirement: 岗位记忆和 SOP 自动沉淀，下次做得更好。
Horizon: Near
Architecture-Shaping: Yes

Requirement-12 永动
Requirement: Agent 自主行动、全程透明、老板随时纠偏，每次纠偏作为训练数据留存，并用整个世界运行数据反哺决策与进化。
Horizon: Future
Architecture-Shaping: Yes

Requirement-13 多机统一调度
Requirement: 一个 RAW 入口调度多台电脑和服务器上的全部 Agent；某台机器离线时它的工作暂停且本机数据暂不可查；在线机器间 Agent 可像操作本机目录一样浏览、读取、写入另一台机器的文件夹。一台机器可以只作为执行机贡献 Agent 的运行能力，不承担世界的存储和计算；执行机可以是局域网低配电脑或用户自己的云服务器；局域网低配电脑首版要有，调度在施工前几个 Stage 实现，云服务器执行机放到首版发布以后（Atom-125）。
Horizon: Future
Architecture-Shaping: Yes

Requirement-14 云端
Requirement: 用户自己的服务器上 24 小时运转；多地区 Agent 经用户自己的服务器串联。RawDesk 不运营云服务。
Horizon: Future
Architecture-Shaping: Yes

Requirement-15 手机端 App
Requirement: 老板出门在外通过手机 App 连接自己电脑掌控世界（暂不做网页端）；RawDesk 只开放连接接口，不提供中转服务，由用户自己的服务器接入。
Horizon: Future
Architecture-Shaping: Yes

Requirement-16 旧 RawDesk 的功能
Requirement: 旧 RawDesk 中老板标了「要」的功能，从零重写搬过来；逐条见旧 RawDesk 功能清单（Git 提交 3902df4 的 `research/架构输入/旧RawDesk功能清单.md`），承接位置见[架构总览](../architecture/README.md#旧-rawdesk-公司功能的承接位置)。
Product Rationale: 旧数据不搬，旧功能就是需求（Atom-78）。
Horizon: Current（清单里标「以后」的除外）
Product Priority: 待和 Requirement-1～9 一起排
Architecture-Shaping: Yes
```

## 11. Product Evolution & Architecture-Shaping Considerations

- 引擎必须能连续运行数年、持续迭代、支持插件，并为将来的云端能力留位置。
- 顶层对象模型以「世界」为独立实体。当前阶段默认「一台电脑就是一个世界」，老板经营多个世界时就用多台电脑，配对设备间支持跨世界协作（Atom-94、Atom-102）。世界编号和设备编号分开生成，核心对象同时带「公司 + 设备」归属，数据和协议不把一个世界绑死在一台设备上；后期打开单机多世界、按「平等联邦 → 可选总入口」演进到多设备多世界管理时，不改已有数据和地址，本机与跨世界共用统一寻址（Atom-44、Atom-103）。业务按逻辑聚合多个独立文件夹（业务文件夹 + 各部门独立文件夹），平台不做程序化目录隔离，想让 Agent 别读什么用提示词告诉它（Atom-54）。
- 将来要从一台电脑扩到多台电脑加服务器，由一个 RAW 入口统一调度（Requirement-13、14）。每台机器各自持有本机数据（离线则暂不可查，不做跨机离线同步复制，Atom-24），但在线机器间的 Agent 需要能像操作本机目录一样跨机读写另一台机器的文件夹（Atom-49），因此文件夹/工作区引用必须自带机器归属抽象。
- 将来会有手机端 App 通过用户自己的服务器直连电脑（暂不做网页端，Requirement-15、Atom-48），引擎的所有控制、聊天、打断与审批能力必须通过独立、可远程接入的契约暴露，不绑死在桌面界面内部。
- 将来插件不仅要能提供新的 Agent 对接、岗位层级预设和工具，还要支持在界面上添加自己的功能页面与卡片（Requirement-10、Atom-72），因此前后端都必须预留高开放度扩展点，「三家 Agent」「默认四级岗位」都不能是唯一选项。
- 任意运行中的 Agent 都必须支持老板进入其聊天界面随时打断与纠偏（Atom-26、Atom-41），且不做终端接管。
- 老板的每一次纠偏都是未来「永动自我进化」的核心训练数据（Atom-42、Atom-43）；用纠偏数据模拟老板的思考过程与说话语气先落在 RAW 岗位上，放到首版发布以后做，其他岗位以后再拓展，数据量足够后可跨业务复用（Atom-46）。底座从第一阶段就必须把「Agent 行动轨迹」与「老板纠偏」作为可追溯、可配对的长期资产保留，而不是当成普通聊天流水丢弃。
- 资产分层必须从底层区分「可脱敏导出的蓝图（岗位结构、职责、SOP、Skill）」与「私密运行资产（业务记忆、客户资料、凭据）」，确保数据、单岗位信息、脱敏世界模板全部可导出（Atom-47）。
- 模型接入以本机订阅账号 + 官方 SDK / ACP 为主路径（Atom-2），且支持可选的同厂商多账号和额度用完自动换号（Atom-86），agy 共享本机登录（Atom-118），同时在统一适配层下原生支持本地开源模型 + 挂载多版本自训 LoRA 权重（Atom-85）；预算刹车支持按不同账号设限并在平台派送层做系统级硬拦截（Atom-3、Atom-65）。
- 平台原生「感官与手」执行原语包含：内置 AI-Native Agent 浏览器（含拟人操作、每 Worker 独立实例、Cookie 可复用与外部导入，Atom-50、Atom-75）、原生桌面操控 Computer Use（Atom-87）、文件系统与 Git Worktree（Atom-77）、以及定时/自循环/外部事件 Hook 三种唤醒（Atom-51）。
- 引擎的 Agent 间通信必须按通用多方交互底座设计，不能写死成单向树状派活，确保未来可自由承载圆桌、群聊、返工循环等任意交互形式（Atom-38、Atom-76）；多 Worker 并行改代码需原生支持 Git Worktree 等基础开发原语（Atom-77）。
- 并发规模的核心增长点不是数百个静态固定岗位，而是模型动态拉起的大量透明并行 Worker（把黑盒 Sub-Agent 变成透明 Worker，Atom-10、Atom-67）；引擎不写死防空转、防死循环或自动换新规则（Atom-31），而是提供任务中途跨模型/跨 Harness 自由热切换（换 Agent 时选携带上下文的无感交接或带摘要的新会话，清空上下文单独管理，Atom-70）以及定时、自循环、外部事件 Hook 三种唤醒原语（Atom-51）；消息送达坚持老板与 Agent 统一打断的极简逻辑（Atom-92），且 Worker 与派它的岗位运行态解耦、那个岗位暂停或换人时成果照常交回它堆放等收货（Atom-93）。
- 记忆默认全量保留且归用户所有，由 Agent 主动调用工具查询（Atom-61），同时存储结构必须支持老板彻底物理清除错误记忆或结项客户数据（Atom-73），不能做成无法按业务销毁的单一不可变账本。
- 聊天与消息协议必须原生承载多模态文件/预览（图片、视频、PDF）以及沙箱化交互式 HTML/动画渲染块（Atom-79）；自我更新与对齐产物（如 MB 级 LoRA 权重）必须多版本留存防变砖，且系统内一切资产均可全量导出供重装/换机恢复（Atom-80）。旧版 RawDesk 数据彻底不迁，新系统从零独立（Atom-78）。
- 未来在用户自备无界面服务器 24 小时运行时的内置浏览器落地方案，归架构侧在满足「内置 AI-Native 浏览器 + 24 小时服务器运转」的前提下设计，无需老板预先决策 Linux 技术细节。

## 12. Product Acceptance Intent

- **工程验收**：用能重复跑的代表性场景分批验收。场景覆盖交办、跨机协作、交付，以及额度用完、断线恢复、老板批准与驳回。
- **业务验证**：第 9 节的三件事作为真实业务继续跑，不卡工程验收：网站日活到 5000，订单真的交付，平台真的被 Agent 改进。（2026-12-01 老板选定，原为「三件事真实发生才算验收」。）
- 过程中的每一步做没做完、合不合格，由 Agent 自己判断，平台不另设验收规则。

## 13. Open Product Questions

不阻塞交接，可以在架构阶段需要时再定：
- 宣传片尾「基于 Stably AI 的 Orca 构建」怎么处理（新仓库已定：沿用原名、旧仓库归档、MIT）。
- 本地 3B～7B 模仿老板的小模型和 RAW 岗位怎么配合（Atom-114），架构阶段再定。

## 14. Handoff to Architecture

> 状态：可以交接（2026-12-01）。老板确认现有文档就是全量版本，架构文档写全量目标形态，不分期；拆阶段在施工时做（Atom-115）。13 条底线原则见第 4 节和 [引擎原则](引擎原则.md)；手脚清单和逐项建议已全部并入 `docs/architecture/`。

```text
Audience: External（完全免费；引擎和 CLI 以 MIT 开源，桌面端闭源）

Current Minimum Complete Outcome: 第 9 节

Current Requirements:
- Requirement-1 到 Requirement-9

Product Priority / Relationships:
- Requirement-1 到 9：Must Together，缺一项三件事都跑不成。
- 三件事（Atom-33、34、35）彼此独立，各自成立。

Relevant Product Atoms:
- Requirement-1 → Atom-1, 2, 10, 24, 39, 40, 51, 66, 70, 74, 80, 85, 86, 87, 93, 100
- Requirement-2 → Atom-29, 30, 31, 32, 38, 67, 76, 92
- Requirement-3 → Atom-9, 13, 31, 37, 44, 45, 52, 53, 54, 55, 63, 88, 94, 96
- Requirement-4 → Atom-28, 29, 36, 64, 79, 95
- Requirement-5 → Atom-10, 11, 26, 41, 56, 57, 58, 59, 60, 71
- Requirement-6 → Atom-7, 12, 43, 45, 46, 61, 73, 97, 98
- Requirement-7 → Atom-20, 50, 75
- Requirement-8 → Atom-3, 4, 5, 62, 65, 69, 99, 104
- Requirement-9 → Atom-15, 16, 35, 77
- Requirement-10（Near，Architecture-Shaping）→ Atom-27, 37, 47, 72, 84
- Requirement-12（Future，Architecture-Shaping）→ Atom-14, 42, 43, 46, 80, 85
- Requirement-13（局域网多机协作与局域网低配执行机为 Current，云服务器执行机及其余 Future；Architecture-Shaping）→ Atom-17, 18, 24, 40, 49, 90, 91, 102, 103, 125
- Requirement-15（Future，Architecture-Shaping）→ Atom-25, 48
- Requirement-16（旧 RawDesk 功能清单）→ Atom-78, 81, 82, 83, 84
- 全局 → Atom-6, 8, 23, 27, 31, 33, 34, 35, 44, 47, 68, 69, 78, 101, 105, 106, 107, 113, 115
- 2026-12-01 后补：Requirement-1 → Atom-100, 112；Requirement-2 → Atom-109；Requirement-8 → Atom-99, 108；Requirement-12 → Atom-114；Requirement-16 → Atom-110, 111

Explicitly Not Current:
- 服务器 24 小时运行、经云端多地区串联（Requirement-14）；局域网多机协作已改为 Current（Atom-40）
- 云服务器执行机（Atom-125 的云服务器部分），首版发布以后做（2026-12-03 老板定）
- 本地模型与 LoRA，包括 RAW 的本地顾问和岗位换用本地模型（Atom-85、114，以及 Atom-46 的模拟老板），首版发布以后做（2026-12-03 老板定）；纠偏数据从第一阶段起照常留存
- 手机端 App（Requirement-15，Future）；网页端暂不做
- 原生语音输入（Atom-79，暂不做）
- 旧版 RawDesk 数据迁移（Atom-78，独立不迁）
- 插件，包括别人提供的岗位层级预设（Requirement-10，Near）
- 岗位记忆和 SOP 自动沉淀（Requirement-11，Near）
- 永动自动进化与训练闭环（Requirement-12，Future；但行动与纠偏数据的留存结构从第一阶段即塑形架构）
- 终端接管（Atom-26，Confirmed 不做）
- 账号体系、多人协作（永不做）

Architecture-Shaping Future: 第 11 节

Open Product Questions: 第 13 节，均不阻塞
```
