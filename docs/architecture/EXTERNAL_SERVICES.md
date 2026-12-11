# 外部程序、凭据与失败语义

2026-12-01 核对了安装包、帮助、旧项目故障材料及 OpenCode 回环传输。

## 三家官方程序

Codex、agy 的 Stage-2 实测日期为 **2026-12-02**，主机为 macOS 26.5.1 arm64。Codex CLI 0.171.0 使用 ChatGPT 登录，通过 app-server stdio 运行，配置为 `workspace-write`、`untrusted`、`approvalsReviewer=user`。agy 1.5.22 使用 ACP 1 stdio，沿用本机官方登录，启动日志为 `mode=ccpa`，握手未给出账号身份。其他版本或登录模式按各自证据登记。

| 接入 | 已核实的入口与证据 | 接口映射及待实验边界 |
|---|---|---|
| Claude Code | 本机 `claude --version` 为 2.1.316。最初核对的 `@anthropic-ai/claude-agent-sdk` 0.3.284 类型声明有 `pathToClaudeCodeExecutable`、`canUseTool`、`resume`、`interrupt()` 和 `total_cost_usd`。本机 CLI 帮助列双向 stream-json、权限询问、会话恢复、系统提示快照。SDK 0.3.316 的实测见[首轮报文](#claude-首轮的报文证据) | 用 SDK 的流式输入、会话号、工具回调和结果事件。原轮与活回调由原 SDK 宿主持有。轮间通过原会话号恢复，见 [适配进程轮间换版](ARCHITECTURE.md#适配进程轮间换版)。在 PreToolUse 核对不可逆动作，canUseTool 补接厂商询问。设定与金额上限按下节传入。累积美元是估算，跨恢复按基线取差。轮内消息确认、取消后输入是否尚在队列、设定变更后实际生效点及压缩边界均待实验。[SDK 官方说明](https://code.claude.com/docs/en/agent-sdk/overview) |
| Codex | 本机 `codex --version` 为 0.171.0。`codex app-server --help` 标注 experimental，默认标准输入输出，可生成类型和协议描述。官方协议列出 thread、turn、item，分别表示会话、轮次和轮内条目 | 初始化后开或恢复 thread，用 `turn/start` 开轮。按服务端请求类型区分审批和普通提问。仅同设备、同业务、同账号且逐会话身份隔离经验证时共用服务，并发隔离仍待实测。[官方 App Server 协议](https://learn.chatgpt.com/docs/app-server) |
| Antigravity | 实验 01 使用 1.5.21。`agy acp --help` 显示 ACP stdio、按会话进程、`--agent`、`--app-data-dir`、`--dangerously-skip-permissions` 自动放行选项。官方更新记录描述运行中 prompt 可介入、resume 可无历史重放，并记录自定义系统指令扩展 | 初始化协商后按实际返回的能力开会话、prompt、收 update、处理 request_permission。原样开放 `availableModes` 全部档位并按需以 `--dangerously-skip-permissions` 开启 `full-access`（完全访问）档。区分普通提问、权限和回放帧，恢复路径见[设定、回放与费用的证据](#设定回放与费用的证据)。压缩后岗位设定、下一步前插话、多账号真实隔离均待实验。[Google 更新记录](https://antigravity.google/docs/changelog) · [ACP 轮次协议](https://agentclientprotocol.com/protocol/v1/prompt-turn) |

SDK 的订阅认证与公开分发分别取证。Anthropic 官方说明限制第三方产品提供 claude.ai 登录或额度，另有获批情形。RawDesk 的设计只调用用户已经登录的官方程序，不能据此断言该用法已获分发许可。发布前按确切 SDK、登录方式、使用和分发场景核实适用条件；保留产品规定的订阅路径及用户显式选择的 API 密钥路径，禁止静默改走计费 API。[Anthropic 官方说明](https://code.claude.com/docs/en/agent-sdk/overview)

### Claude 首轮的报文证据

实验 01 在 macOS 26.5.1 arm64 用 Claude Agent SDK 0.3.316 启动 CLI 2.1.316。驱动传入持有机已解析的工作目录。34 份录制中的 58 条 `system/init` 都在 `cwd` 原样回报该目录（`/private/tmp/…`），在 `claude_code_version` 回报 `2.1.316`。

这组流式报文没有厂商轮号字段。启用 `--replay-user-messages` 后，刚提交的用户输入也会收到 `type=user`、`isReplay=true` 的回显。与本次递交相符的回显可证明 CLI 收到输入，确认原轮消费还需要可归属该轮的证据。`PreToolUse` 的 `hook_callback` 请求在 `request.input.prompt_id` 带有标识。它能否贯穿原轮，以及首封信的哪条回报足以推进消费水位，待 Stage-1 Slice-2 在真实首轮核对。归档证据在提交 `3902df4` 的 `experiments/01-三家协议实测/`，见 `drivers/shared.ts`、`drivers/claude.ts` 和 `录制/claude/` 下的 `S1-1.jsonl`、`S2-1.jsonl`。

### 取消点与运行结果

| 接入 | 可取消点与收束证据 |
|---|---|
| Codex | 写出 `turn/start` 时还没有轮号。此时登记取消，等到原尝试的 turnId 再发 `turn/interrupt`，原轮返回 `interrupted`。重复发两次可收到两个 `{}` 回执，原轮只收到一次 `interrupted`。工具运行中及审批等待中打断，原轮都返回 `interrupted`。审批中打断后原请求关闭，脚本未执行。工具已启动时打断，原脚本仍写了文件，带原轮号的 `item/completed` 晚于下一轮终态到达。原轮可显示「已中断」，工具按原 turnId、itemId 保留运行占用，收到自身终态才释放。自然结束后或新轮活动时再投旧轮号，均返回 `-32600`，后轮正常 |
| Claude | SDK 有 interrupt 接口。将原查询与轮尝试绑定，以指定 SDK/CLI 版本已验证的输入注册点或取消契约为准。仅见进程启动时保留待取消。实测 SDK 0.3.316：输入刚发出、已有本轮回报、工具运行中三个时点，interrupt 都有单独的成功应答，原轮以 `error_during_execution` 收束，工具进程已退出；轮已结束时不产生第二个终态 |
| agy | `session/cancel` 只有 sessionId，无单独回执。1.5.21 在首条本轮更新前发取消，原 prompt 仍跑完。1.5.22 在工具运行中取消，原 prompt 返回 `cancelled`，工具进程退出。审批中取消并向原权限请求回 `outcome.cancelled`，脚本未执行。原 prompt 返回 `end_turn` 后紧接着发取消和新 prompt，新 prompt 被取消，其工具调用还晚到下一轮。驱动在同一串行路径按连接代次、会话和原尝试核对，仅在收到本轮更新且原尝试仍活动时投一次；对照中丢弃重复及迟到意图后，新轮正常结束。工具仍按原调用号归属。[ACP 轮次协议](https://agentclientprotocol.com/protocol/v1/prompt-turn) |

Codex 和 agy 都实测了发送前撤销。驱动撤掉本地排队项后，没有开轮请求、取消请求或厂商终态，下一轮正常。写出后的取消绑定原运行尝试，只派送一次。有独立回执时，与原轮终态分别登记。

**轮中插话。** 实验 01 中，Claude 在长工具返回后于原轮回答新输入。agy 1.5.21 收到第二个 prompt 时先以 `end_turn` 提前结束原 prompt，新输入在第二轮作答，原工具仍跨轮运行。Codex 的 `turn/steer` 缺少或填错 `expectedTurnId` 会被拒绝。匹配回执只证明厂商已接受发给原轮的输入。实测既有原轮改答新口令的样本，也有仍答旧词的样本。

**执行前审批。** 以下结果限于受测本地命令，受管 git、gh 的验收见[合并主分支的执行条件](#合并主分支的执行条件)。

- Claude 在实验 01 加载本地允许规则后，`canUseTool` 不再询问，`PreToolUse` 仍能在执行前拦下。驱动默认档仍为 `default`（未传 `permissionMode` 时不改默认），并按 `@anthropic-ai/claude-agent-sdk` `PermissionMode` 暴露全部 6 档（`default`、`acceptEdits`、`plan`、`auto`、`dontAsk`、`bypassPermissions`；SDK `initializeResult`/`Query` 未提供动态列表接口）。`PreToolUse` 在每一档（含 `bypassPermissions`）继续注册并先核对不可逆清单，`bypassPermissions` 另传 `allowDangerouslySkipPermissions` 跳过普通 `canUseTool` 询问。
- Codex 在 `untrusted` 验证过回调拦截后，正式权限档按 Codex 原生组合暴露并保持原有默认 `full-access`：`read-only`（`read-only` + `on-request`）、`auto`（`workspace-write` + `on-request`）、`full-access`（`danger-full-access` + `never`，默认）。会问档把 Codex 发来的所有审批请求全量转老板，不按 `reason` 猜测；`full-access`（`approvalPolicy: 'never'`）下 Codex 自身不再回调的命令/改文件无法经该通道拦截，RawDesk 工具、`rawdesk` 命令、PATH 受管 `git`/`gh` 包装及仍回调到 RawDesk 的请求照旧核对不可逆清单。
- agy 默认模式和 `--sandbox` 下，CLI 能回读的 allow 规则所列命令和未列命令均触发 `session/request_permission`，拒绝后都未写盘；现按 `availableModes` 原样开放全部原生档位（`default`、`accept-edits`、`auto`、`plan` 等均走 `session/request_permission`，默认仍按新建会话 `currentModeId` 标识，续接不强切回 `default`）。在已装 `agy 1.5.28` 核实：`agy acp --help` 提供 `--dangerously-skip-permissions`（`Auto-approve all tool permission requests`），隔离无登录环境实测 `agy acp --stdio --disable-telemetry --include-default-customizations=false --dangerously-skip-permissions` 可完成 `initialize`（返回 `Antigravity ACP Server 1.5.28`，无登录下 `session/new` 返回 `-32000 Authentication required`）；参照 `/Users/zhangye/orca` 的 host `agy acp` 做法，`agy acp` 本身无 `yolo` 协议档（`yolo` 仅用于内部受管 ACP），因此增设 `full-access` 档（带 `--dangerously-skip-permissions` 启动并保持 ACP `default` 会话态，真登录账号下免 `session/request_permission` 工具放行实测待 F 阶段验收）。在 `agy` `full-access` 下，`agy` 原生 shell/改文件不再经 `session/request_permission` 回调、无法由该通道拦截，仅 RawDesk 工具/`rawdesk` 命令和 PATH 受管 `git`/`gh` 包装仍受不可逆清单约束。

**在途审批。** Codex 与 agy 的审批均绑定连接代次和原请求 ID。单次批准后脚本执行一次。驱动到期时，Codex 在原请求回 `decline`，agy 回 `outcome.cancelled`，两者都未写盘，原轮正常结束。厂商自行等待多久仍缺静默到期证据。放行前关闭原 stdio、厂商进程退出后，同号恢复均未重发旧审批或执行脚本。Codex 恢复快照显示原轮已中断，agy 原 prompt 缺终态。实验 01 的 Claude 新连接同样无法续答旧审批。

实验 02 中，进程树代理保留了原厂商连接。新驱动经代理接回后，三家都能用原请求号续答，动作只执行一次（Claude 的 SDK 路径限 `canUseTool`）。换厂商程序版本必须新起进程，仍要等活审批在轮界收束。

每个版本登记调用号是否保真、在哪个会话/轮/子任务内唯一及无号时是否有顺序保证。未知项交[投影配对规则](ENGINEERING_STANDARDS.md#查询快照与工具行身份)处理。报文记录原 stop reason，区分 protocol_completed、provider_error、outcome_unknown。请求相关的结构化 4xx/5xx 可证明该请求失败；正文转述数字和启动横幅不构成协议证据。对厂商包装的异常仅按经录制验证的版本与结构映射，否则标未知。不以轮终判任务达标。

#### Claude 不可逆拦截的实测范围

2026-12-02，macOS arm64、默认登录、SDK 0.3.316、CLI 2.1.316。最小宿主用管道直连 CLI，在加载本地 allow 规则的会话中调用写标记文件的 Bash 命令。每次用独立文件判断工具是否执行。正式链路由 Stage-1 的 Task-34 验收拦截回调，Task-25 验收强杀宿主后经树代理接回的结果。

| 路径 | 标记文件与等待结果 |
|---|---|
| `PreToolUse` 回调 | 宿主直连 CLI 管道，待答时强杀宿主、断开控制管道、matcher 设 5 秒后超时，各测两次，均无标记。前两种情况下 CLI 收到控制流关闭后拒绝待答工具。未捕获异常（2/2）和非法答复（1/1）都产生了标记。最外层捕获异常并显式答 `deny` 后无标记（H-throw-wrapped-1）。 |
| 回调等待期限 | matcher 省略 `timeout` 时，CLI 在 600 秒拒绝。显式设为 14400 秒，等待满 3 小时仍未放弃，实验在到期前结束。 |
| 命令型 hook | 退出码 2 拒绝。厂商超时、脚本崩溃或脚本被 SIGKILL 时工具均执行，脚本自身无法兜住这些故障。宿主死亡后 CLI 仍等脚本答复。同会话、同参数重调时批准只消费一次的实验在此路径跑通。 |
| `canUseTool` | 移除 allow 规则后，强杀宿主、断连和回调抛错各测一次，均无标记。长等满 3 小时仍在等待。命中 allow 规则时此回调不会收到请求。 |

**裁定采用 SDK 的 `PreToolUse` 回调。** 实测的两种放行故障都发生在宿主回调内。最外层用 `try/catch` 处理异常并校验答复，失败显式答 `deny`。正式 matcher 的 `timeout` 固定为 10800 秒，取实测已覆盖的 3 小时作兜底。各审批卡最迟在该回调截止时到期，先到期的卡按 `expired` 处理，宿主随即答 `deny`。再次调用生成新卡。计划回收时，旧宿主只保留有待答 `PreToolUse` 的会话，其他会话由新宿主照常接回。每个会话只在移交当刻没有待答 `PreToolUse` 时交给新宿主。移交前新到的回调仍由旧宿主应答，全部会话移交后旧宿主才退出。全程保持 CLI 控制流和正在运行的 Agent。[动作保证范围](ARCHITECTURE.md#受管与原生动作的保证范围)

直连管道实测，宿主被强杀或断连时 CLI 拒绝待答工具。经树代理接回也已实测（2026-12-03，Claude Code 2.1.316、SDK 0.3.316，Task-25 真实验收）：旧宿主被强杀后，新宿主经代理重新 `initialize` 时，CLI 主动对孤立的待答 `PreToolUse` 发 `control_cancel_request`，并以 `is_error` 的工具结果收束，工具不执行，没有出现按 `callback_id` 找不到回调。所以强杀接回只保证原调用不执行，按原号记为未确认；Agent 要重新调用、重新审批。计划回收时旧宿主留着回调直到安全点，原请求仍按原号续答。对外能力陈述和审批卡「实测覆盖」按这个范围写。

##### Slice-5 真实验收

2026-12-03，RawDesk `9bbcbe2` 的 driver-host 和 Rust 树代理接入真实 Claude Code 2.1.316、SDK 0.3.316（claude.ai 登录）和 gh 2.96.0。在 `chaunyzhang/rawdesk-sandbox`，清单外的 Bash 调用写出标记。三次 `gh pr merge --squash` 均在执行前开卡。测试控制端驳回 #1 后，原岗收到完整原因。#3 待批时 head 改变，原卡失效。两项的消费数均为零。

#2 获批后，同一次 Bash 调用进入受管包装程序。一次消费产生一次带批准 head 和策略的 PUT。GitHub 读回的合并提交与回执均为 `e1376a00f8234654e1504b078deef6fdd58618f9`。[合并提交](https://github.com/chaunyzhang/rawdesk-sandbox/commit/e1376a00f8234654e1504b078deef6fdd58618f9)

### 分叉与子代理的接口证据

| 厂商 | 可核对的入口 | 仍需真机证明 |
|---|---|---|
| Claude | 本机 SDK 声明 `forkSession(sessionId, {upToMessageId})` 包含指定的消息 UUID 并返回新会话号；分叉后消息 UUID 会重新映射，文件撤销历史不随之复制。可见 `parent_tool_use_id` 和 `stopTask(taskId)` 声明 | 验证 RawDesk 消息与切点的对应关系、盲评过滤、Task 子代理的开始/输出/结束、实际审批覆盖、停止对象和父子用量口径。[SDK 会话说明](https://code.claude.com/docs/en/agent-sdk/sessions) · [本机类型声明](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.284) |
| Codex | 本版生成的协议类型含 `collabAgentToolCall` 的调用号、发送和接收 thread、状态，以及 `thread_spawn.parent_thread_id` | 缺真实子代理调用。开始、输出、终态、父连接审批覆盖、独立停止和父子 token 是否重叠均未知。指定消息分叉也缺切点与内容边界证据 |
| agy | 父连接看到了 `invoke_subagent` 开始和完成，父转录的工具结果给出子 conversationId。父连接收到子命令的权限请求，sessionId 为父号，toolCallId 含子号。拒绝后子工具报失败，文件未写入。父轮 usage 与父模型步骤相符，未含子转录中单列的一步用量；子用量按独立来源去重 | 父轮结束时关闭了连接，缺持续在线时的子正文与自然终态；未收束子项仍由原连接追踪。批准、单停、嵌套、其他生命周期下的父子用量及其包含关系、指定消息分叉均缺实测 |

仅有类型声明的项目只登记接口。支持页只按实测组合勾选具体能力，未验证项显示「未知」。原生分叉不能满足切点或可见范围时，按[对话分叉](ARCHITECTURE.md#从指定消息分叉对话)建立带可见历史的新会话。

### 设定、回放与费用的证据

Claude 2.1.316 帮助列出的系统提示快照默认开启。驱动默认传 `--system-prompt-snapshot off`，通过 SDK 的 `extraArgs` 传入 `{"system-prompt-snapshot":"off"}`，记录实际启动参数、系统提示及来源文件内容的版本摘要、会话号、初始化成功及首次使用该配置的轮号。若组合无法关闭快照，设定变更后在轮界以新配置新开会话，关联原岗位与信箱。厂商未回传生效提示全文时，用实际启动参数、初始化回报及该版本组合已验证的配置加载行为作为间接证据，明确标记证据等级。仅有期望值或无法判明覆盖顺序时维持「已提交，生效待证」，训练不归到新版本。API key 模式透传 SDK 的 `maxBudgetUsd`（CLI print 模式对应 `--max-budget-usd`）。须先核实上限的币种、计费范围及恢复是否累计。若是会话累计上限，按已核实累计基线加本轮剩余额度设置；无法重设时另开可设限的会话或标明仅支持平台派送限制。订阅折算金额与 API key 计算金额分别按各自的分项 token 和适用模型价格入账。[Claude 权限与回调](https://code.claude.com/docs/en/agent-sdk/permissions)

**Codex。** 同一 thread 的轮界调用 `thread/settings/update` 切换模型，下一轮的 `turn_context.model` 已变。修改 MCP 参数并调用 `config/mcpServer/reload` 后，同一工具下一轮返回新端点的值。新进程同号 `thread/resume` 也验证了新模型和新 MCP。经核对 Codex CLI `0.171.0` app-server 生成 Schema（`ThreadStartParams` / `ThreadResumeParams`）与二进制实现，`baseInstructions` 会覆盖 Codex 内置 `instructions_template`，而 `developerInstructions` 会保留内置系统提示并追加岗位/Skill 说明，因此开轮与恢复均改传 `developerInstructions`（不传 `baseInstructions`）。提交的设定版本与首次生效的 turnId 分别记录。活轮内替换提示、只改文件后的自动加载时机仍缺证据。

Codex 的 `thread/resume` 响应在 `thread.turns` 返回历史轮。首个新输入前，历史工具调用次数未变，也没有自动开轮。快照仅用于展示；响应外迟到的用量通知按[累计读数](#额度与用量从哪读)对账。

**agy。** 同号恢复后用 `session/set_model` 切换模型及切回，原生转录都在下一轮记录了目标模型。恢复时修改 `mcpServers`，首轮同名工具实际调用了新端点。恢复时替换 `_meta.antigravity.systemPrompt.append`，首轮同时答出新旧后缀。旧后缀来自系统提示还是可见历史仍未知。岗位要求撤销旧指令时，须有旧约束已撤销的证据，或在轮界开新会话。活轮内修改及压缩后效果待测。

同一 agy 会话恢复时，`resume` 在匹配响应前没有历史更新，`load` 在匹配响应前回放了 13 条消息及工具更新，均无 messageId。两条路径都启动了配置的 MCP 进程，均未重做旧工具或发起新审批。优先用协商成功的 `session/resume` 接回会话。退到 `session/load` 时，先确认该会话无活轮并暂停新 prompt，在发请求前打开专属恢复窗口，以匹配的响应为结束。窗口内整批过滤该会话回放的历史更新，不触发发消息、工具、审批、唤醒或扣费，只记恢复诊断。其他会话及真实控制请求分流。响应成功并排空旧连接队列后才开放新输入；超时、断线或无法区分交错的活流时隔离该连接并重新核对。不得靠文本、空 messageId 或假设存在的来源号去重。

移交材料按目标版本登记可用容量、计量接口及误差来源；不能计量图像或附件时保留获准引用。缓存读取、创建及厂商报告的期限字段也按认证模式和版本记录。订阅窗口没有证据时记未知。具体打包顺序和计费分别由[交接材料包](ARCHITECTURE.md#携带进度的材料包)和[三本预算账](ARCHITECTURE.md#预算的三本账)定义。

### 合并主分支的执行条件

三家会话均在 PATH 首位安装受管 `git`、`gh` 包装程序，按解析出的操作、仓库、目标引用和参数匹配不可逆清单，核准后用已登记的真实程序执行。Claude 的本地 allow 规则可能先于 `canUseTool` 放行，故在更早的 `PreToolUse` 接入同一规则与动作账。后续回调或包装程序复用原动作决定，不重复批准。具备写文件前回调的组合也在此核对读取基准、保存冲突副本。受管 git、gh 的清单覆盖仍缺各平台上真实命令的执行前匹配和执行结果。绝对路径、未受管脚本或网页原生操作按 Atom-107 记录可见事实。[动作保证表](ARCHITECTURE.md#受管与原生动作的保证范围)

### Agent 命令行、环境与 Skill 挂载

三家均共用每棵会话树 `trees/<launchId>/bin` 下的受管 `rawdesk` 包装程序（macOS/Linux shell shim，Windows `.cmd` + `.cjs`），由守护进程置入 `PATH` 首位并设置 `RAWDESK_CLI` 完整路径（远端执行机仅由本机内置 `rawdesk-batch` `SKILL.md` 物化，不跨机拷贝世界主机本地 Skill 路径）；所有内置与岗位 Skill 仅物化到私有目录下（Claude Code 在 `<instanceRoot>/trees/<launchId>/skills` 与 `claude-plugin/`，Codex / agy 在内容寻址的 `<instanceRoot>/staged-skills/<digest>/skills` 或独立单目录夹具的 `staged-skills/<digest>/skills`），不写入 `~/.claude`、`~/.codex`、`~/.gemini` 或业务工作目录。

| 厂商与协议版本 | PATH 与会话环境变量 | Skill 挂载与官方依据 | 审批、沙箱阻塞与隔离语义 |
|---|---|---|---|
| Claude Code（SDK `0.3.316`） | 宿主在启动环境注入受管 `PATH` 与 `RAWDESK_CLI`；内置 Skill 说明登录 shell 改写 PATH 时回退 `"$RAWDESK_CLI"` | 在树目录下每次重整生成 `.claude-plugin/plugin.json` 与 `skills/<skill>/SKILL.md`，经 SDK `Options.plugins: [{ type: 'local', path }]`（配合 `settingSources: []`）按会话挂载，且不把随机 `launchId` 路径纳入 `configurationDigest`；**真机配合 `settingSources: []` 的端到端加载效果标 `交阶段验收运行`** | 问不问完全照岗位所选 Agent 权限档与既有 `PreToolUse` / `canUseTool` 链路处理，RawDesk 只转接，不另加 `rawdesk` 免卡放行名单 |
| Codex（app-server v2 协议类型生成） | 在 `thread/start` 与 `thread/resume` 的 `config`（`ThreadStartParams.config` / `ThreadResumeParams.config`，`Record<string, JsonValue>`）以 `shell_environment_policy.set.<KEY>: value` 钉住全部 `RAWDESK_*` 会话变量、`PATH` 与 `RAWDESK_CLI`；**真 Codex 实测能否穿透到命令标 `交阶段验收运行`** | 通过 app-server `skills/extraRoots/set`（`SkillsExtraRootsSetParams.extraRoots`）挂载 `<instanceRoot>/staged-skills/<digest>/skills` 根目录，不在 `developerInstructions` 追加 `SKILL.md` 路径（保持交接/重置前缀不变量，保留内置 `instructions_template`）；不支持 `-32601` 时降级不阻塞开轮；**真 Codex 对 `skills/extraRoots/set` 的端到端加载效果标 `交阶段验收运行`** | 问不问完全照岗位所选 Agent 权限档，RawDesk 只转接 `item/commandExecution/requestApproval`，不另加 `rawdesk` 放行名单；在 `workspace-write`/`read-only` 沙箱遇 `EPERM`/`EACCES`（含读 `instance-config.json` 与连 Unix Socket）返回 `ACCESS_DENIED` 与 MCP `tools_call` / 提权指引，不误报离线、`EFFECT_UNKNOWN` 或挂死 |
| Antigravity（agy `1.5.27` ACP 1） | 继承宿主启动时的受管 `PATH` 与 `RAWDESK_CLI` | 核对 `agy acp --help` 仅暴露 `--app-data-dir` 与 `--include-default-customizations=false`，无独立 Skill 根目录参数；将 `<instanceRoot>/staged-skills/<digest>/skills` 下确定性 `SKILL.md` 路径前置注入 `_meta.antigravity.systemPrompt.append`（保持交接/重置前缀不变量） | 问不问完全照岗位所选 Agent 权限档（`default`/`accept-edits`/`plan`/`auto`/`full-access`，未选档或 `full-access` 传 `--dangerously-skip-permissions`），RawDesk 只转接 `session/request_permission`，不另加 `rawdesk` 免卡放行名单 |

合并批准绑定仓库、PR、目标分支、确切 head SHA、策略及有效期。执行时向 GitHub merge API 提交批准的 `sha`，不匹配即失效。该参数只约束 PR 头。若批准同时钉住 base SHA，只有服务端能在一次提交中校验 head 和 base 且遵守分支保护的路径才准执行。普通 merge API 没有这项双重前置条件，执行器拒绝该路径，保留原批准的约束并告知原因；重读 base 或重发同一批准均不能消除竞态。回执丢失查远端提交与 PR，再决定动作状态。批准的是 PR 的 head，合并或 squash 后进入主分支的提交可能是另一个 SHA，取包时主分支还可能已前移；所以合并回执登记实际结果提交，更新器只构建这个提交，不按「主分支最新」取包，见[更新引擎](ARCHITECTURE.md#在岗交接与长期运行)。[GitHub 合并接口](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)

## 账号与故障

岗位按执行设备、实例和驱动选择 Agent，可另选模型。守护启动时查找本机的 Claude Code、Codex 和 agy，老板也能点「重新查找」。`agents.list` 的 Agent 视图列出安装情况、程序版本以及该 Agent 下各个登录的状态和额度窗口。窗口带厂商来源和观测时间，缺测显示未知。岗位用 `occupancy.selectAgent` 一次选好。在岗换 Agent 通过 `carryContext` 开关决定携带原文或仅带摘要，清空上下文单独走 `occupancy.reset`。

岗位工作会话隔开老板个人的规则、记忆、插件和全局 MCP。Claude Code 和 agy 沿用已有官方登录；新发现的 Codex 在 RawDesk 指定的单独目录中完成一次官方登录。各厂商已验证的范围见下文。

每个登录由官方程序维护。额度上限、预留和已用量沿用原登录的账本标识。升级时保留已有岗位的模型、登录源和手写执行档案。老板从 `agents.login` 取得当前执行机的程序、参数、工作目录和环境，在交互终端完成官方登录，再重新查找。密码、令牌和 Cookie 始终由官方程序或浏览器处理。

重新查找和活轮探测分别记录登录、额度窗口和余额的来源与时间。Claude 的官方状态确认原主体已登录后可以解除失登提醒，仍然耗尽的额度保留自己的提醒。Codex 的身份回包可以确认登录，额度取对应窗口的读数。agy 的用量回包可以确认原设备绑定的订阅槽，厂商未给账号主体时保留未知。工作台恢复等待中的来信时还要核对原任命、会话和执行目录。

- **Claude Code** 沿用官方登录。默认目录省略 `CLAUDE_CONFIG_DIR`，自定义官方目录显式传入。SDK 设置 `settingSources: []`、`strictMcpConfig: true`、`mcpServers` 只放岗位勾选的 MCP（见下文）和 `autoMemoryEnabled: false`，工作台通过原有 SDK 接口注入岗位工具与审批回调。实验 03 验证了全局 MCP 的屏蔽。个人规则、技能、插件及强制策略的实际覆盖范围需按厂商版本和平台验证。[Claude Agent SDK 参数](https://code.claude.com/docs/en/agent-sdk/typescript)
- **Codex** 的 app-server 通过 `-c` 合并配置。新发现的 Agent 以实例内的独立 `HOME` 运行工作会话和状态探测。老板从工作台打开官方 `codex login`，在独立的 `CODEX_HOME` 下登录一次。交互登录保留宿主浏览器环境，探测和工作会话沿用该登录根。工作线程有各自的工具端点和执行作用域。旧手写档案和已绑定登录保留原 `CODEX_HOME` 以便续接。[Codex 配置位置](https://developers.openai.com/codex/config-advanced) · [Codex 官方登录](https://developers.openai.com/codex/auth)
- **agy** 在实例内有独立的用户配置主目录。macOS 实测同一台设备的官方订阅共用一个登录。新实例通过现有设备订阅槽定位官方数据目录，升级沿用已固定的目录。交互登录保留宿主浏览器环境，通过 `--app-data-dir` 选择官方数据目录。工作会话使用 `--app-data-dir` 和 `--include-default-customizations=false`。实验 03 观察到仅传后一个参数仍会拉起全局 MCP。状态探测只用已验证零轮次的版本与命令，ACP 握手无法证明订阅身份。[Antigravity 自定义配置查找](https://antigravity.google/docs/customization-discovery/) · [Antigravity CLI 参数](https://antigravity.google/docs/cli/reference/)。以下为 **agy 1.5.27 在 macOS 上的实测结论，Windows 与 Linux 未测**：
  - `--app-data-dir` 只接受相对 `$HOME/.gemini` 的路径，传绝对路径会报 `must not be absolute` 后退出。干活路径不按版本放行，旧版本若不认相对路径只能升级 agy；Windows 上若数据目录与启动主目录不在同一个盘，`agyDataArguments` 直接报错拒绝启动。
  - 登录存在 macOS 登录钥匙串里，官方程序按 `$HOME/Library/Keychains` 查找，因此 macOS 上私有主目录只链入 `Library/Keychains` 这一项（指向老板真实主目录下的 `Library/Keychains`，不带入个人规则、记忆、插件与全局 MCP）；目标已存在时用 `lstat`/`readlink` 核对，指向别处则删掉重建，普通目录或文件不删并直接报错。
  - 私有主目录里的 `Library/Keychains` 指向老板真实的钥匙串目录：Agent 在该环境下执行 `rm -rf ~/Library/Keychains/*` 这类命令删的是真实文件（`rm -rf ~/Library` 只删符号链接本身）。
  - 三个入口的 `HOME`：交互登录使用老板真实 `HOME`（桌面端起登录时必须照原样使用返回环境变量里的 `HOME`，否则 `--app-data-dir` 相对路径会解析错位置）；工作会话与查额度探测使用实例内的私有 `HOME`（`agent-homes/agy`）。
  - `usage` 不接受 `--app-data-dir`（参数放子命令前后都会报 `flags provided but not defined: -app-data-dir` 后退出），固定按启动 `HOME` 经钥匙串找到的那份登录查额度；当前零轮查额度白名单只放行 1.5.27。macOS 上 agy 一台机器只绑一个订阅，所以这份额度就是岗位在用的那个号（`boundUsage: true`）；以后放开 macOS 上 agy 多账号时须重新评估 `boundUsage`。1.5.22、1.5.23 的旧证据是在传绝对路径时测得的，改传相对路径后没有实测证据。
- **岗位勾选的 MCP**（岗位设定 `mcpServers`，2026-12-11 本机实测）：开轮时把岗位勾选、凭据已授权的 MCP 交给官方程序。凭据的值由 RawDesk 的凭据注入放进官方程序的环境变量（未在执行档案里命名的凭据用 `RAWDESK_MCP_<摘要>`）；值没送到的 MCP 不接。
  - **Claude Code 2.1.316**：SDK 把 `mcpServers` 写成命令行参数 `--mcp-config <JSON>`，本机其他进程用 `ps` 看得到。所以凭据只写成 `${变量名}`：Claude 启动时会在 stdio 的 `env` 和 http 的 `headers` 里按自己的环境展开，参数里只有变量名。启动后用 `setMcpServers` 加的服务，`env` 不展开、`headers` 展开，所以岗位的 MCP 在启动时传，RawDesk 自己的 `rawdesk` 仍在启动后加，两者互不覆盖。stdio 服务继承 Claude 进程的全部环境变量。`mcpServerStatus` 会回显展开后的请求头，RawDesk 不记录它。
  - **agy 1.5.27**：`session/new` 的 `mcpServers` 里，`env` 和 `headers` 都不展开 `${变量名}`，只能写值。`session/new` 走官方程序的标准输入，RawDesk 不落盘标准输入；写入后在 `~/.gemini` 下查不到这个值。stdio 服务同样继承 agy 进程的环境变量。
  - **agy 的全局 MCP**：agy 1.5.27 带 `--include-default-customizations=false` 时，仍会启动 `$HOME/.gemini/config/mcp_config.json` 里的服务。工作会话的 `HOME` 是实例内的私有主目录，那里 RawDesk 不放这个文件，所以老板本人在 agy 里装的全局 MCP 不会被岗位加载；Agent 自己往私有主目录写了这个文件的，下次启动会被加载。
  - **Codex**：本机没装 Codex，未实测。按 Codex `config.toml` 的 `mcp_servers` 字段在 `thread/start` 的 `config` 里写 `command`、`args`、`env`（http 写 `url`、`http_headers`），值写明文，同样走标准输入；带 `enabled = true`，盖过启动参数里关掉同名全局 MCP 的设置。
  - 在其他电脑（执行机）上跑的岗位暂不接这些 MCP，`mcp.roleStatus` 里标 `executor`。

- **短时断网或超时。** 记录最后确认位置，重连后先查原会话、回调、输入和动作状态。安全的读取可以退避重试，结果未知的写入走动作核对。
- **429、额度耗尽、登录失效。** 429 表示限流，使用同一登录的岗位共享厂商给出的冷却时间。确认额度耗尽时，在该 Agent 下显示窗口耗尽。[收信与重新准入](ARCHITECTURE.md#预算的三本账) 确认登录失效时，给老板显示该 Agent 的登录提醒，保留原岗位的派单和信箱。老板在官方程序重登，核实同一登录和会话后继续。
- **协议漂移。** 未识别通知保存经保护的原始证据；影响审批、轮次终态、动作确认的变化令对应操作待核对，记录受影响的版本与能力。一个账号或驱动的异常不影响无关账号。恢复和补送只认已验证的回执。

后台健康和模型目录探测仅读已验证无副作用的状态接口、缓存元数据和已有连接报告。需要新会话、MCP、hook 或登录的刷新只能由显式操作发起并说明影响。模型目录以厂商实例、账号和程序版本为键；会话自报的能力只影响本会话。完整刷新成功才能移除旧条目，失败保留上次结果并标过期。换账号先交出原生会话写权，跨登录根恢复缺证时按已选交接模式建新会话。账号别名无证据不合并。配置损坏按[自有文件修复规则](ENGINEERING_STANDARDS.md#事务写入顺序与并发)处理。

**agy 冷启动。** 守护程序按设备、厂商、实际共享状态根的规范身份串行协调受管冷启动。同一启动号只创建一次。互斥覆盖创建进程、initialize、session/new 和经验证的缓存初始化完成点；就绪的 Worker 可并行工作。守护重启先接回锁持有者。只有确认初始化结束或持有进程已退出才能释放失败启动的锁。外部 CLI 不在协调范围内。独立缓存目录须验证缓存隔离与恢复，不能作为账号隔离证据。按协议区分进程已建、已初始化、会话就绪、输入已提交。400 schema 错误返回工具字段路径，保留原模型与参数供修正。

### 无桌面 Linux 执行机登录

老板在自己连接服务器的终端里登录。守护程序以同一系统账号和同一官方配置目录启动厂商程序。以下为调研版本的官方入口，开机自启和后台状态探测的实测项见[待实验](README.md#待实验)。

| 官方程序 | 本人登录 | 状态证据 |
|---|---|---|
| Claude Code 2.1.316 | 在服务器运行 `claude auth login`，在自己的浏览器完成授权，按终端提示回填授权码 | `claude auth status`。[官方认证说明](https://code.claude.com/docs/en/authentication) |
| Codex CLI 0.171.0 | 账号启用设备码登录后，在服务器运行 `codex login --device-auth`，在自己的浏览器打开验证网址、输入一次性码 | `codex login status`。[官方认证说明](https://developers.openai.com/codex/auth) |
| agy | 运行 `agy`，按终端提示在自己的浏览器完成 Google 登录并回填。1.5.21 的 ACP 帮助另列交互入口 `agy acp --login`。Linux 由官方程序经 Secret Service 访问登录；macOS 由官方程序经 `$HOME/Library/Keychains` 访问登录钥匙串 | 1.5.22 的帮助没有独立的登录状态子命令，`usage` 用于查用量（仅在旧版传 `--app-data-dir` 绝对路径时测过，改传相对路径后无实测证据，当前零轮查额度白名单只放行 1.5.27）。1.5.27 在 macOS 实测 `agy usage --json` 不接受 `--app-data-dir`，按启动 `HOME` 经钥匙串查登录与额度（Windows、Linux 未测）。缺少可核实的登录证据时显示「未知」。[官方 SSH 说明](https://antigravity.google/docs/ssh) · [无界面运行](https://antigravity.google/docs/cli/headless) |

### 额度与用量从哪读

沿用旧 RawDesk 统计页已跑通的来源，但只经官方程序读取，不读登录令牌、不另起请求（Atom-118）。额度百分比和 token 折算金额是两本账，不互相换算；每条读数记来源、采集时间和是否为估算，读不到用 Atom-116 的估算。

| 驱动 | 用量（token） | 额度窗口 |
|---|---|---|
| Claude | 驱动事件里每轮的 `usage`：`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`（含 1 小时缓存写），模型取 `model`。以「消息号:请求号」去重，同一轮取各项最大值 | SDK 0.3.316 实测在 `rate_limit_event.rate_limit_info.unifiedWindows` 的 `five_hour`、`seven_day` 中均有 `utilization` 和 `resetsAt`。`utilization` 的单位待 Stage-1 Slice-2 用结构化 `/usage` 对照核清。取同一账号、同一窗口可区分 0～1 和 0～100 的读数对照已用百分比。两窗口结构相同时任一窗口即可，结构不同则分别核对。同版本 SDK 模式下不会调用会话设置里的状态栏脚本，状态栏的 `rate_limits` 只作交互式 CLI 的来源。旧版直接拿令牌请求 OAuth 用量接口，新版不这样做 |
| Codex | `thread/tokenUsage/updated` 带 threadId、turnId 及 `tokenUsage.total`、`last`。按同一 thread 保存累计水位，跨轮、跨恢复取 `total` 各项增量。一轮可多次更新，恢复后相同累计值可带另一个 turnId，相等计零增量，倒退的旧值丢弃。早停而没有读数的轮记缺测；恢复时相等的累计值也不能证明中断轮消耗为零。CLI 记录另有 `token_count.last_token_usage`。`cached_input_tokens` 已含在输入里，计价时先减出 | 仅经已绑定的 app-server 读 `account/rateLimits/read` 及 `account/rateLimits/updated`。按同一窗口更新 `usedPercent`、`windowDurationMins`、`resetsAt`，重复快照不累加；`secondary` 可为空。查询与通知字段不完全相同。`ordinaryUsageAllowed` 表示普通用量状态，普通窗口用满后可能改扣 credits，余额变化单独记账并显示。窗口不分摊到单轮 |
| agy | 按原连接及 `session/prompt` 请求号从匹配终态只取一次 `result.usage`，含输入、输出、缓存读写、思考和总 token。已取消但响应无 usage，与断线缺整个终态分别记缺测。`usage_update` 是上下文占用，load 响应后也可重复旧值，不计入轮消耗。本机 `transcript_full.jsonl` 的模型步骤可补证，按所属转录及 `step_index` 去重 | 本版 `agy usage --json` 三次查询均为 `num_turns=0`。读取 `command.data.groups[].buckets[]`，按模型组、窗口和重置时间更新 5 小时及每周的 `remaining_fraction`。快照无法证明服务端刷新周期或单轮耗额。旧入口 `agy -p /usage --output-format json` 限 1.1.11 及以上，早期版本会把它当提示词开轮 |

实验 01 的 Claude 终态同时给出 `usage` 和逐模型的 `modelUsage`。Stage-1 Slice-2 核对单模型首轮的 `assistant.message.usage` 与 `result.usage` 哪些读数重叠。Claude Task 或多个模型参与时，各来源的覆盖关系随 Stage-2 的[子代理实测](#分叉与子代理的接口证据)核对。

额度默认 15 分钟读一次，回到前台且距上次超过 5 分钟补读；失败退避 30 秒到 15 分钟；30 分钟未更新标为过期，遇 429 保留旧读数。这些是工程默认值，不是对 Agent 的限制。价格表、缺价估算和入账见[预算的三本账](ARCHITECTURE.md#预算的三本账)。

## 交接预算标定

换 Agent 时，交接预算要知道接班模型的上下文里已经被占掉多少。规则见[携带进度的材料包](ARCHITECTURE.md#携带进度的材料包)。各家的分词器不公开，所以按驱动和模型实测一组系数，代码里的标定表在 `packages/domains/occupancy/src/context-calibration.ts`。

### 厂商实际装进上下文的内容

2026-12-08 在本机用官方 Claude Code 2.1.316 和 Codex 0.171.0 实测。两家都连本机回环的模拟模型服务，用临时用户目录，不用真实账号。另起一个本机 MCP 服务，返回和构建产物相同的 95 件工具。模拟服务把厂商发出的请求体原样存下。

- **工具清单的大小。** 生产按 `JSON.stringify(tools.tools)` 发出的工具 JSON，在 HB1 施工时的提交上共 206146 字节：ASCII 字节 202438，非 ASCII 字符 1236，共 95 件。
- **Claude 默认延迟加载 MCP 工具。** 不设 `ENABLE_TOOL_SEARCH`，或设成 `true`：首次请求只带标了 alwaysLoad 的 3 件工具，约 32KB，其余只列名字。设成 `false`：95 件全装，约 206KB。设成 `auto`：CLI 先调 `count_tokens`，工具不到窗口的约 10% 时全装，否则只装 3 件。CLI 路径和驱动用的 SDK `setMcpServers` 路径结果相同。工作会话的环境变量在 `apps/driver-host/src/claude-host.ts` 和 `packages/driver-claude/src/sdk.ts` 组装，只带固定的几项，所以 `ENABLE_TOOL_SEARCH` 从用户 shell 传不进来。
- **Claude 的其他部分。** 自带的系统提示约 14.6KB，内置工具约 50KB。按生产参数（`settingSources: []`）开会话时，工作目录里的 `CLAUDE.md` 不进请求。
- **Codex 开局装入全部 95 件工具，并改写 schema。** 用 `codex exec` 测时，RawDesk 部分是 148074 字节，比发出的少约 57KB。少的原因是 Codex 删掉了 `minLength`，把 `const` 改成 `enum`，删掉了一部分 `description`，并合并了一部分 `anyOf`、`oneOf`、`allOf`。`$ref`、`$defs`、`definitions` 都保留，Claude 也原样转发。Codex 自带的工具和输入约 41KB。
- **Codex 会读工作目录里的 `AGENTS.md`，最多读 32KB。** 按生产参数开 app-server 会话，工作目录里放 40KB 或 80KB 的 `AGENTS.md`，请求里都只带前 32KB。
- **agy** 连不到模拟服务，以上没有测。

### 标定方法

每个模型家族开 7 个基础会话，另加 1～5 个 S4 说明文件会话；每个会话只发一条消息，只读第一次模型调用的输入用量。启动参数和生产相同，并屏蔽全局 MCP 和规则文件。

| 会话 | 内容 | 用途 |
|---|---|---|
| S0、S0′ | 只发「只回复 OK」 | 开局量，两次比较是否稳定 |
| S1、S1′ | 同上，挂上 RawDesk 的全部工具；Claude 设 `ENABLE_TOOL_SEARCH=false` | 工具量 |
| S2 | 约 3000 个字的纯中文 | 非 ASCII 系数 `b` |
| S5 | 约 20KB 的纯 ASCII | 文本的 ASCII 系数 |
| S3 | 中英混排 | 验证公式 |
| S4 | 工作目录里放 40KB、80KB 的说明文件 | 看厂商读不读、截不截断 |

- **稳定门槛：** 两次相差不超过 max(200, 1%)，否则重跑。
- **算法：** 减数一律用 S0、S0′ 里较小的那个。`b` 由 S2 算出。ASCII 系数取文本（S5）和工具（S1）两种算法里较大的一个：Codex 改写 schema，工具算出的值会偏小；Claude 给工具名加前缀，工具算出的值会偏大。开局常数取 S0、S0′ 里较大的那个，加上说明文件的增量。
- **验证：** 用乘过安全倍数的系数估算 S3 的文字，不能少于实测值，否则这个家族不进表。
- **进表：** 系数和常数都乘 1.2，系数换成万分之一单位的整数。每条记录写明驱动、完整模型名、核实过的别名、两个系数、开局常数、标定版本、厂商程序版本、RawDesk 提交号和证据位置。
- **重标：** 厂商 CLI 升级小版本及以上；换了模型家族；agy 的全局 MCP 有变化；工具 JSON 的 ASCII 字节数变化超过 20%。

### 标定结果

- **Claude（已标定）：** 2026-12-10 在本机基于提交 `3a0a5b22`、`Claude Code 2.1.316`（`@anthropic-ai/claude-agent-sdk 0.3.316`）与生产参数（`settingSources: []`、`strictMcpConfig: true`、`settings: { autoMemoryEnabled: false }`、`tools: { type: 'preset', preset: 'claude_code' }`、`disallowedTools: ['AskUserQuestion']`）逐模型完成实测。
  - **测试负载规格：** 生产 `createSessionTools` 导出 93 件 MCP 工具 JSON（总计 213,386 UTF-8 字节：ASCII 208,322 字节、非 ASCII 1,688 字符，S1/S1′ 设 `ENABLE_TOOL_SEARCH=false` 并经本机 HTTP MCP 返回全量工具）；`S2` 纯中文 3,159 字符；`S5` 纯 ASCII 文本（日志与 JSON 混排）20,504 字节；`S3` 中英与 JSON 混排验证文本（2,969 ASCII + 2,010 非 ASCII）；`S4` 在工作目录写入 40KB 与 80KB `CLAUDE.md`，全部模型均保持 `0~1` token 抖动（`40KB == 80KB` 误差范围内），证实按生产参数启动时不读工作目录 `CLAUDE.md`。
  - **代码位置：** 系数表填入 `packages/domains/occupancy/src/context-calibration.ts`（`calibrations`）；模型 `contextWindow` / `maxOutputTokens` 来源为各模型首次实测轮 `result.modelUsage` 的厂商实报值，填入 `packages/driver-claude/src/models.ts`。全部 13 个模型均通过 `S0/S0'` 稳定门槛（差值 `<= 2`）、`S1/S1'` 稳定门槛（差值 `<= 2`）及 `S3` 安全估算校验（估算值严格高于实测净增 `S3 - min(S0, S0')`）。

| 完整模型名 | 核实别名 | 厂商实报窗口 / 最大输出 | S0 / S0′ | S1 / S1′ | S2 / S5 / S3 | S4(40K/80K) | `asciiScaled` | `nonAsciiScaled` | `openingTokens` | S3 实测净增 / 安全估算 | 标定版本 | 厂商版本 / 提交 / 证据位置 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `claude-opus-5-5` | `opus`（默认模型） | 1,000,000 / 128,000 | 17,097 / 17,098 | 131,586 / 131,587 | 20,461 / 25,141 / 20,897 | 17,099 / 17,099 | 6,492 | 12,779 | 20,519 | 3,800 / 4,497 | `claude-2.1.316-opus-5-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-sonnet-5-5` | `sonnet` | 1,000,000 / 128,000 | 17,028 / 17,028 | 131,517 / 131,518 | 20,392 / 25,070 / 20,828 | 17,030 / 17,030 | 6,492 | 12,779 | 20,436 | 3,800 / 4,497 | `claude-2.1.316-sonnet-5-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-haiku-5-5` | `haiku` | 1,000,000 / 128,000 | 17,847 / 17,848 | 132,340 / 132,338 | 21,213 / 25,892 / 21,650 | 17,847 / 17,848 | 6,492 | 12,787 | 21,418 | 3,803 / 4,498 | `claude-2.1.316-haiku-5-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-fable-5-2` | — | 1,000,000 / 128,000 | 17,173 / 17,174 | 131,569 / 131,571 | 20,539 / 25,217 / 20,974 | 17,173 / 17,175 | 6,487 | 12,787 | 20,610 | 3,801 / 4,497 | `claude-2.1.316-fable-5-2-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-fable-5-1` | `fable` | 1,000,000 / 64,000 | 18,952 / 18,953 | 133,443 / 133,442 | 22,318 / 26,996 / 22,755 | 18,953 / 18,953 | 6,492 | 12,787 | 22,744 | 3,803 / 4,498 | `claude-2.1.316-fable-5-1-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-sonnet-5` | — | 1,000,000 / 64,000 | 26,010 / 26,010 | 140,740 / 140,740 | 29,377 / 34,054 / 29,811 | 26,011 / 26,009 | 6,506 | 12,791 | 31,214 | 3,801 / 4,503 | `claude-2.1.316-sonnet-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-opus-5` | — | 1,000,000 / 64,000 | 18,062 / 18,063 | 132,553 / 132,553 | 21,429 / 26,107 / 21,864 | 18,063 / 18,063 | 6,492 | 12,791 | 21,676 | 3,802 / 4,499 | `claude-2.1.316-opus-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-fable-5` | — | 1,000,000 / 64,000 | 18,341 / 18,340 | 132,831 / 132,831 | 21,773 / 26,385 / 22,208 | 18,339 / 18,341 | 6,490 | 13,041 | 22,010 | 3,868 / 4,549 | `claude-2.1.316-fable-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-opus-4-8` | — | 1,000,000 / 64,000 | 17,055 / 17,056 | 131,546 / 131,545 | 20,419 / 25,098 / 20,856 | 17,055 / 17,056 | 6,492 | 12,779 | 20,468 | 3,801 / 4,497 | `claude-2.1.316-opus-4-8-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-opus-4-7` | — | 1,000,000 / 64,000 | 26,383 / 26,384 | 144,335 / 144,335 | 29,751 / 34,429 / 30,187 | 26,385 / 26,385 | 6,691 | 12,794 | 31,662 | 3,804 / 4,559 | `claude-2.1.316-opus-4-7-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-opus-4-6` | — | 200,000 / 64,000 | 19,401 / 19,403 | 113,433 / 113,433 | 22,767 / 24,780 / 22,754 | 19,402 / 19,403 | 5,313 | 12,787 | 23,284 | 3,353 / 4,148 | `claude-2.1.316-opus-4-6-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-sonnet-4-6` | — | 200,000 / 32,000 | 19,053 / 19,054 | 107,291 / 107,290 | 22,419 / 24,431 / 22,404 | 19,053 / 19,054 | 4,980 | 12,787 | 22,865 | 3,351 / 4,049 | `claude-2.1.316-sonnet-4-6-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |
| `claude-haiku-4-5-20251001` | `claude-haiku-4-5` | 200,000 / 32,000 | 19,585 / 19,586 | 113,616 / 113,616 | 22,953 / 24,965 / 22,937 | 19,586 / 19,586 | 5,313 | 12,794 | 23,504 | 3,352 / 4,150 | `claude-2.1.316-haiku-4-5-v1` | 2.1.316 / `3a0a5b22` / `context-calibration.ts` |

- **Task-toolslim + Task-toolset 工具体积复核与重标触发状态（2026-12-10）：**
  - 按 `工具 JSON 的 ASCII 字节数变化超过 20%` 触发规则，当前全量 95 工具目录为 **167,931 UTF-8 字节**（ASCII **161,910 B**、非 ASCII 2,007 字符），较 `3a0a5b22`（208,322 ASCII 字节）下降 **22.3%**；结合岗位分流后，真实会话 `tools/list`（含 `_meta["anthropic/alwaysLoad"]: true` 与 3 个 H-46 查工具工具）实际发送为：**通用默认** 10 件（28,157 B / 26,381 ASCII B，-87.3%）、**Worker（公司模板）** 13 件（37,599 B / 35,823 ASCII B，-82.8%）、**PM / Leader（公司模板）** 18 件（43,975 B / 40,282 ASCII B，-80.7%）、**RAW（引擎内建）** 22 件（58,096 B / 53,587 ASCII B，-74.3%）。
  - 本机临时配置目录连回环模拟 `/v1/messages` 服务实测官方 `Claude Code 2.1.316`（不启用 `ENABLE_TOOL_SEARCH`、无真实账号）：三类岗位请求体内均零延迟加载（`deferredCount = 0`），直接随首轮发送 **Worker 13 件（37,206 B）**、**PM 18 件（43,385 B）**、**RAW 22 件（57,356 B）**。
  - **真账号重标定状态（交阶段验收运行）：** 按上文约定，`S0～S5` 逐模型实测 `result.modelUsage`（含 `asciiScaled`、`nonAsciiScaled`、`openingTokens` 更新进 `context-calibration.ts`）需老板在场使用真实账号执行（沙箱禁止动用本机已登录账号），故当前暂沿用 `3a0a5b22` 实测系数，待老板在场阶段验收时按新版载荷重跑 `S0～S5` 更新系数表。

- **Codex（未标定）：** 本机未登录（`loginRequired`，`agent-models.json` 列表为空），无法开启真实会话完成 S0～S5 标定，且 Codex `0.171.0` 的 `model/list` 协议字段不返回上下文窗口大小，保持按 UTF-8 字节计（`utf8-bytes-v1`），不写入猜测容量。
- **agy（未标定）：** 连不到本机模拟服务（无法在受控回环服务下实测请求体与用量，且会话外无模型与窗口清单），保持按 UTF-8 字节计（`utf8-bytes-v1`），不写入猜测容量。

## OpenCode 回环接口

2026-12-01 在本机用官方 OpenCode 1.19.4，以临时配置、仅回环监听、随机端口和临时认证启动服务。`GET /global/health` 返回 HTTP 200、healthy=true、version=1.19.4。`GET /global/event` 返回 HTTP 200 和 text/event-stream，首个事件为 `server.connected`。服务随后停止。这验证了真实的非 stdio 请求/事件流传输。新仓 driver-host 应只让可信协议端持有该回环端点与认证，翻译器提交结构化候选请求。开轮凭证、具体审批、断线恢复仍须在实现后单独验收，本次未发起模型调用。[官方服务接口](https://opencode.ai/docs/api)

## 厂商本机留存

运行时按实际版本、账号配置根目录和会话号建立清单，登记新增文件、数据库行和共享分卷。Claude 检查配置根的 projects 会话 JSONL；Codex 检查配置根的 sessions/archived_sessions、rollout 文件和 state 系列 SQLite；agy 检查实际应用数据目录、brain 会话目录、转录和关联状态库。路径与格式以该版本实测为准。逐版本登记各厂商自己的清理规则：Claude 默认删除 30 天没有活动的会话（`cleanupPeriodDays`），RawDesk 使用老板的配置目录，老板自己在终端里用 Claude Code 时也会执行这项清理；Codex 本机实测不清理旧会话，另有一个随使用增长的状态库。RawDesk 启动的会话在这些目录里另存一份记录，和 RawDesk 的原始帧分卷重复，磁盘视图单列这一项；对 RawDesk 已保存完整轨迹、已关闭、不再需要按原会话号恢复的会话，不删除厂商目录里的副本，只在磁盘视图显示占用（老板定）；物理销毁仍按下文定向清理。销毁前排空写者，对厂商支持的单会话清理逐项核验，并处理 WAL、临时文件和旧代。混合账号库只能按已验证的定向清理或保留其他会话的重建方案处理。无法归属或仍离线的项目列为未完成。浏览器资料目录及其所有快照、插件状态和派生缓存同样按来源追踪。[物理销毁](ARCHITECTURE.md#物理销毁)

## 浏览器登录与远程接管

| 复用方式 | 能恢复的内容 | 如何确认 |
|---|---|---|
| 普通独立上下文 | 从允许导出的状态初始化 Cookie、localStorage。部分 Playwright 版本支持显式包含 IndexedDB，页面内存、完整扩展状态和设备绑定凭据各有差异 | 按网站、OS、浏览器及 Playwright 版本记录实际导入项、登录探测、刷新后结果和日期。[状态接口](https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state) |
| 受管持久配置快照 | 停写并关闭源浏览器、刷盘后复制整个受保护资料目录，含 IndexedDB 与扩展存储。校验文件清单后发布版本，每个实例从只读版本复制到独占目录 | 在相容系统和密钥环境验证重新打开、账号身份、刷新及扩展。失败标明该组合需重登，多个 Worker 的修改不会自动覆盖来源快照。[持久扩展](https://playwright.dev/docs/chrome-extensions) |
| 内置浏览器直接登录 | 由老板直接在目标设备的受管持久浏览器建身份，作为首选路径。新版 Windows Chrome 的应用绑定加密会导致外部 Cookie 导入失败 | 登录后由目标实例验证实际账号和会话续用，记录本机可用。外部导入失败转直接登录。[Chrome 应用绑定加密](https://security.googleblog.com/2024/07/improving-security-of-chrome-cookies-on.html) |

身份服务记录实际获准的使用者、可复用的实例类型、所需存储、最近刷新时间与结果。三种方式分别登记「已验证可用、需重登、失败、未测」。本轮未测试真实网站登录。普通上下文在相容的 Chromium 进程间分配；持久实例在按可用内存、进程实占和扩展负载调度的进程池内独占目录。优先回收已刷盘且无活动页面、下载或输入的空闲实例。资源不足时排队并显示原因。无头 Linux 节点随 browser-service 启动私有虚拟显示（例如 Xvfb），在其中运行可交互 Chromium。桌面或手机老板端通过配对认证、加密的画面流与限会话输入转发完成登录；接手时暂停 Agent 输入，退出后撤销输入令牌并关闭流。仅转发目标浏览器，系统本人确认仍在老板可信控制端完成。

**身份环境包。** 身份服务默认按实际设备生成有版本的环境包，不伪造指纹。老板可为某个身份选用指纹插件或外部指纹浏览器后端，由它提供该身份固定的一套值，同一身份在各次会话里保持不变，不按会话随机。含浏览器种类与版本、受保护资料目录引用、用户配置的网络出口、时区、语言、已授权位置或未授权状态、视口及输入规划种子。`browser.useIdentity` 将整包挂到独立实例，回执列业务、身份引用、源快照和环境版本、共用此身份的活实例与最近验证结果。启动回报实际内核、驱动及兼容适配版本、窗口模式、已观测的出口 IP 和国家或未知。与上次不同时在 `browser.open` 回执标出差异及观测时间，由 Agent 决定下一步。环境变更产生新版本。跨设备时显示目标机实际环境，并提供目标机直接登录入口。

**同身份并发。** 分别登记本地恢复成功、网站仍识别账号、多个实例能否同时读写。刷新或登出可能改变同一账号的服务端状态。发布快照时按源版本条件更新；发生冲突则保留两个候选及其站点探测结果，供选择。迟到的旧实例不能覆盖新版本。`browser.storePassword` 只交还所属业务的秘密引用。

**后端与释放。** Chromium 为默认后端，另可连接老板控制的设备上专为该业务启动、授权的 CDP 端点。能力握手将支持的页、内页、弹窗、上传下载及接管操作绑定到实例；普通插件只持宿主操作句柄。内核与兼容适配锁定确切版本，升级前用 H-28 的 `browser.selfCheck` 在本机合成页逐项测观察、输入、文件事件及接管，保留版本和缺口。浏览器服务按启动号登记进程树、页面、在途输入或下载、接管占用及资料刷盘。共享进程的实占单列。正常关闭须核对该实例所属后代、目录锁、临时副本和可恢复快照；崩溃先盘点存活后代与未决动作。归档产物可读后才释放临时工作副本。资源预留与排队沿用[设备容量与执行队列](ARCHITECTURE.md#设备容量与执行队列)。

**站点验证。** 国内外站点显示的扫码、短信、账号限制和恢复提示均按页面证据记录。处理有三条路，可以并用：一是少触发，靠真实且稳定的环境包、拟人输入和同一身份不在多处同时登录；二是老板在桌面或手机接管，扫码、短信这类只能本人完成的验证只走这条；三是第三方验证码处理服务（2captcha、CapSolver、超级鹰等），做成可选插件，见[浏览器扩展的宿主接口](ARCHITECTURE.md#浏览器扩展的宿主接口)。第三方服务由老板按业务启用，出站的站点地址、密钥和截图走隐私授权，费用按发起执行的作用域走[统一预算](ARCHITECTURE.md#预算的三本账)。服务默认从自己的出口求解，令牌回到账号常用出口时可能被站点再次质疑，回执如实标明。会话秘密和接管输入只留在站点与老板之间。失联或处理失败时保留人工接管入口。

**外部 Cookie 导入。** 固定源浏览器、操作系统、目标浏览器及身份版本。每项返回已导入、跳过或失败和原因，诊断不含值。CHIPS 分区 Cookie 仅在源能取出 partition key、目标能写入且分区隔离验证成功时导入，缺任一条件就跳过。Safari 读取可能要求老板临时授予完全磁盘访问并按系统提示重启相关应用；独立导入 helper 的签名和系统授权归属须在目标 Mac 验证。拒绝、撤权或无法导入时回到受管浏览器直接登录。网站能否续登沿用上表的逐站验证。[Playwright Cookie 接口](https://playwright.dev/docs/api/class-browsercontext#browser-context-add-cookies)

## 其他依赖

| 依赖、模式及传输 | 数据与凭据边界 | 失败、成本与退出 |
|---|---|---|
| 老板登记的凭据，macOS 钥匙串（正式实例用登录钥匙串，开发和测试实例只用 `<实例根>/Library/Keychains/test.keychain-db`）；`/usr/bin/security` | 引擎命令和回执只带凭据名与值版本。值由老板的客户端在设置提交成功后经标准输入以十六进制写进钥匙串，和这次保存的登记行版本一起存；登记行版本只增不减，删了再登记也不重号。条目名是设备、实例、世界和名字的摘要，同机各实例用各自的条目。条目名只用来区分，不挡读取：同一系统用户下的任何进程（包括 Agent）调 `security` 都能读出这些值。按[引擎原则](../product/引擎原则.md)第 3 条「隐私与凭据」，刹车管的是 RawDesk 发给 Agent 的凭据只注入所属业务的进程；Agent 自己去本机读到的东西，平台不做程序化拦截，这不算刹车失效。轮次注入时引擎按摘要和当前登记行版本读取，版本对不上就当没有值；未登记或已删除的凭据仍按旧的逐授权环境变量取值。换值或删除后，持有旧值的执行机进程按授权变化的路径换掉 | 写入后回读核对，失败时设置已生效、钥匙串仍是旧值或没有值，老板再换一次值即可恢复；较早的保存晚到时不覆盖较新的值。引擎读钥匙串在写事务里，每次调用最多等 25 毫秒，钥匙串锁着或弹框时按「凭据暂不可用」报。删除失败的残留值由引擎在下次启动或下次凭据保存时补删，补删前也不会被读取。其他系统暂无登记值，写入返回 `PROTOCOL_UNSUPPORTED` |
| Git、GitHub；用系统 Git、用户的 gh 或授权 API。定时分页拉 issue，用户提供可达端点时也可收 webhook（事件推送） | 在工作区持有机执行。CLI 凭据留宿主；平台注入按[业务与设备授权](ARCHITECTURE.md#动作审批和三个刹车)。合并经受管入口核对仓库、主分支及待合提交。工具可提供有动作编号的 Git/gh 入口，不把普通脚本当成受控入口 | 403 按响应区分权限与配额，429 退避。重读重叠分页，外部事件编号及游标一起提交。发 PR 或合并失联先查仓库状态，不能从命令文本认定已执行。界面可查检查、差异、评论、Git Graph。其他代码托管通过插件接入。本机 Git 2.50.1、gh 2.96.0，由版本命令核实 |
| 系统钥匙串；调用本机安全存储 | 业务秘密按业务引用提取，控制密钥、浏览身份和厂商登录分别管理。移动端控制签名需要本机用户验证。硬件绑定或不可导出项只导出描述 | 锁定返回「需解锁」，丢失返回「需重绑」。无桌面 Linux 的设备配对私钥使用 Secret Service。服务缺失或未解锁时提示配置或解锁后再配对，开机后能否取用见[待实验](README.md#待实验)。恢复时可重新绑定；禁止以明文回退 |
| Chromium、Playwright；用户设备运行 | 页面用业务身份的独立实例；Cookie 导入和密码保存经所属业务的秘密服务。浏览器支持普通指针、键盘、滚动和可视截图。上传下载、截图和产物记录原实例、目标和动作号。登录资料不发给插件 UI | 实例失联保留快照，已提交网页动作先核对。网站登出按身份提示，不能保证克隆登录永远有效。扩展按官方要求选择持久 Chromium 配置。服务端交互登录、导入受系统保护的 Cookie、多个实例刷新同一身份待实验。内存随活页面增长，可拆进程。[Playwright 扩展文档](https://playwright.dev/docs/chrome-extensions) |
| 操作系统桌面服务；本机调用辅助功能、屏幕捕获、输入接口 | 桌面 Mac 的集中电源探测可使用限时、限输出的 pmset -g systemstate，按系统版本验证解析。无头 Linux 运行无图形依赖的工作时不要求 Graphics。控制有图形会话的指定设备，老板可在该会话接手。屏幕与输入归当前任务，截图按业务管理。不可逆覆盖遵守 Atom-107 | 授权缺失或桌面锁定返回需要本机介入；无头节点报告能力不可用。断连后不重放已发送的点击。原生虚拟化及无头显示方式见实验 |
| 已配对局域网设备、用户服务器、手机；自托管 | 配对身份与网络地址独立；预览隧道和备选地址须重新验证原目标，断线不改连本机。[Requirement-14](ARCHITECTURE.md#requirement-14) 后续建设的中继只转发密文。运行节点只接收明确发送给它的业务内容。手机没有跨世界数据库副本 | 对端睡眠、撤销、认证失败分别显示；离线时只可查本机已收副本，工作由原机恢复。带宽和服务器费用由用户承担，更换中继只变路径 |
| 用户授权的分享目的地；用户服务器或存储插件 | 明确记录所发布的产物版本、去向、可撤回句柄。按老板不可逆清单决定是否待批准；本地预览无需上传 | 无托管目标时可本地预览和导出。上传丢确认先查原文件；撤回无法清除接收方已另存的副本 |
| 嵌入服务，本机或用户授权的外部 API | 插件宿主按检索器登记的模型、版本、维度、端点与授权范围代理请求。外部凭据在持有机注入；按获准的执行作用域计费。记录服务端数据留存条件及可用删除凭据，本地日志仅记请求号、模型、用量和状态。详见[记忆检索器](ARCHITECTURE.md#记忆检索器) | 本机模型失联时语义工具单独返回错误及空证据，关键词和显式关系工具仍可分别调用。外部回执未知时按原请求核对。已获准发送的资料如有远端留存，销毁时登记删除回执或标明外部未证实；本地清理只证明受管副本 |
| 本地开源模型、训练程序；用户电脑或服务器 | 模型注册器按服务能力把基模与 LoRA 版本映射为具名模型，Ollama 只作普通推理（新版已不支持新建 LoRA 适配器）。LoRA 用 llama.cpp 加载，或在支持的 vLLM 版本注册具名适配器，记录实际权重摘要与切换回执。岗位 Harness 只收已验证的模型名。RAW 顾问工具另经宿主代理调用本机服务。[Ollama](https://docs.ollama.com/modelfile) · [vLLM](https://docs.vllm.ai/en/latest/features/lora/) · [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) 训练集关联行动、岗位、纠偏及删除范围。训练产生的新权重登记摘要、基模及来源，保留旧版可回退。私密偏好不打包发给工作 Agent | 显存不足、权重不兼容时报告实际原因，保持旧版本可选；不自动换云端。具体运行器、权重装载和 3B～7B 参数模型在目标硬件上的表现待实验 |
| 签名发布源；下载程序与清单 | 更新器校验签名、平台、摘要及对应批准合并的实际结果提交；自迭代时由本机更新器按该提交构建并签名；用户自托管镜像必须交付同一已签清单 | 网络或验签失败继续旧版本。活进程由守护程序管理。新版本与新权重各有回退指针 |

本机复核参考还包括旧仓 [Claude SDK 类型](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.284)、[Codex 进程树退出处理](https://github.com/Chaunyzhang/rawdesk-v1/blob/4bfa45779a0bc3ca9a598b03d8e9051e0bccccce/src/main/codex/app-server/codex-app-server-process-tree-kill.ts)、[agy 历史报文](https://github.com/Chaunyzhang/rawdesk-v1/blob/4bfa45779a0bc3ca9a598b03d8e9051e0bccccce/src/main/acp/fixtures/antigravity-v1-question.jsonl)。旧代码与旧夹具只用于查明故障窗口，新仓使用自行取得的样本与实现。
