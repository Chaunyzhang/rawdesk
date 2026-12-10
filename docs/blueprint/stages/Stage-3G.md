# Stage-3G — 世界模板、信箱与恢复执行契约

## 需要老板准备

| 最迟何时 | 准备什么 | 要看到的结果 |
|---|---|---|
| 产品联调前 | 产品侧备锁定引擎版本的桌面开发包；调度备同源 CLI/MCP、同协议两端、独立世界和本机健康对照 | 在独立实例建公司、打开 RAW、翻聊天、看费用和找老板的事。产品端字段对齐后再重装老板的开发实例。 |
| 阶段验收时 | 约 30 分钟本人窗口，Mac、已配对的原生 Windows 设备，Claude、Codex、agy 可用的测试身份及既有双账号组合；由老板在官方程序登录、确认授权或取消 | 在真实岗位交一份文件，发话途中插话、断线、换人后沿原单取件，查原账并亲自核对签注。未到场的原生平台和外仓事项按原阶段单列。 |

## 1. Authority

以 2026-12-07 确认的[阶段契约](../../architecture/stages/Stage-3G.md)为准。产品以产品主管工作树的最新版产品定义、原子、引擎原则和对齐记录中「记忆」「修复阶段之后的新阶段」「谷歌模型试用后改分工」为准。世界自己持有记忆原文，界面能说明厂商给了什么证据。普通同世界工作记录可主动查，私料、凭据与盲评按原授权核。只沿用预算、隐私与凭据、不可逆审批三个刹车。[产品定义](../../product/Product-Definition.md) · [产品原子](../../product/Product-Atoms.md) · [引擎原则](../../product/引擎原则.md) · [工程规范](../../architecture/ENGINEERING_STANDARDS.md#测试分层规模与时间预算)

## 2. Objective

老板新建世界后有一个 RAW；任何岗位都能直接找另一岗办事。岗位换人、信封已清或设备断开，仍能查原话、原件、投递结论和钱。十万封已处理后，叫醒只看本岗待办，聊天按页从记忆读，翻页期间也能收到新消息。

## 3. Entry State

1. 派工基线是**修复阶段全部合入后的同一个 build/int2**。本蓝图在 `9fe2e9d` 逐入口核对，已包含 F05、F07、del1、del2、F08 和 F08b。F12 交最终现场账本，del3 交已删除的新旧协商、对端回退及换版交接。调度在开工单登记实得 SHA、构建摘要、F12/F08b/del3 合入号，用该 SHA 重核下表各文件、符号与行号；本次核对号和改前测速号 `f280e38` 各供其用。
2. 对 del3 的预算缺周期回退（windowResetAtMs/isPriorWindow）、inbox_time_update 的 legacyResolved 清理、无现行写者的 inbox_legacy_account_reminders 视图/触发器核对交接结果。同时核 del3 的 A9：在其合入 SHA，execution/round-activity.ts 的 indexRoundControls 及 roundControlOriginals 标记、runtime/final-collection.ts 对它的导入和启动调用均已删除；byCommand 扫描另由 G06 接手。缺项退原责任人。F05 的同版本 PendingRecovery、F07 原号查询和未进写者证据、F08b 的草稿水位与现场短断言是本段输入。
3. 独立空库装当前定义；数据、计时、签名用独立实例。已有问题若在最终基线消失，重跑原失效条件并记录前置提交；该单接尚缺的行为。交付者不自行合并集成分支。[Stage-3F 蓝图](Stage-3F.md) · [现场账本](Stage-3F-缺陷账本.md)

## 4. Target State

| 从哪里查 | 退出时的事实 |
|---|---|
| 世界和岗位 | 一个内置 raw；模板装入和角色/节点出处可查。组、指派、任命、目录、范围各有自己的身份。 |
| 世界写者 | 业务与原文同笔发布；记忆失败可继续工作。最后一个依赖解除后，真删信封及专属行，留下不可变原文、引用和整信完成位置。 |
| 读侧 | 两条聊天入口、活动、老板事项、资产和设备按各自事实取数；首页/历史、实时/断线共用位置；私答受众和当前授权始终生效。 |
| 原轮和钱 | 未知可按原号查，已证未发才释放；同一意图一次开轮，结算/订正按原桶，换人及跨机不丢成果。 |

## 5. Scope

施工覆盖开源引擎、领域/存储、契约与生成器、CLI/MCP、原生确认、阶段测速与回归。公司是唯一交付模板。无节点模板只用于证明。Atom-126 的三项设置、检索、第二套模板、迁移和跨版本换版续跑不在本段。闭源 Chaunyzhang/rawdesk-desktop 由产品仓维护。

### 产品端要跟着改的

以下各行可单独贴到产品仓 issue。G16 已按当前实际代码与契约（工作树 `8a4d202af68d9629548711b556ade344f5258d91`（已含 #26、#30）合入最新 `build/int2` `1a570acf590cf9d6bebeda2e9c60e43dad9b6a28`（含 `f8fce65` 模型窗口 1000000；本单只在临时工作树里合并验证，不提交，由流水线合入）加 G16 第 5 轮改动（只改测试与本蓝图，不改产品代码），`artifactDigest=758489ba0c369709fb2c8445bb3ea7e99ad7747b69a96827348549de651dbfff`（`scripts/test-3f-performance.mjs` 对已构建工作树计算，测试文件不进摘要），及本单实测样本）补齐下表接口字段、CLI/MCP/双机四端样例、换 Agent 三模式与远端双轮续会话实录及锁版交付清单；产品仓锁版提交、构建摘要与实跑结果由产品维护者回填。闭源桌面联验待产品仓锁版构建就绪后执行（现存 `U07f`/`U07g` 仍为 `externalProductPending`）。

| 接面 | 产品端修改 | 两端联验样例 / 开源责任单 |
|---|---|---|
| 世界与组织 | 创建/打开读 `installedPresets`（`presetId`/`version`）、`nodes`、`roles`、具名 `relations` 和来源；老板会话固定使用 `owner/raw`（无 `ceo`）。临时岗显示 `initiatorRole` 与创建请求，不靠关系边推算。 | 公司重开、修改 RAW 材料、零节点测试世界退出 1–6、8；G04/G05/G12/G16；本地已证：`slice-3g-16/zero-node-work-and-deletion.slice.test.ts`、`slice-3g-16/zero-node-recovery.slice.test.ts`、`slice-3g-16/g18-zero-node-exit5-surfaces.slice.test.ts`、`slice-3g-04/world-roster.slice.test.ts`。 |
| 范围、钱、目录和设置 | 请求/筛选从 `businessId` 改为 `{ scope: 'world', worldId }` 或 `{ scope: 'node', worldId, scopeId }`。`AccountingSnapshot` 读取 `.node` / `.world` / `.accountWindows` 及各自 `LedgerScope.kind` 与单位。CLI 传 `--node <nodeId>`。原单、`OriginalSource`、`InboxItem`、`SystemMessage`、`ScopeGrant` 与资产取冻结 `scope`/`scopeId`。 | CLI 实测 `budget read --node <nodeId>`、`inbox list --node <nodeId>`；节点改额/清回无限、设备逐项授权与重开核账；G05/G07/G13；本地已证：`slice-3g-16/four-surfaces-delivery-status.slice.test.ts`、`task-i13/settings.test.ts`。 |
| 会话首读与翻页 | 将旧 `messages/replies/blindReplies/itemIds` 换成统一 `entries[]`，保留 `kind`（`message`/`roundReply`/`blindReply`/`ownerItem`）、`key` 及 `createdPosition`/`publishedPosition`/`position`。按 `{ worldId, role/caller, filter }` 保存游标 `nextCursor` 与 `position.watermark`。 | 首读取首页 `W` 与 `resumeAfter`，传 `read({ cursor: nextCursor })` 翻更早页（100/100/50，末页 `complete: true`）；未翻到的旧项更新按键暂存；G11；本地已证：`slice-3g-11/chat-pagination-and-reconciliation.slice.test.ts`。 |
| 实时与草稿 | `conversation.subscribe` 用 `{ after: resumeAfter }` 开始，断线重连用 `{ after: through }`（支持 `{ commitSequence, ordinal }` 或 `atCommitEnd: true`）。增量条目、回执与轮变化按位置应用后推进断点；`speechDraft` / `timing` 不推进断点。`mailState: 'processed'` 表示整信在记忆完成、逐岗明细已清除。 | 同笔 101 项、ordinal 99 断点重连、分页间真删、保存点失败补记、终稿替换草稿与迟报去重；G06/G11/G15；本地已证：`task-3g-16/per-reader-post-deletion.test.ts`。 |
| 投递查询与派单详情 | `conversation.deliveryStatus` 契约返回 `{ messages, processed, corrections, peerDeliveries?, position }`：`messages` 仅含在途轮内投递；`processed` 返回 `{ messageId, conversationId, completedPosition }`（无 `roles`）；`corrections` 取 `corrects` 关系。**已删去 `processedThrough`。** `assignments.read` 解引用规范原文 `recordId` 与正文字段。 | 同一消息号依次查在途、真删 `processed`、迟到 `inFlight` 重报、更正与跨世界不可见/拒访；G08/G14/G15/G16；本地已证：`task-3g-16/contract-236-and-mcp.test.ts`、`slice-3g-16/four-surfaces-delivery-status.slice.test.ts`。 |
| 跨机终态 | 两端统一切 `PeerMailAcknowledgement`（`state: 'inFlight' \| 'processed'`）。按 `{ source, sourceGeneration, commandId }` 查 `peerDeliveries[]`，已办完含收端 `completedPosition` 且不含 `roles`；流确认读 `confirmedThrough` / `gaps`；附件按 `AssetRef` 与传输进度读。 | 双端真删后两端按原号查到同一收端 `completedPosition`、重放过期 `inFlight` ACK 零回退、撤信任后保留本地完结记录并拒远端查询；G14/G16；本地已证：`slice-3g-14/terminal-ack.slice.test.ts`、`slice-3g-16/four-surfaces-delivery-status.slice.test.ts`。 |
| 换 Agent | 两个入口（`occupancy.selectAgent`、`occupancy.replace`）同选 `mode: 'carry' | 'summary' | 'clear'`。岗位 `occupancy.status` 返回 `summaryHandoff: { handoffId, phase: 'waiting' | 'opening' | 'writing' | 'ready' | 'applied' | 'failed', occupancyGeneration?, reason? }`；按 `params.handoffId` 读终态，`applied` 带新代次，`failed` 带精确原因（如 `inputTooLarge`）；普通远端连轮读 `execution.vendorRound`（`vendorSessionId` 复用、`vendorConnectionGeneration` 递增）与 `execution.launchRecord`（旧 `launchId` 标 `retired`）。 | 远端两普通轮复用、`carry / summary / clear`、忙岗 `waiting` 滞留信免入摘要并在 `handoffInput` 删除后仍留 `memory.original`、`inputTooLarge` 保全稿不换代并改选 `clear` 接班、零节点 Owner/Role CLI/MCP 退出 5 与三方原账归零均已本地实证：`slice-3g-16/g18-{remote-rounds-and-handoff,remote-exit5-modes,remote-summary-and-failure,remote-summary-fallback,zero-node-exit5-surfaces}.slice.test.ts`；三家真实账号及 Mac/Windows 真机现场交第 10 节 F。 |
| 岗位活动 | `activity.query` 返回首页最近百事件及单岗/全局真实快照，历史翻页用 `cursor`（固定 `W`）。`activity.subscribe` 按 `{ after }` 返回 `events / from / through / caughtUp`。 | 单岗与全局首读、历史翻页、断开按原水位重连并在真删信后重开恢复；G10/G16；本地已证：`slice-3g-10/activity-stream.slice.test.ts`、`task-3g-16/per-reader-post-deletion.test.ts`。 |
| 本人确认与产品锁版 | 采用新 `{ targetId, targetVersion, currency, before, after, operationDigest }` 与规范签名字节；保持 CLI/批量本人确认与桌面预算单改通道。产品仓须将锁版 `revision`、`buildId`、`artifactDigest` 与 `U07f/U07g` 实测回填 F12。 | macOS `RawDeskKeyAgent`（`0.11s` 编译）与 Windows/Linux `review-source.h` 签名同源校验已在 `slice-3g-07/signers-parity.slice.test.ts` 与 `product-paths-and-cleared-mail.slice.test.ts` 通过；替换目标与取消均零写。待产品锁版包后安排重装与 `U07f/U07g` 实跑；G05/G07/G16。 |

#### 契约第 236 行、退出 5 与 Section 5 可重放命令及真实实测报文样例

以下样例取自 G16 第 4 轮在 `0a4df9f`（`d6834b5` 加第 4 轮改动）上的实跑输出；第 5 轮在工作树 `8a4d202af68d9629548711b556ade344f5258d91`（已含 #26、#30）合入最新 `build/int2` `1a570acf590cf9d6bebeda2e9c60e43dad9b6a28`（含 `f8fce65` 模型窗口 1000000；本单只在临时工作树里合并验证，不提交，由流水线合入）加 G16 第 5 轮改动（只改测试与本蓝图，不改产品代码），`artifactDigest=758489ba0c369709fb2c8445bb3ea7e99ad7747b69a96827348549de651dbfff`（`scripts/test-3f-performance.mjs` 对已构建工作树计算，测试文件不进摘要）上重跑，产出样例的 [four-surfaces-delivery-status.slice.test.ts](../../../apps/supervisor/test/slice-3g-16/four-surfaces-delivery-status.slice.test.ts)、[contract-236-and-mcp.test.ts](../../../apps/supervisor/test/stage-3/task-3g-16/contract-236-and-mcp.test.ts)、[g18-remote-rounds-and-handoff.slice.test.ts](../../../apps/supervisor/test/slice-3g-16/g18-remote-rounds-and-handoff.slice.test.ts) 与 [g18-zero-node-exit5-surfaces.slice.test.ts](../../../apps/supervisor/test/slice-3g-16/g18-zero-node-exit5-surfaces.slice.test.ts) 全部重新执行通过（闭源桌面端列为锁版联验待填）：

1. **Owner CLI（本地主实例）**：
   - `--node` 范围快捷读：`rawdesk budget read --instance <instId> --node <nodeId>`、`rawdesk inbox list --instance <instId> --node <nodeId>`；
   - 组织/活动/对话首读：`rawdesk organization list-workers --instance <instId> --target '<WorldAddress>' --params '{}'`、`rawdesk activity query --instance <instId> --target '<WorldAddress>' --params '{"roleId":"<roleId>"}'`、`rawdesk conversation read --instance <instId> --target '<RoleAddress>' --params '{"conversationId":"desk/<roleId>"}'`；
   - 投递态核验：`rawdesk conversation delivery-status --instance <instId> --target '<RoleAddress>' --params '{"commandId":"<sendCommandId>"}'` —— 在途期返回 `messages: [{ state: "queued" | "dispatching" | "vendorAccepted" | "consumed" | "nextRound" | "needsReconciliation" }]`、无 `processedThrough`；经真实 `letterCompletion` 真删后返回 `messages: []`、`processed: [{ messageId, conversationId, completedPosition: { commitSequence, ordinal } }]`（无 `roles` 字段）；迟报重放仍维持同一 `processed` 终态；Owner 更正后返回 `corrections[]`。
   - 退出 5 摘要发起：`rawdesk occupancy replace --instance <instId> --target '<RoleAddress>' --params '{"occupancyGeneration":1,"selection":{"accountRef":"<accRef>","driverId":"codex","model":"fixture-model"},"mode":"summary"}'`。
   - **实测抓包（在途态 Owner CLI）**：

```json
{
  "request": { "method": "conversation.deliveryStatus", "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "bb8295ca9434dfbbda458cf4c26bc4021903979a355b67f5ebc9db789b9e5a94", "roleId": "reviewer" }, "params": { "commandId": "c195f8e3-3034-44dc-a83e-caedcc3cb5dc" } },
  "response": {
    "messages": [{ "commandId": "c195f8e3-3034-44dc-a83e-caedcc3cb5dc", "message": { "messageId": "m-flight", "conversationId": "direct/[\"raw\",\"reviewer\"]", "role": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "bb8295ca9434dfbbda458cf4c26bc4021903979a355b67f5ebc9db789b9e5a94", "roleId": "reviewer" } }, "state": "queued" }],
    "processed": [],
    "corrections": [],
    "position": { "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "bb8295ca9434dfbbda458cf4c26bc4021903979a355b67f5ebc9db789b9e5a94", "roleId": "reviewer" }, "filter": { "commandId": "c195f8e3-3034-44dc-a83e-caedcc3cb5dc" }, "connectionGeneration": 1, "complete": true, "watermark": 13, "snapshotId": "a5f5f868-444a-4d37-9e8c-5a04e0936603" }
  }
}
```

2. **Role CLI（带岗位会话令牌 `RAWDESK_SESSION_TOKEN` + `RAWDESK_ROLE` 走 `session.query` / `session.command`）**：
   - 投递态查询：`RAWDESK_SESSION_TOKEN=<secret> RAWDESK_ROLE='<RoleAddress>' rawdesk conversation delivery-status --instance <instId> --target '<RoleAddress>' --params '{"commandId":"<sendCommandId>"}'` —— 同世界工作查询返回与 Owner CLI 同构的 `messages[]` / `processed[]`（无 `roles`）与 `corrections[]`；跨世界 `target` 报 `ACCESS_DENIED`；
   - 退出 5 `carry` 改绑：`RAWDESK_SESSION_TOKEN=<secret> RAWDESK_ROLE='<RoleAddress>' rawdesk occupancy bind-account --instance <instId> --target '<TargetRoleAddress>' --expected-version <v> --params '{"scope":{"scope":"world","worldId":"<worldId>"},"occupancyGeneration":2,"selection":{"accountRef":"<accRef>","driverId":"codex","model":"fixture-model"},"mode":"carry"}'`。

3. **MCP HTTP JSON-RPC（`POST /<sessionTokenPath>`，`createSessionTools` + `sessionHttpReply`）**：
   - 已测工具：`conversation_delivery_status`、`occupancy_status`、`occupancy_select_agent`（及契约定义之 `conversation_read`、`activity_query`、`assignments_read`、`organization_list_workers`、`occupancy_bind_account`、`occupancy_replace`）；跨世界令牌请求返 `isError: true` + `ACCESS_DENIED`，失效/撤销令牌返 HTTP `403`；
   - **实测抓包（真删后 MCP `conversation_delivery_status`，取自 `four-surfaces-delivery-status`；零节点 `occupancy.replace` 摘要交接后 MCP `occupancy_status` 按 `handoffId` 读到的 `summaryHandoff` 终态，取自 `g18-zero-node-exit5-surfaces`）**：

```json
{
  "request": { "tool": "conversation_delivery_status", "arguments": { "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "bb8295ca9434dfbbda458cf4c26bc4021903979a355b67f5ebc9db789b9e5a94", "roleId": "reviewer" }, "params": { "commandId": "c195f8e3-3034-44dc-a83e-caedcc3cb5dc" } } },
  "response": {
    "messages": [],
    "processed": [{ "messageId": "m-flight", "conversationId": "direct/[\"raw\",\"reviewer\"]", "completedPosition": { "commitSequence": 30, "ordinal": 0 } }],
    "corrections": [],
    "position": { "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "bb8295ca9434dfbbda458cf4c26bc4021903979a355b67f5ebc9db789b9e5a94", "roleId": "reviewer" }, "filter": { "commandId": "c195f8e3-3034-44dc-a83e-caedcc3cb5dc" }, "connectionGeneration": 1, "complete": true, "watermark": 35, "snapshotId": "96d03e26-7df6-4e14-8a38-8485154d2b3b" }
  }
}
```

```json
{
  "request": { "tool": "occupancy_status", "arguments": { "target": { "deviceId": "local", "instanceId": "g16-zexit5-f09bdac8", "worldId": "55568f8561a2f87019219b8131bafa205de4b997eab02251c92111f371ff5066", "roleId": "worker" }, "params": { "handoffId": "f91b4dba-f3d8-453e-b541-d69c23a6922f" } } },
  "response": {
    "commitSequence": 51,
    "role": { "deviceId": "local", "instanceId": "g16-zexit5-f09bdac8", "worldId": "55568f8561a2f87019219b8131bafa205de4b997eab02251c92111f371ff5066", "roleId": "worker" },
    "paused": false,
    "occupancyGeneration": 2,
    "summaryHandoff": { "handoffId": "f91b4dba-f3d8-453e-b541-d69c23a6922f", "phase": "applied", "occupancyGeneration": 2 }
  }
}
```

4. **配对双机查询与 G18 远端双普通轮续会话（`worldA ↔ worldB` + `world ↔ executor`）**：
   - 按原发信 `{ source, sourceGeneration, commandId }` 经 Owner CLI / Role CLI / MCP HTTP `conversation.deliveryStatus` 读取 `peerDeliveries[]`；双端真实 `letterCompletion` 真删后两端均返回 `state: "processed"` + 收端 `completedPosition`（无 `roles`），向发端重放旧 `state: "inFlight"` 的 `devices.acknowledgeMail` 返回 `{ received: true }` 且 `devices.peerSendState` 零回退，撤信任 `paired: false` 后收端经真实重启仍保留本地终态并拒远端 `devices.lookupMail`；
   - **实测抓包（配对 `paired-a` 真删后经 CLI 查询 `peerDeliveries`）**：

```json
{
  "request": { "method": "conversation.deliveryStatus", "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "paired-a", "roleId": "editor" }, "params": { "source": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "paired-a" }, "sourceGeneration": 1, "commandId": "peer-assignment" } },
  "response": {
    "messages": [],
    "processed": [],
    "corrections": [],
    "position": { "target": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "paired-a", "roleId": "editor" }, "filter": { "source": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "paired-a" }, "sourceGeneration": 1, "commandId": "peer-assignment" }, "watermark": 11, "connectionGeneration": 1, "complete": true, "snapshotId": "[\"local\",\"g16-c236-525e3192\",\"paired-a\",1,\"peer-assignment\"]" },
    "peerDeliveries": [{ "mail": { "source": { "deviceId": "local", "instanceId": "g16-c236-525e3192", "worldId": "paired-a" }, "target": { "deviceId": "peer-b", "instanceId": "inst-b", "worldId": "paired-b" }, "sourceGeneration": 1, "sourceSequence": 1, "commandId": "peer-assignment", "sourceCommitSequence": 5, "paramsDigest": "4a7b58d2b243bb8675d6ae7b802eae6036069376a874ae8add94dc5d57f116e8", "targetCommitSequence": 4 }, "confirmedThrough": 1, "gaps": [], "state": "processed", "completedPosition": { "commitSequence": 6, "ordinal": 0 }, "waitingForPeer": false, "sendStatus": "confirmed", "attachments": [] }]
  }
}
```

   - **实测抓包（G18 远端同一岗位连续两个普通轮复用 `vendorSessionId` 双实例实录）**：

```json
{
  "world": { "deviceId": "mac", "instanceId": "instance", "worldId": "studio" },
  "executor": { "deviceId": "worker", "instanceId": "blue" },
  "role": { "deviceId": "mac", "instanceId": "instance", "worldId": "studio", "roleId": "cc3ee200-5541-4b3f-8df5-42b9778677d8" },
  "vendorSessionId": "1337ff90-23ec-4cdb-b010-ab9a9df12f16",
  "round1": { "attemptId": "64da773f-7540-42f1-975a-cc032353a0a3", "launchId": "b130c151-b4b2-4653-bc1c-37991e27e538", "generation": 1, "reply": "noted" },
  "round2": { "attemptId": "3458e84a-1ae6-4a18-8925-8bcc26ab2a6d", "launchId": "21e74cb2-5141-4d0c-9c9e-b9e9f32905f8", "generation": 2, "reply": "word: 青柠" },
  "resumedEvents": [{ "pid": 16564, "driver": "codex", "event": "resumed", "thread": "1337ff90-23ec-4cdb-b010-ab9a9df12f16", "otherHolders": [] }],
  "usageOutputTokens": [[7], [7]]
}
```

5. **闭源桌面端（待产品仓锁版联验）**：按上表契约升级后，须在同一锁版包核实界面在途计数、已删信无 `roles` 残留、`corrections`、换 Agent `summaryHandoff` 状态与跨机 `peerDeliveries` 显示及 `U07f`/`U07g` 原生表现。

## 6. Traceability

| 契约退出 | 施工 → 验证 | 保住的原义 |
|---|---|---|
| 1，7 的模板/范围 | G03/G04/G05/G07 → 公司及零节点世界 | Requirement-3、8；Atom-52、111、113、119、121、126、127、129–131。模板不能赋权，任命可换，原归属可追。 |
| 2–5，7 的协作/纠偏 | G08/G09/G12 → 每例独立的最小世界 | Requirement-2、5；Atom-31、32、54、58、59、88、92、93、109、117。传话、汇报、交货各归原处。 |
| 5 的三种交接与远端续会话 | G12、G18 → 接班首轮和同岗远端普通两轮，G16 → 三家及双机现场 | Requirement-1「能连续运行几个月，重启后接着做」、Atom-70。核首轮提示词、摘要原文、原轮账和远端第二轮的会话连续性。 |
| 6，10 | G09/G13/G14 → 六类故障、双实例及原账 | Requirement-1、8、13；Atom-3、4、5、51、69、91、99、107、116、125。本人批准、实际执行和费用各有证据。 |
| 8，9 | G01/G06/G08/G09/G10/G11/G14/G15 → 真删后逐入口读取 | Requirement-1、4、6；Atom-58、61、67、73、88、93、109、117。原文与实际受众保真，收件、消费和办完可区分。 |
| 11 | G04/G05/G06/G15 → 新库、旧库拒绝、两端签注 | 新契约一份，SQL 定义与版本同步。 |
| 12 | G02 和各热路径作者 → 每段正式测速 | 三格加积压格、F11、原始计划与计数逐格判定。 |
| 13、直接回归 | G07/G17/G16 及各接口作者 → 第 5 节联调与 F | F12 所有现场的失败条件、原层级与外仓义务逐项留证。 |

## 7. Slices

| Slice | 可独立验收的能力 | 本片 Task（波次） | 本片最后候选的 C/D 证据 |
|---|---|---|---|
| 1 | 公司与最小世界从同一入口创建、重开，以显式范围开工 | G01、G02、G03、G17、G04、G05（1–3） | 核唯一 RAW、对象来源、任命/预算/授权及新库。G17 在并行常跑集复验故障重放 ≤5 秒。用 G05 的生产审阅源和新版范围参数过构建与 U14。 |
| 2 | 业务提交即有原文，岗位按在途输入开轮，活动按页续读 | G06、G07、G08、G09、G10（4–5） | 验保存点失败与补记、共同鉴权、原轮部分消费和活动断点；用独立样库查已清信的原件。执行 G07 的同源原生审阅证明。 |
| 3 | 聊天可续读，同级岗位能交办、恢复并按原号确认两端结果 | G11、G12、G13、G14（6–8） | 两个独立根经公开操作交货，核分页、原轮与账桶、已知完成位置的确认和乱序重报。可控样本供应终态，不依赖后片的自动删除。 |
| 4 | 最后依赖解除即真删，两端办完仍可取回原文和成果 | G15、G18、G16（9–11） | C/D 用小库验证自动删除前后崩溃、跨片读口与断点，另验原设备写摘要、目标设备接班、失败改选及远端连续两个普通轮；G16 交最终候选。调度在阶段收尾另跑完整矩阵与 F 现场。 |

第 1 片含六张施工单。依工程规范，调度将同波 G02 和 G17 的交付放在同一候选，按两单改动的并集过一次 B，保留常跑集并行负载及两单各自的 A、审查和结果归属；本片共五次交付 B。按 1 → 2 → 3 → 4 顺序收口，每片只消费本片和已完成片的产物。每片 C/D 使用当片最后的候选。片末测速调用 F11 的 `--mode slice`，只计原三批，D 合计 ≤8 分钟，每片总计 ≤25 分钟。首次真实删除及跨片复核在第 4 片。十万档与 96 封积压的独立段末入口见第 10 节。

## 8. Execution Graph

每行是一张派工单。除显式列出的 GPT 单，施工由 Hydrogen 承担；Neon 审查。已经有前置任务的波次，从交接后的实际集成 SHA 开工。下表把有意串行的公共文件写窗也计入依赖。

| 波次 | Task | Slice | 前置 Task | 派给谁 | 交付 |
|---|---|---|---|---|---|
| 1 | G01 | 1 | 阶段入口 | Hydrogen | 分开入口中的读写职责 |
| 1 | G02 | 1 | 阶段入口 | Hydrogen | 把改前探针接进长期测速入口 |
| 1 | G03 | 1 | 阶段入口 | Hydrogen | 定义公司清单与无层级测试材料 |
| 1 | G17 | 1 | 阶段入口 | Hydrogen | 把并发常跑集中的故障重放压回 5 秒 |
| 2 | G04 | 1 | G01、G03 | Hydrogen | 从世界创建走到真实岗位名册 |
| 3 | G05 | 1 | G04 | Hydrogen | 一次切换范围、生成契约和所有直接调用方 |
| 4 | G06 | 2 | G01、G02、G05 | Hydrogen | 在世界写事务发布记忆和盲评来源 |
| 4 | G07 | 2 | G05 | Hydrogen | 验证三套原生设置确认与签名 |
| 5 | G08 | 2 | G06 | Hydrogen | 把等待、老板卡与资产改为按业务原件读取 |
| 5 | G09 | 2 | G06 | Hydrogen | 按岗取在途输入，保留原轮消费证据 |
| 5 | G10 | 2 | G06 | Hydrogen | 按事件和岗位读取活动页及增量 |
| 6 | G11 | 3 | G06、G08、G10 | Hydrogen | 把两条聊天读路径接到记忆分页与变更流 |
| 6 | G13 | 3 | G05、G09 | GPT（Astra max） | 核对原轮恢复、额度周期和逐桶结算 |
| 7 | G12 | 3 | G05、G08、G09、G11 | Hydrogen | 取消组织上级判定，按原事项交办与接班 |
| 8 | G14 | 3 | G08、G09、G11、G12、G13 | GPT（Astra max） | 两端按原号确认整信终态和附件 |
| 9 | G15 | 4 | G02、G06、G08、G09、G10、G11、G12、G14 | Hydrogen | 按真实依赖完成整封信的物理删除 |
| 10 | G18 | 4 | G12、G13、G14、G15 | GPT（Astra max） | 摘要交接与远端续会话 |
| 11 | G16 | 4 | G02、G07、G12、G13、G15、G17、G18 | Hydrogen | 交割接表、测速证据和逐项现场结果 |

G18 的文件移交和收尾顺序如下，其余前置见上表。

```mermaid
flowchart LR
  G12 -->|交接材料和在岗命令| G18
  G13 -->|原账号开轮和结算| G18
  G14 -->|生成契约和 MCP 说明| G18
  G15 -->|轮终和世界写者| G18
  G18 -->|三种交接及远端普通两轮样例| G16
```

最长依赖链 11 项，例如 G01 → G04 → G05 → G06 → G10 → G11 → G12 → G14 → G15 → G18 → G16。估时按最多三张独立施工单并行、同机门槛排队、每波含一轮审查计，修复阶段交接后约 8–11 个工作日；等待产品锁版、本人或真机窗口的日历时间另计。

### 公共文件的唯一写入者

按下表从左至右移交同一个文件；只有一个单号的文件由该单独占。表与第 9 节使用仓库相对路径，花括号逐文件展开。`generated/**` 只授权从当次 schema 重生成受影响的类型与校验器；任务专属 test 目录只放该单的证明。G05 的范围/类型消费者按基线列出，只改直接使用本次变更形状的位置。既有测试专项按派工 SHA 展开。在仓库根运行下列 git grep：列内命中的文件仅允许适配本次割接的实参、样本和类型引用，原公开行为及失败条件随原现场复验。最终基线如使路径改名、增减或改归 del3，调度在派工前同时更新本表和对应任务，独占窗随实际路径交接。

| 文件（相同写窗合列） | 唯一写入者，按波次移交 |
|---|---|
| `apps/engine/test/stage-2/task-25/placement.test.ts` | G04 → G05 → G18 |
| `apps/engine/src/execution/{peer-placement.ts,round-control.ts}`、`apps/supervisor/src/peer-round-route.ts`、`apps/engine/test/stage-3/task-3g-18/**`、`apps/engine/test/slice-3g-18/**` | G18 |
| `apps/engine/test/slice-3g-18/memory-vendor.cjs` | G18 → RES1 |
| `apps/engine/test/slice-3g-18/**`（含 `live.ts`、`two-nodes.ts`、`memory-vendor.cjs`；只改测试的等待方式和起停顺序，不放宽时限和断言，协调 556） | G18 → RES1 → SL18 |
| `apps/engine/src/execution/schedule.ts`（远端首轮回执落库后解除该座位的 `deferred`、清掉空转的 `retryPeers`）、`apps/engine/src/execution/round-admission.ts`（只限 `remoteReceipt` 返回 `retry` 的那条路）（SL18 停工上报的生产缺陷：远端每两轮之间白等 5 秒墙钟，协调 557） | SL18 |
| `apps/engine/test/stage-3/task-sl18/**`（协调 557） | SL18 |
| `apps/supervisor/src/start-tree.ts`、`packages/process-platform/native/macos/process-identity.c`、`packages/process-platform/native/linux/identity.rs`、`packages/driver-codex/src/app-server.ts`、`apps/supervisor/test/stage-3/task-res1/**`（G18 复审后转单，协调 542：厂商秒退时续开被拒不丢、Codex 错线程按原因报） | RES1 |
| `packages/process-platform/src/{darwin/process-identity.ts,process-identity.ts,tree-identity.ts}`、`apps/driver-host/src/reattach.ts`、`apps/tree-proxy/src/control.rs`、`packages/driver-codex/test/stage-3/task-res1/**`、`apps/driver-host/test/stage-3/task-res1/**`（RES1 盘点后补，协调 546） | RES1 |
| `apps/engine/test/stage-3/task-i26/**`（开源仓 #26：给老板说话只留一条路，协调 543） | I26 |
| `apps/driver-host/test/stage-3/task-i27/**`、`apps/engine/test/stage-3/task-i27/**`（开源仓 #27：后台子代理，先出方案，实现写面按批准的方案补登记，协调 543） | I27 |
| `presets/default/**`（只删岗位级业务规则，如有）、`packages/domains/organization/test/stage-3/task-org1/**`、`apps/engine/test/stage-3/task-org1/**`（开源仓 #20 收尾、#22，协调 544） | ORG1 |
| `apps/engine/test/stage-2/task-4/fixture.ts`（协调 548：只删模型配置字面量里的 harness、reasoningEffort） | ORG1 |
| `apps/engine/src/execution/work-commands.ts` | G12 → DLG1 |
| `apps/engine/src/mcp/server.ts` | G01 → DLG1 |
| `apps/engine/test/stage-3/task-delegate/**`、`presets/default/roles/worker.json`（只改 contextHint 一句，与 ORG1 并行例外）（开源仓 #30 派活一步到位，产品提交、研发审查合入，协调 550） | DLG1 |
| `packages/driver-claude/src/{control.ts,activity.ts,events.ts,pre-tool.ts}`、`apps/driver-host/src/{permission.ts,child-observations.ts,subagent-text.ts,checkpoint.ts,session.ts,claude-host.ts,reattach.ts,sessions.ts}`、`apps/supervisor/src/{host-tools.ts,host-session.ts}`、`packages/system-integrations/src/git/managed-tools.ts`、`packages/command-runtime/src/managed-action.ts`、`apps/engine/src/execution/{managed-tool-admission.ts,approval-commands.ts,provider-requests.ts}`（I27 第 2a 段：后台子代理在父轮结束后的审批闭环；`subagent-text.ts` 新建，集中放新句子；前任归属见各自原行，RES1、G05 等均已合入，协调 554） | I27 |
| `apps/engine/src/execution/dispatch.ts`（只改第 241 行附近，接收重连后的 `driver.meterReading`）、`apps/engine/src/execution/round-activity.ts`（只改 `sourceDomains` 与 `sequence` 两处）（协调 554） | I27 |
| `packages/driver-claude/test/stage-3/task-i27/**`、`apps/driver-host/test/stage-3/task-i27/**`、`apps/supervisor/test/stage-3/task-i27/**`、`apps/engine/test/stage-3/task-i27/**`、`apps/supervisor/test/slice-i27/**`（协调 554） | I27 |
| `apps/engine/test/stage-3/task-i23/**`、`apps/driver-host/test/stage-3/task-i23/**`、`apps/supervisor/test/stage-3/task-i23/**`、`apps/driver-host/test/slice-i23/**`、`packages/driver-{claude,codex,agy}/src/models.ts`（新建，含各自 package.json 导出）、`apps/driver-host/src/{model-probe.ts,main.ts,vendor-session.ts}`、`apps/supervisor/src/{vendor-hosts.ts,agent-discovery.ts,agent-inventory.ts,account-probe.ts}`、`apps/engine/src/execution/agent-models.ts`（新建）（开源仓 #23 第一批：只读模型表，协调 547） | I23 |
| `packages/contracts/schema/{base.json,harness.json,round.json,organization.json}`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/world-db.ts`、`packages/domains/occupancy/src/{accounts.ts,attempt.ts,handoff.ts}`、`packages/command-runtime/src/{account-commands.ts,occupancy-commands.ts,organization-commands.ts}`、`apps/engine/src/execution/{agent-models.ts,account-config.ts,round-config.ts,round-preparation.ts,open-round.ts,peer-placement.ts,role-agent.ts,agent-commands.ts,role-input.ts}`、`apps/supervisor/src/{vendor-hosts.ts,peer-host.ts}`、`apps/driver-host/src/{vendor-session.ts,vendor-adapter.ts}`、`packages/driver-claude/src/sdk.ts`、`packages/driver-codex/src/app-server.ts`（I23 第二批：选档、校验、存储、开轮下发；`organization.json` 删 `NamedConfiguration.model`、`role-input.ts` 去掉第二条选模型的路；`packages/contracts/generated/**` 随契约重生成，并行例外；前任归属见各自原行，均已合入，协调 555） | I23 |
| `apps/engine/src/execution/placement.ts`（只改查模型表端口和 `resolveTarget` 带档，`carrySettings` 与窗口相关行不碰）、`apps/engine/src/execution/handoff-worker.ts`（只改第 160–161 行带档）（协调 555） | I23 |
| `packages/contracts/test/stage-3/{task-1a,task-1b}/migration.test.ts`、`packages/sqlite-store/test/stage-3/task-3g-06/atomic-publication.test.ts`、`packages/sqlite-store/test/stage-3/task-del2/schema-ddl.test.ts`（只把核对的库版本号 19 改成 20）；`apps/engine/test/stage-2/task-2/organization.test.ts`、`apps/engine/test/stage-2/task-4/fixture.ts`、`apps/engine/test/stage-3/task-delegate/delegate.test.ts`、`apps/engine/test/stage-3/task-dsp1/{final-reader-wiring,readiness-and-dispatch}.test.ts`、`apps/engine/test/stage-3/task-i19/organization-notice.test.ts`（只删配置字面量里的 `model`）（协调 555） | I23 |
| `packages/domains/organization/test/stage-3/task-org1/org1-rules-and-dirs.test.ts`（只删配置字面量里的 `model`，跟着删 `NamedConfiguration.model`；用例名和断言不动）（协调 558） | ORG1 → I23 |
| `packages/domains/occupancy/test/stage-3/task-i23/**`、`packages/command-runtime/test/stage-3/task-i23/**`、`packages/sqlite-store/test/stage-3/task-i23/**`、`packages/driver-claude/test/stage-3/task-i23/**`、`packages/driver-codex/test/stage-3/task-i23/**`（协调 555） | I23 |
| `packages/contracts/schema/harness.json` | G05 → G18 → I23 |
| `apps/engine/src/execution/agent-commands.ts` | G05 → G12 → I23 |
| `apps/driver-host/src/vendor-adapter.ts` | G18 → I23 |
| `apps/engine/src/execution/archive-worker.ts`（新建，可删）、`apps/engine/test/stage-3/task-worker-close/**`、`**/test/stage-3/task-wclose/**`（开源仓 #33 接手：收回临时 Worker 只留一条路，协调 560） | WCLOSE |
| `packages/command-runtime/src/{assignment-commands.ts,group-commands.ts,occupancy-commands.ts,ports.ts,work-ports.ts,harness-ports.ts,peer-outbox.ts,peer-inbox.ts,inbox-commands.ts}`、`packages/contracts/schema/{harness.json,work.json}`、`packages/contracts/schema/base.json`（只加 `FailedReceipt.hint`）、`packages/contracts/generated/**`、`packages/contracts/src/harness.ts`、`packages/device-transport/src/local.ts`、`packages/domains/conversations/src/{mailbox.ts,members.ts}`、`packages/domains/organization/src/workers.ts`、`packages/sqlite-store/src/writer.ts`、`apps/engine/src/runtime/mail-routes.ts`（协调 560）、`packages/domains/conversations/src/delivery.ts`、`packages/sqlite-store/src/group-read.ts`（只改已收回 Worker 的旧未读投递在读模型里不算未读、不挡整信完成，原始投递行不动，协调 562） | I23 → WCLOSE |
| `apps/engine/src/main.ts`（只改 `organization.archive` 装配）、`apps/engine/src/mcp/tool-schema.ts`（只更正 `occupancy.close`、`organization.archive` 两条说明里的事实）、`apps/engine/src/execution/wake.ts`（只改收回 Worker 时的唤醒清理）、`apps/engine/src/execution/handoff-worker.ts`（只改 `perform()` 重试续推和收回 Worker 的唤醒收尾）、`docs/architecture/ARCHITECTURE.md`（只改「从消息到交付」里收回那段）（协调 560） | WCLOSE ∥ HB1（并行例外：同文件不同段） |
| `packages/domains/occupancy/src/{handoff-input.ts,context-calibration.ts}`（后者新建）、`apps/engine/src/execution/handoff-material.ts`、`apps/engine/src/execution/placement.ts`（只改 `carrySettings`）、`apps/engine/src/execution/handoff-worker.ts`（只改交接预算那几行，开工按合入后行号重核）、`docs/architecture/{EXTERNAL_SERVICES.md,stages/Stage-3G.md}`、`docs/architecture/ARCHITECTURE.md`（只写交接预算规则那段）、`packages/domains/occupancy/test/stage-3/task-hb1/**`、`apps/engine/test/stage-3/task-hb1/**`（交接预算按驱动标定估算，协调 553、560） | I23 → HB1 ∥ WCLOSE |
| `apps/driver-host/src/{claude-host.ts,session.ts}`（I23 第三段：Claude 选官方默认时真正不传模型）、`apps/engine/src/execution/{agent-models.ts,account-config.ts,round-config.ts}`（I23 裁决 r5 四条）（协调 560）、`packages/driver-claude/src/{sdk.ts,reattach.ts}`（只改 `model` 可省略、省略时不传给 SDK）、`packages/domains/occupancy/src/accounts.ts`（只删 `ModelFacts.officialDefault`）（协调 561） | I27 2a → I23 第三段 → I27 2b |
| `apps/engine/src/execution/triggers.ts`（只改恢复时跳过已收回 Worker：occurrence、unsent 两处查询，已合入，协调 563） | G05 → G09 → WCLOSE → I27 |
| `packages/contracts/schema/devices.json`、`packages/contracts/schema/base.json`（只改「空收件人＝发给老板」的说明文字）、`packages/contracts/generated/**`（随契约重生成，并行例外）、`docs/architecture/ARCHITECTURE.md`（只改「给老板传话」那一句）、`apps/engine/test/stage-3/task-i26/owner-reply-route.test.ts`、`apps/engine/test/stage-3/task-dsp1/readiness-and-dispatch.test.ts`、`packages/driver-claude/test/stage-3/task-i23/effort.test.ts`（合入后的小尾巴，前任 I26、DSP1、I23、WCLOSE 均已合入，协调 564） | CLN1 |
| `apps/engine/test/stage-3/task-11/**`（附件测试抗负载，只改测试，协调 565） | FLK1 |
| 删 `occupancy.bindAccount` 公开入口：`git grep -l bindAccount` 盘出的 37 个文件（`harness.json`、`tool-schema.ts`、`apps/cli/src/tool.ts`、`operation-groups.ts`、`work-commands.ts`、`placement.ts`、`final-reader.ts`、`handoff-worker.ts`（只改第 326 行附近）、`account-commands.ts`、`harness-ports.ts`、`occupancy-commands.ts`、`packages/domains/occupancy/src/handoff.ts`、`docs/architecture/stages/Stage-3G.md` 和用到它的测试、夹具、`scripts/performance/3g/seed-core.mjs`），`packages/contracts/generated/**` 只重生成 `harness.json` 部分，与 CLN1、I27 2b 并行例外；不含蓝图（协调 567）；补 `apps/engine/test/stage-3/task-iorg/organization.test.ts`、`apps/engine/src/execution/agent-commands.ts`（只抽 `loginRef` 共用核对）、`apps/engine/src/execution/account-config.ts`（`selectLocalLogin` 认 `loginRef`）、`docs/architecture/ARCHITECTURE.md`（只删第 171 行「旧接口兼容一版」，与 CLN1 分段并行）（协调 568） | BND1 |
| I27 2b：`task-i27` 方案 7.2 表全部文件（`triggers.ts`、`schedule.ts`、`wake.ts`、`claude-host.ts`、`session.ts`、`packages/driver-claude/src/{sdk.ts,reattach.ts,control.ts,events.ts}` 等，前任 WCLOSE、SL18、I23 均已合入）、`apps/supervisor/src/wake-host.ts`、`apps/driver-host/src/{permission.ts,child-observations.ts}`、`packages/command-runtime/src/managed-action.ts`（前台子代理转后台时迁移已登记的请求，方案 6.6）、`apps/supervisor/test/slice-i27/**`；`packages/contracts/generated/**` 只重生成 `driver.json`、`original.json` 对应部分，与 CLN1 并行例外（协调 566）；补 `apps/supervisor/src/host-tools.ts`（只限 6.6 给已有调用补标 `child`）、`apps/driver-host/src/subagent-text.ts`（协调 570）；补 `apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`（只加默认关闭的 `tools` 选项）、`apps/engine/src/execution/provider-requests.ts`（只放宽第 182 行 `endedRoundMeterSession` 参数类型）（协调 571） | I27 |
| 接手开源仓 #34 Agent 权限模式：PR 改到的 60 个文件、`**/test/stage-3/task-pm/**`，加 `apps/engine/src/execution/{peer-approval.ts,permission-answer.ts}`、`apps/driver-host/src/{reattach.ts,checkpoint.ts,child-observations.ts,permission.ts}`、`apps/engine/src/mcp/tool-schema.ts`（只删 `permissionMode` 参数说明）、`docs/architecture/EXTERNAL_SERVICES.md`（agy 开放哪几档）；前任 BND1、I27 2b 均已合入；`packages/contracts/generated/**` 统一重生成（协调 572）；补登 `packages/sqlite-store/{migrations/world.sql,src/world-db.ts}`（补投影 `permissionMode`，库版本 20→21）、四个写死库版本号的老测试（`packages/contracts/test/stage-3/task-1a/migration.test.ts`、`task-1b/migration.test.ts`、`packages/sqlite-store/test/stage-3/task-3g-06/atomic-publication.test.ts`、`task-del2/schema-ddl.test.ts`，只改版本号）、`packages/command-runtime/src/{organization-commands.ts,assignment-commands.ts}`、`apps/engine/src/execution/vendor-turn.ts`（协调 575） | PMODE |
| `apps/supervisor/test/stage-3/slice-i14/**`（测速切片负载下 Driver connection closed，先查后改，只改测试；根因在生产代码时停下来报，前任 G04 → G05 → G11 均已合入，协调 573）；补 `apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`（原生产物改链接、拆现场顺序、暴露进度等待）、`apps/supervisor/test/stage-3/slice-3f-10/delivery-timing.slice.test.ts`（协调 574） | PERF1 |
| 段末测速「退出 12」未过的修复：`packages/sqlite-store/{migrations/world.sql,src/**}`、`apps/engine/src/**`、`packages/command-runtime/src/**`、`packages/domains/*/src/**`（只限不过项涉及的读口和写事务的性能改动），写死世界库版本号的 4 个老测试（只改数字），`**/test/stage-3/task-perf2/**`；不改 `scripts/performance/3g/**` 和判据；本单在跑期间不另派碰这些目录的单（协调 577） | PERF2 |
| 测速改按干活量判（老板 12-09「按四条改」）：`scripts/performance/3g/**`，`apps/supervisor/test/stage-3/task-perf4/**`；写事务逐语句计数如须在写者上加只读的计数口，限 `packages/sqlite-store/src/**` 和 `apps/engine/src/**` 里的计数接线，不改业务行为 | PERF4 |
| F11 快测改按干活量判（同上，PERF4 合入后开）：`scripts/{test-3f-performance.mjs,test-field-regressions.mjs}`，`apps/supervisor/test/stage-3/slice-i14/**`，`fixtures/field-regressions/{U03,U14}.json`，`apps/supervisor/test/stage-3/task-perf5/**`；复用 PERF4 的计数口，要另加计数口时报审 | PERF5 |
| 接手开源仓 #35 + #39（agy 1.5.27 起不来、查不到额度）：`packages/contracts/src/agent-profile.ts`、`packages/driver-agy/src/events.ts`、`apps/driver-host/src/{account-probe.ts,vendor-session.ts}`、`apps/engine/test/stage-3/task-i17/agents.test.ts`、`apps/driver-host/test/stage-3/task-i7/agy-quota.test.ts`、`packages/driver-agy/test/**`（只限查额度白名单的断言）、`docs/architecture/EXTERNAL_SERVICES.md`、`fixtures/provider-streams/agy/README.md`，加 PR 自带的测试替身改动；补 `apps/supervisor/test/slice-i7/{vendor.cjs,discovery.slice.test.ts}`、`apps/supervisor/test/stage-2/task-wire/{vendor.cjs,placement.ts}`（查额度白名单只留 1.5.27 后替身跟着改，协调 579）、`apps/supervisor/src/agent-discovery.ts`（逐个账号接住建环境的硬错误，协调 580）；不碰 PERF2 写面（协调 578） | PR35 |
| 接手开源仓 #42（本机结果没记下的轮交给岗位 Agent 自己核对，老板 12-09「交给岗位 Agent」）：PR 改到的 22 个文件；加 `apps/engine/test/stage-3/task-handover/**`、`apps/engine/src/execution/{round-admission.ts,vendor-turn.ts,ingest.ts}`（只限交出前先停进程、收养轮结案、启动清理）、`apps/supervisor/src/{host-reconnect.ts,host-session.ts,host-messages.ts}`（只限交出前先停进程树）、`packages/contracts/schema/owner.json`、`packages/contracts/generated/owner/**`、`packages/domains/owner-inbox/src/system-messages.ts`（只限新加「原进程停不下来」提醒种类，协调 582 更正路径并补登）、`apps/engine/src/main.ts`（只限透传 options、state）、`docs/blueprint/stages/Stage-3G.md`（只改第 628 行附近一句写明只管远端）；排在 PERF2、#36 之后合入（协调 581）
| `apps/supervisor/src/host-messages.ts` | G13 → I23 |
| `apps/tree-proxy/src/process.rs`、`packages/driver-agy/src/acp.ts`（G18 复审后补，协调 539：macOS 组长已退未回收时退树、agy 续开回别的会话号时报可区分的拒绝） | G18 |
| `apps/engine/src/execution/role-readiness.ts`（新建）、`apps/engine/test/stage-3/task-dsp1/**`（派单回执写明岗位不能开工的原因，协调 540） | DSP1 |
| `apps/engine/src/execution/prepare-round.ts`、`apps/engine/src/server.ts`、`apps/engine/src/runtime/operation-groups.ts`、`apps/engine/test/slice-3g-01/**`、`apps/engine/test/stage-3/task-3g-01/**`、`packages/sqlite-store/package.json` | G01 |
| `apps/engine/src/main.ts` | G01 → DSP1（协调 545：只注入 roleReadiness 回调） |
| `apps/engine/src/runtime/mail-routes.ts` | G01 → G04 → G05 → G11 → I26 |
| `packages/sqlite-store/src/source-visibility.ts` | G01 → G05 → G06 → G11 |
| `apps/engine/src/runtime/final-reader.ts` | G01 → G05 → G06 → G08 → G18 → DSP1 |
| `packages/sqlite-store/src/read-worker.ts` | G01 → G05 → G06 → G08 → G11 → G14 → G15 |
| `apps/engine/src/runtime/world-views.ts` | G01 → G05 → G06 → G11 → G14 → DSP1 |
| `packages/sqlite-store/src/group-read.ts` | G01 → G05 → G06 → G11 → G14 → G15 |
| `packages/sqlite-store/src/work-source.ts` | G01 → G05 → G08 |
| `apps/engine/src/runtime/activity-page.ts` | G01 → G05 → G10 |
| `apps/engine/src/runtime/readers.ts`、`packages/sqlite-store/src/conversation-page.ts` | G01 → G05 → G11 |
| `packages/sqlite-store/src/delivery-status.ts` | G01 → G05 → G14 → G15（G15 已删除此文件） |
| `apps/supervisor/test/slice-3g-02/**`、`apps/supervisor/test/stage-3/task-3g-02/**` | G02 |
| `apps/supervisor/test/stage-3/task-3g-02/performance-3g.test.ts` | G02 → G15 |
| `apps/supervisor/test/slice-3g-02/performance-3g.slice.test.ts` | G02 → G15 |
| `scripts/performance/3g/bench-worker.mjs` | G02 → G04 → G05 → G06 → G11 → G15 |
| `scripts/performance/3g/explain.mjs` | G02 → G04 → G05 → G06 → G15 |
| `scripts/performance/3g/seed-core.mjs` | G02 → G04 → G05 → G06 → G09 → G15 |
| `scripts/performance/3g/diag-scaling.mjs` | G02 → G04 → G05 → G15 |
| `scripts/performance/3g/{lib.mjs,verify-equivalence.mjs}` | G02 → G06 → G15 |
| `scripts/performance/3g/{run-bench.mjs,seed-dbs.mjs}` | G02 → G15 |
| `packages/domains/organization/test/slice-3g-03/**`、`packages/domains/organization/test/stage-3/task-3g-03/**` | G03 |
| `packages/domains/organization/src/world-preset.ts` | G03 → G04 → G05 → G12 → ORG1 ∥ DLG1（并行例外，协调 550：DLG1 只改内嵌预设的 contextHint 一句） → PR32（协调 553：只改内嵌 RAW、Leader、PM 的 contextHint 一句） |
| `apps/engine/src/runtime/writer-config.ts`、`apps/engine/test/slice-3g-04/**`、`apps/engine/test/stage-3/task-3g-04/**`、`apps/tree-proxy/src/delivery_timing.rs`、`packages/command-runtime/src/skill-commands.ts`、`packages/domains/organization/src/settings.ts`、`presets/default/roles/{ceo.json,worker.json}` | G04 |
| `packages/command-runtime/src/organization-ports.ts` | G04 → G05 |
| `packages/domains/organization/src/preset.ts` | G04 → G05 → ORG1（协调 552：`applyWorldPreset` 返回类型收窄为必带 workspace） |
| `apps/engine/src/runtime/world-runtime.ts` | G04 → G05 → ORG1（协调 548：世界清掉 office 后读组织不再报错） |
| `packages/contracts/schema/organization.json` | G04 → G05 → ORG1 |
| `packages/sqlite-store/src/world-db.ts` | G04 → G05 → G06 → G18 |
| `packages/contracts/generated/**` | G04 → G05 → G06 → G10 → G11 → G14 → G18 → DSP1 ∥ ORG1 ∥ I23 ∥ DLG1（并行例外，协调 544、550：各自只重生成自己改的 schema 对应的生成物，合入时冲突由调度方重跑 gen:contracts） |
| `packages/sqlite-store/migrations/world.sql` | G04 → G05 → G06 → G10 → G11 → G14 → G15 → G18 |
| `packages/sqlite-store/src/writer.ts` | G04 → G05 → G06 → G08 → G15 → G18 → DLG1（协调 551：回执剥 assignments.delegate 的 prompt） |
| `packages/sqlite-store/src/memory-publication*.ts`（G06 从 writer.ts 拆出的记忆发布与补记，包内私有，不进 package.json 导出） | G06 → G11 → G12 → G15 |
| `apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts` | G04 → G05 → G10 → G11（G10 只适配其中的 activity.query/activity.subscribe，五读负载仍按 G04 → G05 → G11） |
| `apps/supervisor/test/stage-2/task-wire/placement.ts` | G15 |
| `apps/supervisor/test/stage-3/slice-i14/performance.ts` | G04 → G05 → G11 |
| `apps/engine/src/mcp/tool-schema.ts` | G04 → G05 → G11 → G12 → G14 → G18 → DSP1 ∥ I26（并行例外，协调 543：DSP1 只改派单和投递状态两段，I26 只改 conversation_send 一段） → DLG1（协调 550：派活一步到位，DSP1、I26 已合入） |
| `apps/engine/src/execution/role-input.ts`、`packages/command-runtime/src/organization-commands.ts`、`packages/domains/organization/src/relations.ts` | G04 → G05 → G12 → ORG1 |
| `packages/domains/organization/src/workers.ts` | G04 → G05 → G12 |
| `presets/default/roles/{leader.json,pm.json,raw.json}` | G04 → G12 ∥ ORG1 ∥ DLG1（并行例外，协调 550：DLG1 只改 contextHint 一句，ORG1 只删岗位级业务规则） → PR32（协调 553：只在 contextHint 加一句交货后收回临时 Worker） |
| `presets/default/world.json` | G04 → G12 |
| `packages/domains/organization/test/task-3/preset.test.ts` | G12 |
| `packages/domains/organization/test/stage-3/task-3g-03/test-presets.ts` | G03 → G12 |
| `fixtures/field-regressions/{U04a.json,U18.json,U22.json}` | G04 → G16 |
| `apps/cli/src/owner.ts`、`apps/driver-host/src/{checkpoint.ts,session.ts}`、`apps/engine/src/execution/{approval-request.ts,boundary-credentials.ts,broker.ts,failure-notice.ts,peer-approval.ts,peer-grants.ts}`、`apps/engine/src/mcp/peer-rpc.ts`、`apps/supervisor/src/{host-tools.ts,peer-decisions.ts}`、`packages/artifact-store/src/{delivery.ts,raw-segments.ts}`、`packages/command-runtime/src/{owner-authorize.ts,pricing-ports.ts,session-caller.ts}`、`packages/contracts/schema/{accounting.json,approval.json,driver.json,owner.json,tree.json,update.json}`、`packages/contracts/src/{base.ts,device-operations.ts,devices.ts,harness.ts,owner.ts,remote-execution.ts}`、`packages/contracts/test/slice-3g-05/**`、`packages/contracts/test/stage-3/task-3g-05/**`、`packages/domains/approvals/src/decision.ts`、`packages/domains/occupancy/src/accounts.ts`、`packages/domains/owner-inbox/src/{approval-item.ts,budget-alert.ts,notifications.ts,questions.ts,system-messages.ts}`、`packages/domains/privacy/src/{grant.ts,injection.ts,source-credentials.ts}`、`packages/search-views/src/inbox-page.ts`、`packages/system-integrations/src/git/{managed-tools.ts,merge.ts}`、`packages/system-integrations/src/native-owner/challenge.ts`、`scripts/gen-contracts.mjs` | G05 |
| `apps/engine/src/execution/account-config.ts` | G05 → DSP1 |
| `packages/contracts/schema/work.json` | G05 → DSP1 → DLG1 |
| `apps/cli/src/main.ts`、`apps/engine/src/execution/{open-round.ts,placement.ts,schedule.ts}`、`packages/contracts/schema/round.json` | G05 → G18 |
| `apps/driver-host/src/sessions.ts` | G05 → G13 → G18 → RES1 |
| `apps/engine/src/execution/reconnect-actions.ts`、`apps/supervisor/src/peer-host.ts`、`packages/domains/occupancy/src/attempt.ts` | G05 → G13 → G18 |
| `apps/engine/src/execution/round-messages.ts` | G05 → G13 |
| `apps/driver-host/src/{engine-link.ts,shared-host.ts}`、`apps/supervisor/src/{host-reconnect.ts,host-recycle.ts,host-session.ts}`、`apps/engine/test/stage-3/task-3f-05/host-exit.test.ts`、`apps/supervisor/test/stage-2/task-ov1/guardian.test.ts`、`apps/supervisor/test/stage-3/slice-7/peer-session.slice.test.ts` | G13 |
| `apps/driver-host/src/claude-host.ts` | G13 → G18（仅当 Claude 远端续开被拒报不成 `execution.resume.sessionMissing` 时改，协调 538） → RES1（协调 546：厂商秒退时拒绝不被写失败抢先） |
| `apps/engine/test/stage-3/task-20/abandon.test.ts` | G18 |
| `apps/supervisor/src/peer-executor.ts` | G13 → G18 |
| `packages/system-integrations/src/native-owner/{review.ts,settings-review.ts}`、`packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/EmbeddedSettingsReview.swift`、`packages/system-integrations/test/stage-3/task-5/owner.test.ts` | G05 → G07 |
| `packages/system-integrations/native/owner/embed-review.cjs`、`packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/{Services.swift,SettingsReview.swift}`、`packages/system-integrations/test/task-s1owner/confirmation.test.ts`、`packages/system-integrations/test/slice-2/owner-proof-dev.slice.test.ts`、`apps/supervisor/test/stage-3/slice-1/trust-prompt.slice.test.ts`、`packages/system-integrations/test/task-36/integration.py` | G07 |
| `apps/engine/src/execution/approval-commands.ts`、`apps/engine/src/memory/mail-evidence.ts`、`packages/contracts/schema/original.json`、`packages/domains/memory/src/originals.ts` | G05 → G06 |
| `apps/engine/src/memory/consume-final.ts` | G05 → G06 → G12 |
| `packages/command-runtime/src/{collaboration-ports.ts,inbox-commands.ts}` | G05 → G06 → G08 |
| `packages/command-runtime/src/assignment-commands.ts` | G05 → G06 → G08 → G12 → DSP1 → DLG1 |
| `packages/search-views/src/original-links.ts` | G05 → G06 → G08 → G12 |
| `apps/engine/src/execution/handoff-material.ts` | G05 → G06 → G08 → G12 → G18 |
| `apps/engine/src/execution/round-activity.ts` | G05 → G06 → G09 |
| `apps/engine/src/execution/ingest.ts` | G05 → G06 → G09 → G12 → G15 → G18 |
| `apps/engine/src/execution/wake.ts` | G05 → G06 → G09 → G15 → G18 |
| `packages/sqlite-store/src/role-activity-read.ts` | G05 → G06 → G10 → G11 → G15 |
| `packages/contracts/schema/collaboration.json` | G05 → G06 → G11 |
| `apps/engine/src/execution/message-source.ts`、`packages/command-runtime/src/{group-commands.ts,work-ports.ts}` | G05 → G06 → G12 |
| `apps/engine/src/runtime/final-collection.ts` | G05 → G06 → G11 → G15 |
| `packages/command-runtime/src/managed-action.ts`、`packages/domains/owner-inbox/src/item.ts` | G05 → G08 |
| `packages/command-runtime/src/wait-commands.ts` | G05 → G08 → G11 |
| `apps/engine/src/execution/{peer-artifacts.ts,peer-delivery.ts,peer-mail-read.ts}` | G05 → G08 → G14 |
| `apps/engine/src/execution/{round-boundary.ts,triggers.ts}`、`packages/domains/wakeups/src/mail.ts` | G05 → G09 |
| `packages/domains/conversations/src/members.ts` | G05 → G09 → I26 |
| `apps/engine/src/execution/round-preparation.ts` | G05 → G09 → G18 → DSP1 |
| `apps/engine/src/execution/handoff-worker.ts` | G05 → G09 → G12 → G18 |
| `apps/engine/src/execution/intervene.ts` | G05 → G09 → G12 → G14 → G15 |
| `apps/engine/src/execution/account-recovery.ts` | G05 → G09 → G13 |
| `apps/engine/src/execution/{dispatch.ts,peer-round-actions.ts}` | G05 → G09 → G13 → G18 |
| `apps/engine/src/execution/round-admission.ts` | G05 → G09 → G13 → G18 → DSP1 |
| `apps/engine/src/execution/provider-requests.ts` | G05 → G09 → G13 → G15 |
| `packages/domains/conversations/src/{delivery.ts,mailbox.ts}` | G05 → G09 → G15 |
| `packages/contracts/schema/base.json` | G05 → G10 → G11 → ORG1（协调 548：CreatedOrganization.workspace 改为可选） |
| `fixtures/field-regressions/U14.json`、`scripts/test-3f-performance.mjs` | G05 → G11 → G16 |
| `apps/supervisor/test/stage-3/slice-i14/performance-health.json`、`packages/system-integrations/test/stage-2/task-32/credits.test.ts`、`packages/contracts/test/task-6/wire.test.ts`、`scripts/build.mjs`（G16 盘点后补，协调 541：测速健康对照换树、C 层压回 5 分钟） | G16 |
| `apps/engine/src/execution/{role-agent.ts,round-config.ts,subagent-reports.ts}`、`packages/domains/assignments/src/{todos.ts,work.ts}`、`packages/domains/occupancy/src/close-worker.ts` | G05 → G12 |
| `packages/command-runtime/src/{harness-ports.ts,occupancy-commands.ts}` | G05 → G12 → G18 |
| `packages/command-runtime/src/{admit-round.ts,pricing-commands.ts,round-ports.ts}`、`packages/domains/budget/src/{limits.ts,prices.ts,reserve.ts}` | G05 → G13 |
| `packages/command-runtime/src/account-commands.ts` | G05 → G13 → G18 |
| `apps/engine/src/execution/{peer-receive.ts,remote-evidence.ts}`、`apps/supervisor/src/peer-delivery.ts`、`packages/contracts/schema/devices.json`、`packages/domains/devices/src/ports.ts` | G05 → G14 |
| `packages/contracts/schema/intervention.json` | G05 → G14 → DSP1 |
| `apps/engine/src/execution/peer-mail.ts`、`packages/command-runtime/src/peer-inbox.ts` | G05 → G14 → G15 |
| `packages/command-runtime/src/peer-outbox.ts` | G05 → G08 → G14 → G15 |
| `fixtures/field-regressions/U13.json` | G05 → G16 |
| `packages/domains/memory/src/relations.ts`、`packages/sqlite-store/src/backup/verify.ts`、`packages/sqlite-store/test/slice-3g-06/**`、`packages/sqlite-store/test/stage-3/task-3g-06/**` | G06 |
| `apps/engine/src/runtime/round-updates.ts`、`packages/search-views/src/conversation-groups.ts` | G06 → G11 |
| `packages/command-runtime/src/execute.ts` | G06 → G15 |
| `packages/command-runtime/src/ports.ts` | G06 → G08 → G12 → G15 → G18 |
| `packages/system-integrations/test/slice-3g-07/**`、`packages/system-integrations/test/stage-3/task-3g-07/**`、`scripts/build-owner-proof.mjs` | G07 |
| `packages/system-integrations/test/slice-3g-07/product-paths-and-cleared-mail.slice.test.ts` | G07 → G15 |
| `apps/engine/test/slice-3g-08/**`、`apps/engine/test/stage-3/task-3g-08/**` | G08 |
| `apps/engine/test/slice-3g-08/originals-and-pending.slice.test.ts` | G08 → G15 |
| `apps/engine/test/stage-3/task-3g-08/handoff-and-peer.test.ts` | G08 → G14 |
| `apps/engine/src/execution/wait-boundary.ts`、`apps/engine/test/slice-3g-09/**`、`apps/engine/test/stage-3/task-3g-09/**`、`packages/domains/wakeups/src/{occurrences.ts,sources.ts}` | G09 |
| `apps/engine/test/stage-3/task-3g-09/mailbox-selection.test.ts` | G09 → G15 |
| `packages/sqlite-store/test/slice-3g-10/**`、`packages/sqlite-store/test/stage-3/task-3g-10/**` | G10 |
| `fixtures/field-regressions/U15.json` | G10 → G11 → G16 |
| `packages/search-views/src/role-activity.ts` | G10 → G11 → G15 |
| `fixtures/field-regressions/U10.json` | G10 → G16 |
| `apps/engine/src/execution/world-commands.ts`、`apps/engine/test/slice-3g-11/**`、`apps/engine/test/stage-3/task-3g-11/**` | G11 |
| `apps/engine/test/slice-3g-11/chat-pagination-and-reconciliation.slice.test.ts` | G11 → G15 |
| `packages/contracts/test/stage-3/task-3g-05/frozen-scope-and-db.test.ts` | G05 → G11 |
| `packages/sqlite-store/test/stage-3/task-3g-06/atomic-publication.test.ts` | G06 → G11 → G18 |
| `packages/sqlite-store/test/stage-3/task-3g-06/{blind-and-visibility.test.ts,savepoint-reconciliation.test.ts}`、`packages/sqlite-store/test/slice-3g-06/memory-publication.slice.test.ts` | G06 → G11 |
| `apps/engine/test/stage-3/task-3g-08/waits-and-inbox.test.ts` | G08 → G11 |
| `packages/sqlite-store/test/slice-3g-10/activity-stream.slice.test.ts` | G10 → G11 |
| `apps/engine/test/stage-2/task-19/triggers.test.ts`、`apps/engine/test/slice-3f-01/world-runtime.slice.test.ts`、`apps/engine/test/stage-3/slice-i14/first-install.slice.test.ts`、`apps/supervisor/test/slice-3f-07/paired-chain.slice.test.ts`、`apps/supervisor/test/stage-3/slice-3/mail.slice.test.ts` | G11 |
| `apps/cli/src/mail.ts` | G11 → G14 |
| `fixtures/field-regressions/U03.json` | G11 → G16 |
| `apps/engine/test/slice-3g-12/**`、`apps/engine/test/stage-3/task-3g-12/**`、`packages/domains/occupancy/src/subagents.ts`、`packages/domains/workspaces/src/{files.ts,trees.ts}` | G12 |
| `packages/domains/occupancy/src/{handoff-input.ts,handoff.ts}` | G12 → G18 |
| `fixtures/field-regressions/{U19a.json,U19b.json,U20.json,U21.json}` | G12 → G16 |
| `apps/engine/src/execution/pending-recovery.ts`、`apps/supervisor/test/slice-3g-13/**`、`apps/supervisor/test/stage-3/task-3g-13/**` | G13 |
| `apps/supervisor/test/slice-3g-13/paired-delivery.slice.test.ts` | G13 → G15 |
| `packages/domains/budget/src/settle.ts` | G05 → G13 |
| `apps/engine/src/runtime/device-routes.ts`、`apps/supervisor/src/peer-mail.ts`、`apps/supervisor/test/slice-3g-14/**`、`apps/supervisor/test/stage-3/task-3g-14/**`、`packages/domains/devices/src/routes.ts` | G14 → G15 |
| `packages/sqlite-store/test/slice-3g-15/**`、`packages/sqlite-store/test/stage-3/task-3g-15/**` | G15 |
| `apps/supervisor/test/slice-3g-16/**`、`apps/supervisor/test/stage-3/task-3g-16/**`、`docs/blueprint/stages/Stage-3G.md`、`fixtures/field-regressions/{U01.json,U02.json,U04b.json,U05.json,U06a.json,U06b.json,U06c.json,U07a.json,U07b.json,U07c.json,U07d.json,U07f.json,U07g.json,U08.json,U09.json,U11.json,U12.json,U16.json,U17.json}` | G16 |
| `packages/sqlite-store/test/stage-3/task-del2/schema-ddl.test.ts` | G04 → G05 → G18 |
| `packages/sqlite-store/test/stage-3/task-del2/legacy-schema-snapshot.json` | G04（删除） |
| `apps/engine/test/stage-2/task-ov2/artifact.test.ts` | G04 → G05 → G06 |
| `apps/engine/test/stage-2/task-wire/public.test.ts` | G04 → G05 → G06 → G10 → G11 |
| `apps/engine/test/stage-2/task-13/group-mail.test.ts` | G04 → G05 → G06 → G11 → G15 |
| `apps/engine/test/stage-3/task-3f-08/field.test.ts` | G04 → G05 → G10 → G11 → G16 |
| `apps/engine/test/stage-3/task-22/remote-evidence.test.ts` | G04 → G05 → G06 → G10 → G14 |
| `apps/engine/test/stage-3/task-i10/system-messages.test.ts` | G04 → G05 → G10 → G16 |
| `apps/engine/test/stage-3/task-3f-07/field.test.ts` | G04 → G05 → G11 → G12 → G16 |
| `apps/engine/test/stage-3/task-i18/relay.test.ts` | G04 → G05 → G06 → G11 → G12 → G16 |
| `apps/engine/test/stage-3/task-9/fixture.ts`、`apps/engine/test/stage-2/task-4/round-input.test.ts`、`apps/engine/test/stage-2/task-24/handoff.test.ts`、`apps/engine/test/slice-3f-05/final-reader.slice.test.ts`、`apps/engine/test/stage-3/fxa/assignment.test.ts` | G06 |
| `apps/engine/test/stage-2/task-18/waits.test.ts`、`apps/engine/test/stage-3/task-15/peer-grants.test.ts` | G04 → G05 → G11 → G15 |
| `apps/engine/test/stage-3/task-i16/round-updates.test.ts` | G04 → G05 → G11 → G16 |
| `apps/engine/test/stage-3/task-i19/organization-notice.test.ts` | G04 → G05 → G11 → G16 ∥ ORG1（并行例外，协调 548：ORG1 只删两行模型配置字面量里的 harness） |
| `apps/engine/test/stage-3/task-iorg/organization.test.ts` | G04 → G05 → G11 → G12 → G16 |
| `apps/engine/test/stage-3/task-3f-04/appointments.test.ts`、`apps/engine/test/stage-3/task-ichain/appointments.test.ts` | G04 → G05 → G12 → G16 |
| `packages/contracts/test/stage-3/task-1a/peer-mail.test.ts` | G04 → G05 → G14 |
| `apps/engine/test/stage-2/task-11/intervention.test.ts` | G04 → G05 → G15 |
| `apps/engine/test/stage-2/task-2/organization.test.ts` | G04 → G05 → G11 → G12 → G15 → G16 ∥ ORG1（并行例外，协调 548：ORG1 只删模型配置字面量里的 harness、reasoningEffort） |
| `apps/engine/test/stage-3/task-i17/agents.test.ts`、`apps/engine/test/stage-3/task-i7/agents.test.ts`、`apps/engine/test/stage-3/task-i9/avatars.test.ts`、`packages/sqlite-store/test/stage-2/task-i45/inbox-time.test.ts` | G04 → G05 → G16 |
| `apps/engine/test/stage-3/task-i9/groups.test.ts` | G04 → G06 → G11 → G16 |
| `packages/command-runtime/test/stage-2/task-6/trusted-frame.test.ts` | G05 → G12 |
| `apps/engine/test/stage-2/task-27/subagent-reports.test.ts` | G04 → G05 → G12 |
| `packages/domains/wakeups/test/task-3/mail.test.ts`、`packages/system-integrations/test/stage-3/task-5/check-native.cjs` | G05 |
| `packages/sqlite-store/test/fix-mailread/mail-read.test.ts` | G05 → G11 |
| `apps/supervisor/test/slice-ichain/chain.test.ts` | G05 → G10 → G11 → G15 |
| `apps/engine/test/slice-3f-08/views.slice.test.ts` | G10 → G11 |
| `apps/supervisor/test/slice-i16/stream.ts` | G10 → G11 → G15 |
| `apps/supervisor/test/stage-3/slice-1/paired.slice.test.ts` | G10 |
| `packages/search-views/test/stage-2/task-29/role-activity.test.ts` | G05 → G06 → G10 → G11 → G15 |
| `apps/engine/test/stage-3/task-9/peer-mail.test.ts` | G05 → G06 → G11 → G14 → G15 |
| `packages/sqlite-store/test/stage-2/task-16/inbox.test.ts` | G05 → G06 → G11 → G15 |
| `apps/engine/test/stage-3/task-3f-05/archive.test.ts`、`apps/engine/test/stage-3/task-9/peer-collection.test.ts` | G05 → G06 → G15 |
| `packages/sqlite-store/test/stage-2/task-12/collaboration.test.ts` | G05 → G06 → G11 → G15 |
| `packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts` | G04 → G05 → G11 → G14 → G15 |
| `apps/engine/test/s4fix/terminal-reply.test.ts` | G04 → G05 → G11 → G14 → G15 |
| `apps/engine/test/task-18/intervene.test.ts` | G04 → G05 → G14 → G15 |
| `apps/engine/test/stage-3/task-1c/peer-cancellation.test.ts`、`packages/contracts/test/stage-3/task-1c/peer-cancellation.test.ts` | G05 → G14 → G15 |
| `apps/engine/test/stage-2/task-2/organization-writer.ts`、`apps/supervisor/test/stage-2/task-wire/vendor.cjs`、`apps/supervisor/test/s6ctl/public-control.mjs`、`apps/engine/test/stage-3/slice-8/remote-replay.slice.test.ts` | G04 |
| `apps/supervisor/test/stage-2/task-wire/pressure-assembly.mjs` | G04 → G05 → G12 |
| `packages/contracts/test/stage-3/task-1a/migration.test.ts`、`packages/contracts/test/stage-3/task-1b/migration.test.ts` | G04 → G05 → G18 |
| `apps/supervisor/test/stage-2/task-wire/wakeups.ts`、`apps/engine/test/task-29/handoff.test.ts`、`apps/engine/test/stage-3/task-19/remote-approval.test.ts`、`packages/command-runtime/test/task-21/managed-action.test.ts`、`packages/system-integrations/test/task-22/managed-tools.slice.test.ts` | G04 → G05 |
| `apps/engine/test/slice-3g-01/read-split.slice.test.ts` | G01 → G05 → G06 → G10 → G11 → G15 |
| `apps/engine/test/stage-3/task-3g-01/read-split.test.ts` | G01 → G05 → G06 → G10 → G11 → G15 |
| `packages/domains/organization/test/stage-3/task-3g-03/world-preset.test.ts` | G03 → G05 → G12 → ORG1（协调 548：岗位级业务规则用例改成节点级） |
| `apps/engine/test/stage-3/task-3g-04/world-roster.test.ts` | G04 → G05 → G12 |
| `apps/engine/test/stage-3/task-18/session-query.test.ts`、`packages/domains/conversations/test/task-3/mailbox.test.ts`、`packages/command-runtime/test/task-3/first-letter.test.ts`、`apps/engine/test/stage-2/task-3/unchanged-mail.ts`、`packages/contracts/src/validator-group.ts` | G05 |
| `apps/cli/test/stage-2/task-20/wakeups.slice.test.ts` | G04 → G05 → G11 |
| `apps/engine/test/stage-3/task-i9/world.ts` | G04 → G05 |
| `packages/command-runtime/test/stage-3/task-i13/settings.test.ts` | G05 → G15 → G16 |
| `apps/driver-host/test/stage-3/task-3f-08/field.test.ts` | G05 → G16 |
| `apps/engine/test/stage-3/fxa/activity.test.ts` | G10 |
| `apps/engine/test/stage-3/task-i16/subscription.test.ts` | G10 → G11 → G16 |
| `apps/engine/test/stage-3/task-3f-01/mail-recovery.test.ts` | G14 → G15 |
| `apps/supervisor/test/stage-3/task-3f-08/field.test.ts`、`apps/supervisor/test/stage-3/task-3f-10/field.test.ts`、`packages/system-integrations/test/stage-3/task-3f-09/field.test.ts` | G16 |
| `packages/sqlite-store/test/task-2/fault-replay.test.ts` | G17 |
| 旧岗位夹具（第 2 波专项） | G04 |
| 旧范围夹具（第 3 波专项） | G05 |
| 记忆及盲评旧输入（第 4 波专项） | G06 |
| 岗位活动旧批格式（第 5 波专项） | G10 |
| 聊天旧读口（第 6 波专项） | G11 |
| 上级判定旧签名（第 7 波专项） | G12 |
| 跨机投递旧终态（第 8 波专项） | G14 |
| 办结信封及旧消费位置（第 9 波专项） | G15 |
| 交接结案后的旧步骤与受理回执断言（第 10 波专项） | G18（按下述规则逐文件接前一写者） |

旧岗位夹具以 `git grep -Ilw -e ceo <SHA> -- ':(glob)**/test/**'` 定位。旧范围夹具以 `git grep -IlE 'businessId|business|ScopeGrant|BudgetLimitEdit|wire|legacy' <SHA> -- ':(glob)**/test/**'` 定位。调度只交当前接口受影响的调用，保留用于验证拒绝旧输入的样本及其预期。G04 与 G05 各独占其整波；这两组写窗与下游各单的既有现场用例按波次交接。

上述七个接口专项用下列命令在派工基线定位其余既有测试。逐文件先重跑基线，再用本单改动复现直接失败。只有本单改的接口、表或导出直接导致失败时才适配输入、取证路径或导入。每个用例保留独立预期及失败条件；G18 的旧结案断言按下述裁决替换，其余专项保留原断言。不得删用例、弱化断言或放宽超时。只命中字符串的文件照原样运行。旧库拒绝样本继续测试旧形状。G04 的一次性 DDL 快照按其任务单替换。

- G06 的记忆及盲评旧输入用 `git grep -IlE 'conversations_blind_reply|memory\.collection|execution\.mail(Context|Skipped|Command|Index)|blindReplies|collectFinal|conversations\.blindReply|fileBlindReply|blindReplyRef|applyFinalCollection|readFinalPosition|finalMail' <SHA> -- ':(glob)**/test/**'` 定位。
- G10 的岗位活动旧批格式用 `git grep -IlE 'activity\.(query|subscribe)|readRoleActivity|openRoleActivityRead|RoleActivity' <SHA> -- ':(glob)**/test/**'` 定位。
- G11 的聊天旧读口用 `git grep -IlE 'conversation\.(read|subscribe)|readGroupMailbox|blindReplies|itemIds|Conversation(Read|Subscription)' <SHA> -- ':(glob)**/test/**'` 定位。
- G12 的上级判定旧签名用 `git grep -IlE 'controlsChild|takeSubagentStop|checkHarnessCaller|supervisorAtSource|read-direct-report-chat' <SHA> -- ':(glob)**/test/**'` 定位，只适配本单移除的上级判定与签名，保留非同世界拒权、父轮、代次和驱动能力断言。
- G14 的跨机投递旧终态用 `git grep -IlE 'PeerMailAcknowledgement|peerMailAcknowledgement|conversation\.deliveryStatus|peerDeliveries|confirmedThrough|acknowledgePeerMail' <SHA> -- ':(glob)**/test/**'` 定位。
- G15 的办结信封及旧消费位置用 `git grep -IlE 'advanceMailPosition|conversations\.consumePosition|processedThrough|unreadDeliveries|conversations\.(message|delivery)|command_receipts|outbox|conversations_(mail|deliver)|group_mail' <SHA> -- ':(glob)**/test/**'` 定位。

- G18 用 `git grep -IlE 'occupancy\.handoff(Input)?|handoff(Input)?Ref\(|worker\.resume\(|pendingHandoff|occupancy\.(replace|reset|bindAccount|selectAgent)' <SHA> -- ':(glob)**/test/**'` 查既有交接用例。仅适配三种方式结案删步骤、原地更新回执直接打红的断言。task-25/placement.test.ts 已点名；其余实际命中文件在原行插入 G18（既有 G16 窗仍在其后），尚无行才新增一条。调度按下游依赖核准唯一写窗后派工。保留原有用例与失败强度，改验在办可查、结案已删、同号终态及单次任命。

表内点名的测试按列出的链交接，G04/G05 的早期写窗仅适配岗位或范围夹具。七个接口专项对其余匹配文件同样按波次移交；从候选中排除 G17 独占文件、各单专属证明目录和当波兄弟单的写面。调度在派工前登记候选路径和前后写者，施工时以直接失败用例确认实际适配范围；实际撞到同波文件时由调度方合并，只登记一个写者，两单均复验原现场。所有移交须有直接或传递前置依赖。

G01 交付共用读口与包导出。G06 负责非聊天鉴权和私答读取，G08/G10/G11/G14 从已经接通的公共实现读。G05 同步生成 Swift 审阅源和更新 U14 范围，G07 在下一波用同源程序实跑。五读夹具交接为 G04 → G05 → G11。第 6 波 G11 接 G08 的 read-worker.ts 并切换聊天协议，G13 独占资金和许可。第 7 波 G12 在 G11 已适配的现场上改派单与纠偏，第 8 波 G14 接 G12 的 intervene.ts。G02 → G15 是八个矩阵模块的两个写窗；G16 只消费结果。G18 接 G12 的交接、G13 的账号与开轮、G14 的生成物及 MCP 说明、G15 的 wake.ts、ingest.ts 及世界写者。第 10 波独占这些文件，第 11 波 G16 用含 G18 的候选收口。

## 9. Tasks

各单只在所列文件和专属证明目录内施工；生产入口按本节末的基线行号反查。公共入口已搬出分支时，后续作者只改其本窗实际消费的分支。默认参数不传和每个列出的相邻交界各跑一例。凡写“删信后”而 G15 尚未落地，用真实业务写者造出处和授权齐备、传输行已移除的独立库，让**实际读入口**回答；物理删除是否正确只由 G15 的真实写者及第 10 节证明。未决信按原号留在途。G17 复用原常跑测试交 A/B 证据。其余任务的本地完成标志是下列 A 层结果及 D 用例进仓，真厂商和原生本人确认留给 F。

### Task-G01 — 分开入口中的读写职责

- **目标**　给后面的并行作者交付可分别替换的生产调用点。保持这次提交前后的运行行为一致。
- **写面**　`apps/engine/src/execution/prepare-round.ts`、`apps/engine/src/{main.ts,server.ts}`、`apps/engine/src/mcp/server.ts`、`apps/engine/src/runtime/{activity-page.ts,final-reader.ts,mail-routes.ts,operation-groups.ts,readers.ts,world-views.ts}`、`apps/engine/test/slice-3g-01/**`、`apps/engine/test/stage-3/task-3g-01/**`、`packages/sqlite-store/package.json`、`packages/sqlite-store/src/{conversation-page.ts,delivery-status.ts,group-read.ts,read-worker.ts,source-visibility.ts,work-source.ts}`。sqlite-store/package.json 只增实际被跨包导入的子路径。
- **动作**　按实际调用处分开读口。sqlite-store 的 read-worker.ts 将 mailboxKeys/prepareMailboxReader、deliveryStatusRows、artifact 分支分别移入同目录 conversation-page.ts、delivery-status.ts、work-source.ts，通用 snapshotReader 留原文件。group-read.ts 的 blindReplies/readBlindReply、directMailSource 和盲评来源鉴权移入 source-visibility.ts，原导出接回。岗位活动的 SQL 仍在 role-activity-read.ts；引擎 runtime/world-views.ts 的 readWorldActivity 和 runtime/readers.ts 的活动订阅分支接入新 runtime/activity-page.ts。按实际跨包导入在 sqlite-store/package.json 只加所需子路径导出。开轮与进程入口只组装。
- **本地证明与完成标志**　同一小世界经公开读口、读线程各读一次会话、活动、投递和原单，比较原权限、响应、首写与水位；留原开轮及草稿断言。删信后这四条入口分别由 G08/G10/G11/G14 的无信行用例走通，G01 无须实现目标行为。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-G02 — 把改前探针接进长期测速入口

- **目标**　每段用相同配方、操作边界和判据测同一个候选，能复查哪条查询或哪段写事务变慢。
- **写面**　`apps/supervisor/test/slice-3g-02/**`、`apps/supervisor/test/stage-3/task-3g-02/**`、`scripts/performance/3g/{bench-worker.mjs,diag-scaling.mjs,explain.mjs,lib.mjs,run-bench.mjs,seed-core.mjs,seed-dbs.mjs,verify-equivalence.mjs}`。八个模块在此窗参数化，独立于 F11 三种模式。真删后移交 G15。
- **动作**　整理八个改前模块，参数化候选根、构建、Node、独立库和输出根；交付独立 run-bench.mjs 入口、造数与逐表对账、计划/调用/访问行数采集、分进程计时与契约判据。约定写者四时刻，由 G06 在真实事务采集。冻结改前各格未测/超时/单样本标记。quick、confirm、slice 继续调用原 F11。
- **本地证明与完成标志**　在当前基线的小库实跑模块加载、造数、计时、查询计划、身份及输出校验，故意破坏同格对照应报错。交 8 个模块及四时刻格式。G15 接手同组脚本后用最终库对账、改新协议并采真删样本；大矩阵的首次完整成绩归段末候选。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-G03 — 定义公司清单与无层级测试材料

- **目标**　让组织领域能从模板局部键得到稳定节点、岗位和具名链接。
- **写面**　`packages/domains/organization/src/world-preset.ts`、`packages/domains/organization/test/slice-3g-03/**`、`packages/domains/organization/test/stage-3/task-3g-03/**`。world-preset.ts 为本单新增的模板解析/实例化模块。
- **动作**　用契约 WorldPreset 描述 nodeKinds/nodes/roles/relations、budgetNodeKinds/credentialNodeKinds、credentialRoot 和 rawOverlay。内置 RAW 身份与默认文字属世界，覆盖提示有模板出处。用同一实例化函数生成公司数据及仅供测试的世界根、两同级岗、零节点样例。自由新建的非预设岗能由写者登记来源。
- **本地证明与完成标志**　用两份真实结构的清单调用解析/实例化：校对对象稳定地址、来源号/版本、角色键和链接两端；无节点样例没有默认业务、上级边或凭据。G04 从正式创建和重开路径使用这份结果。用例直接在无传输行的空世界取模板出处。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-G17 — 把并发常跑集中的故障重放压回 5 秒

- **目标**　关闭 F12 账本的 G3f-fault-load。并行常跑集曾用 5066 ms，单跑曾用 1632 ms。
- **写面**　`packages/sqlite-store/test/task-2/fault-replay.test.ts`。本单独占此文件。
- **动作**　先按 F12 的并行常跑条件复现并记录负载、命令和文件耗时。查出重复建连、编译 SQL 或读取校验的实际成本，在原文件内消除冗余工作。保留固定种子、200 步、真实 SQLite 提交失败回滚、按原号重开重试、回执一致性及逐步核对三张表；仍由原常跑入口执行，沿用 5 秒超时。
- **本地证明与完成标志**　单跑原 Vitest 文件，再以相同并行常跑命令和可比负载对照修前、修后结果，登记耗时与实际通过的断言。并行条件下本文件 ≤5 秒，200 步的故障和逐步断言完整；单跑成绩只作对照。调度在本片 B 的 common 组复核。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-G04 — 从世界创建走到真实岗位名册

- **目标**　老板新建、重开世界时均见唯一 RAW 和已装模板，普通岗位仍可自由修改。
- **写面**　`apps/engine/src/execution/role-input.ts`、`apps/engine/src/mcp/tool-schema.ts`、`apps/engine/src/runtime/{mail-routes.ts,world-runtime.ts,writer-config.ts}`、`apps/engine/test/slice-3g-04/**`、`apps/engine/test/stage-2/task-2/organization.test.ts`、`apps/engine/test/stage-3/task-3g-04/**`、`apps/engine/test/stage-3/task-i19/organization-notice.test.ts`、`apps/engine/test/stage-3/task-iorg/organization.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`、`apps/supervisor/test/stage-3/slice-i14/performance.ts`、`apps/tree-proxy/src/delivery_timing.rs`、`fixtures/field-regressions/{U04a.json,U18.json,U22.json}`、`packages/command-runtime/src/{organization-commands.ts,organization-ports.ts,skill-commands.ts}`、`packages/contracts/generated/**`、`packages/contracts/schema/organization.json`、`packages/domains/organization/src/{preset.ts,relations.ts,settings.ts,workers.ts,world-preset.ts}`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{world-db.ts,writer.ts}`、`presets/default/roles/{ceo.json,leader.json,pm.json,raw.json,worker.json}`、`presets/default/world.json`、`apps/engine/test/stage-2/task-11/intervention.test.ts`、`apps/engine/test/stage-2/task-13/group-mail.test.ts`、`apps/engine/test/stage-2/task-18/waits.test.ts`、`apps/engine/test/stage-2/task-ov2/artifact.test.ts`、`apps/engine/test/stage-2/task-wire/public.test.ts`、`apps/engine/test/stage-3/task-15/peer-grants.test.ts`、`apps/engine/test/stage-3/task-22/remote-evidence.test.ts`、`apps/engine/test/stage-3/task-3f-04/appointments.test.ts`、`apps/engine/test/stage-3/task-3f-07/field.test.ts`、`apps/engine/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/stage-3/task-i10/system-messages.test.ts`、`apps/engine/test/stage-3/task-i16/round-updates.test.ts`、`apps/engine/test/stage-3/task-i17/agents.test.ts`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-i7/agents.test.ts`、`apps/engine/test/stage-3/task-i9/avatars.test.ts`、`apps/engine/test/stage-3/task-i9/groups.test.ts`、`apps/engine/test/stage-3/task-ichain/appointments.test.ts`、`packages/contracts/test/stage-3/task-1a/peer-mail.test.ts`、`packages/sqlite-store/test/stage-2/task-i45/inbox-time.test.ts`、`packages/sqlite-store/test/stage-3/task-del2/schema-ddl.test.ts`、`packages/sqlite-store/test/stage-3/task-del2/legacy-schema-snapshot.json`（快照换成 v18 不变量后删除）。另含 G04 首次派工 BLOCKED 后调度方补入的既有测试与脚本：`apps/engine/test/stage-2/task-2/organization-writer.ts`、`apps/supervisor/test/stage-2/task-wire/{vendor.cjs,wakeups.ts,pressure-assembly.mjs}`、`apps/supervisor/test/s6ctl/public-control.mjs`、`apps/cli/test/stage-2/task-20/wakeups.slice.test.ts`、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts`、`apps/engine/test/s4fix/terminal-reply.test.ts`、`apps/engine/test/stage-3/task-i9/world.ts`、`packages/contracts/test/stage-3/task-1a/migration.test.ts`、`packages/contracts/test/stage-3/task-1b/migration.test.ts`、`apps/engine/test/stage-3/slice-8/remote-replay.slice.test.ts`、`apps/engine/test/task-18/intervene.test.ts`、`apps/engine/test/task-29/handoff.test.ts`、`apps/engine/test/stage-3/task-19/remote-approval.test.ts`、`packages/command-runtime/test/task-21/managed-action.test.ts`、`packages/system-integrations/test/task-22/managed-tools.slice.test.ts`、`scripts/performance/3g/{seed-core.mjs,bench-worker.mjs,explain.mjs,diag-scaling.mjs}`、`packages/domains/organization/package.json`（只加 `./world-preset` 导出），只适配本单删除的旧组织形状，测速脚本保持 G02 冻结的指标口径与操作名。organizationReadPort 的 office 只读世界行顶层 `office`，删去 `world.businessId` → `business.workspace` 回退，不加第二处读取。ceo.json 的公司协作提示随切换落在 raw.json；RAW 内置身份与默认文字属世界。world.sql、world-db.ts 同升版本，writer.ts 只切组织查询。另含第 8 节旧岗位夹具。
- **动作**　创建事务写世界、RAW、installedPresets 及同版本实例；重放只得原世界。世界、岗位、节点寻址使用登记的对象与根，删除固定 businessKey、按目录猜角色、world.roleIds 投影、legacyRoots 和由 worker.parent 合成组织边。保留真实厂商子项的父轮身份。公司角色材料引用同一清单，RAW 地址 owner/raw，默认提示可改，组织修订/归档均不能移除 RAW 或替换模板。组织和岗位设置变更与原版本的系统通知同笔提交。 同次将 world.sql 与 worldSchemaVersion 升到 18（如已占取下一未用号）。 在 schema-ddl.test.ts 将 001..016 的整库逐字 DDL 快照用例改为 v18 不变量断言：用生产入口建空库，查实际 user_version、世界身份及单例约束，核已退役的回填视图与回退版本字段均不存在。保留旧库拒绝的全部入口与断言，以及活跃预算恢复、账号恢复、Agent 绑定投影的行为断言；后续表或索引可独立演进。
- **本地证明与完成标志**　公司与最小世界均经 world 创建、重开和名册查询，核 RAW 唯一、普通岗位/节点出处、公司提示和无私料授权。修改默认文字后重开仍在；创建命令重放、归档 RAW、借恢复修订删模板、访问 ceo 均查原清单与权限。世界根也能增删普通岗、发一次系统通知。删去已办组织通知的信封再重开，名册与系统通知仍指向同次修订。 在同一候选跑 schema-ddl.test.ts，三组用例分别验证新库不变量、旧库拒绝及活跃触发器。
- **依赖**　G01、G03
- **派给谁**　Hydrogen。

### Task-G05 — 一次切换范围、生成契约和所有直接调用方

- **目标**　持久事实从产生时就有一个合法世界或节点范围，读、开轮、签注和计账按同一个对象寻址。
- **写面**　`apps/cli/src/{main.ts,owner.ts}`、`apps/driver-host/src/{checkpoint.ts,session.ts,sessions.ts}`、`apps/engine/src/execution/{account-config.ts,account-recovery.ts,agent-commands.ts,approval-commands.ts,approval-request.ts,boundary-credentials.ts,broker.ts,dispatch.ts,failure-notice.ts,handoff-material.ts,handoff-worker.ts,ingest.ts,intervene.ts,message-source.ts,open-round.ts,peer-approval.ts,peer-artifacts.ts,peer-delivery.ts,peer-grants.ts,peer-mail-read.ts,peer-mail.ts,peer-receive.ts,peer-round-actions.ts,placement.ts,provider-requests.ts,reconnect-actions.ts,remote-evidence.ts,role-agent.ts,role-input.ts,round-activity.ts,round-admission.ts,round-boundary.ts,round-config.ts,round-messages.ts,round-preparation.ts,schedule.ts,subagent-reports.ts,triggers.ts,wake.ts}`、`apps/engine/src/mcp/{peer-rpc.ts,tool-schema.ts}`、`apps/engine/src/memory/{consume-final.ts,mail-evidence.ts}`、`apps/engine/src/runtime/{activity-page.ts,final-collection.ts,final-reader.ts,mail-routes.ts,readers.ts,world-runtime.ts,world-views.ts}`、`apps/supervisor/src/{host-tools.ts,peer-decisions.ts,peer-delivery.ts,peer-host.ts}`、`apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`、`apps/supervisor/test/stage-3/slice-i14/performance.ts`、`fixtures/field-regressions/{U13.json,U14.json}`、`packages/artifact-store/src/{delivery.ts,raw-segments.ts}`、`packages/command-runtime/src/{account-commands.ts,admit-round.ts,assignment-commands.ts,collaboration-ports.ts,group-commands.ts,harness-ports.ts,inbox-commands.ts,managed-action.ts,occupancy-commands.ts,organization-commands.ts,organization-ports.ts,owner-authorize.ts,peer-inbox.ts,peer-outbox.ts,pricing-commands.ts,pricing-ports.ts,round-ports.ts,session-caller.ts,wait-commands.ts,work-ports.ts}`、`packages/command-runtime/test/stage-3/task-i13/settings.test.ts`、`packages/contracts/generated/**`、`packages/contracts/schema/{accounting.json,approval.json,base.json,collaboration.json,devices.json,driver.json,harness.json,intervention.json,organization.json,original.json,owner.json,round.json,tree.json,update.json,work.json}`、`packages/contracts/src/{base.ts,device-operations.ts,devices.ts,harness.ts,owner.ts,remote-execution.ts}`、`packages/contracts/test/slice-3g-05/**`、`packages/contracts/test/stage-3/task-3g-05/**`、`packages/domains/approvals/src/decision.ts`、`packages/domains/assignments/src/{todos.ts,work.ts}`、`packages/domains/budget/src/{limits.ts,prices.ts,reserve.ts}`、`packages/domains/conversations/src/{delivery.ts,mailbox.ts,members.ts}`、`packages/domains/devices/src/ports.ts`、`packages/domains/memory/src/originals.ts`、`packages/domains/occupancy/src/{accounts.ts,attempt.ts,close-worker.ts}`、`packages/domains/organization/src/{preset.ts,relations.ts,workers.ts,world-preset.ts}`、`packages/domains/owner-inbox/src/{approval-item.ts,budget-alert.ts,item.ts,notifications.ts,questions.ts,system-messages.ts}`、`packages/domains/privacy/src/{grant.ts,injection.ts,source-credentials.ts}`、`packages/domains/wakeups/src/mail.ts`、`packages/search-views/src/{inbox-page.ts,original-links.ts}`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{conversation-page.ts,delivery-status.ts,group-read.ts,read-worker.ts,role-activity-read.ts,source-visibility.ts,work-source.ts,world-db.ts,writer.ts}`、`packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/EmbeddedSettingsReview.swift`、`packages/system-integrations/src/git/{managed-tools.ts,merge.ts}`、`packages/system-integrations/src/native-owner/{challenge.ts,review.ts,settings-review.ts}`、`packages/system-integrations/test/stage-3/task-5/owner.test.ts`、`scripts/{gen-contracts.mjs,test-3f-performance.mjs}`、`apps/driver-host/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/s4fix/terminal-reply.test.ts`、`apps/engine/test/stage-2/task-11/intervention.test.ts`、`apps/engine/test/stage-2/task-13/group-mail.test.ts`、`apps/engine/test/stage-2/task-18/waits.test.ts`、`apps/engine/test/stage-2/task-2/organization.test.ts`、`apps/engine/test/stage-2/task-ov2/artifact.test.ts`、`apps/engine/test/stage-2/task-wire/public.test.ts`、`apps/engine/test/stage-3/task-15/peer-grants.test.ts`、`apps/engine/test/stage-3/task-1c/peer-cancellation.test.ts`、`apps/engine/test/stage-3/task-22/remote-evidence.test.ts`、`apps/engine/test/stage-3/task-3f-04/appointments.test.ts`、`apps/engine/test/stage-3/task-3f-05/archive.test.ts`、`apps/engine/test/stage-3/task-3f-07/field.test.ts`、`apps/engine/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/stage-3/task-9/peer-collection.test.ts`、`apps/engine/test/stage-3/task-9/peer-mail.test.ts`、`apps/engine/test/stage-3/task-i10/system-messages.test.ts`、`apps/engine/test/stage-3/task-i16/round-updates.test.ts`、`apps/engine/test/stage-3/task-i17/agents.test.ts`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-i19/organization-notice.test.ts`、`apps/engine/test/stage-3/task-i7/agents.test.ts`、`apps/engine/test/stage-3/task-i9/avatars.test.ts`、`apps/engine/test/stage-3/task-ichain/appointments.test.ts`、`apps/engine/test/stage-3/task-iorg/organization.test.ts`、`apps/engine/test/task-18/intervene.test.ts`、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts`、`packages/contracts/test/stage-3/task-1a/peer-mail.test.ts`、`packages/contracts/test/stage-3/task-1c/peer-cancellation.test.ts`、`packages/search-views/test/stage-2/task-29/role-activity.test.ts`、`packages/sqlite-store/test/stage-2/task-12/collaboration.test.ts`、`packages/sqlite-store/test/stage-2/task-16/inbox.test.ts`、`packages/sqlite-store/test/stage-2/task-i45/inbox-time.test.ts`、`packages/sqlite-store/test/stage-3/task-del2/schema-ddl.test.ts`。原生审阅的两份 TS 源由本单改，上述 Swift 源用既有 packages/system-integrations/native/owner/embed-review.cjs --swift 重生。U14 的 performance.ts 和 mailbox-proof.ts 同笔适配范围。另含第 8 节旧范围夹具，只作等语义切换。另含 G05 首派 BLOCKED 后调度方补入：`scripts/performance/3g/{bench-worker.mjs,diag-scaling.mjs,explain.mjs,seed-core.mjs}`（只换范围形状，G02 指标口径与操作名不动）、`apps/engine/test/stage-3/task-3g-01/read-split.test.ts`、`apps/engine/test/slice-3g-01/read-split.slice.test.ts`、`packages/domains/organization/test/stage-3/task-3g-03/world-preset.test.ts`、`apps/engine/test/stage-3/task-3g-04/world-roster.test.ts`、`apps/engine/test/stage-3/task-18/session-query.test.ts`、`packages/command-runtime/test/stage-2/task-6/trusted-frame.test.ts`、`apps/engine/test/stage-2/task-27/subagent-reports.test.ts`、`apps/cli/test/stage-2/task-20/wakeups.slice.test.ts`、`apps/engine/test/stage-3/task-i9/world.ts`、`apps/supervisor/test/stage-2/task-wire/{wakeups.ts,pressure-assembly.mjs}`、`packages/contracts/test/stage-3/task-1a/migration.test.ts`、`packages/contracts/test/stage-3/task-1b/migration.test.ts`、`apps/engine/test/task-29/handoff.test.ts`、`apps/engine/test/stage-3/task-19/remote-approval.test.ts`、`packages/command-runtime/test/task-21/managed-action.test.ts`、`packages/system-integrations/test/task-22/managed-tools.slice.test.ts`、`packages/domains/conversations/test/task-3/mailbox.test.ts`、`packages/command-runtime/test/task-3/first-letter.test.ts`、`apps/engine/test/stage-2/task-3/unchanged-mail.ts`、`packages/contracts/src/validator-group.ts`（删 `'x-legacy'` 关键字）、`packages/domains/budget/src/settle.ts`（只把预留时定下的 `nodeBudget` 传给 `moneyScopes`）、`packages/domains/wakeups/test/task-3/mail.test.ts`、`packages/sqlite-store/test/fix-mailread/mail-read.test.ts`、`packages/system-integrations/test/stage-3/task-5/check-native.cjs`（期望方法表补 `enrollDesktop`）、`apps/supervisor/test/slice-ichain/chain.test.ts`（RAW 派 studio 业务单时显式带 studio 节点范围，原有断言不改；临时岗按创建者当前会话范围冻结，不再靠任命隐式补范围）。第 8 节旧范围夹具专项命中 `**/test/**` 下的夹具、脚本、Rust、JSON、MJS/CJS 文件同样授权。
- **动作**　按每个活跃 schema 字段及其生成类型反查 import 和内联 JSON/SQL 键，记录生产写者、读者、CLI/MCP 例和签名消费者。生成器去 x-legacy/legacyFields 和类型参数，TS、Rust 同源重生。持久范围只收显式联合形状。请求可省略选择时，从当次会话/有效任命/目标岗解析后落完整范围；历史、迟报、交货取原冻结值。World/Node 预算和账号单位分列；仅模板声明的节点类型/世界根允许设限或授权，按契约五格开轮、注入和选根。任命/审批/撤提醒键、设备授权与原单资产一路改到 SQL、签名目标及 CLI --node。核 G04 已同步升至 18 或下一未占号；同阶段后续建库改动用同一份最终定义及独立新库。旧非空库在业务写前报告实际/所需版本。 在 work.json 的 Worker 定义一次删去 parent 属性及必填项，改记创建请求、发起岗位和显式范围。workers.ts、relations.ts、assignment-commands.ts 与本机/远端 round-config.ts 同笔切换；厂商子项的真实父轮号继续保留。同步改 review.ts、settings-review.ts 的范围、签名目标与规范字节，从已编译的同源审阅模块运行 embed-review.cjs --swift 重生 EmbeddedSettingsReview.swift，再构建原生夹具。performance.ts 及 mailbox-proof.ts 的业务范围实参改为 node，G04 已更新的 RAW 地址继续生效。
- **本地证明与完成标志**　用正式生成命令、TS/Rust 构建及新库走无参查当前任命、显式错范围、世界来信给节点任命岗。分别测双承载、仅预算、仅凭据、两者皆无、世界根两种模板；断言适用桶、授权设备与版本及拒绝零写。跨节点改组织后历史原单、工作目录、费用仍在原范围。旧库打开前后取摘要；空路径实建，缺范围/混形/跨世界持久行及旧签名均拒。全仓枚举旧生成视图和运行中的业务推断，留仅指公司模板具体业务的合法命中。用已完成并清信的派单核冻结范围及账桶，缺信封不会退成世界账。 同一候选跑增量 pnpm build、owner.test.ts（reviewOperation）、U14 quick 和 mailbox-proof 的原派单链。核生成的 TS/Rust Worker 已无组织 parent、创建来源可追、当前范围能签注，保留旧形状拒绝的断言。
- **依赖**　G04
- **派给谁**　Hydrogen。

### Task-G06 — 在世界写事务发布记忆和盲评来源

- **目标**　发信返回即可读到原文；只有记忆子块失败才由原号补记，私答在失败窗口仍按原权限读取。
- **写面**　`apps/engine/src/execution/{approval-commands.ts,handoff-material.ts,ingest.ts,message-source.ts,round-activity.ts,wake.ts}`、`apps/engine/src/memory/{consume-final.ts,mail-evidence.ts}`、`apps/engine/src/runtime/{final-collection.ts,final-reader.ts,round-updates.ts,world-views.ts}`、`packages/command-runtime/src/{assignment-commands.ts,collaboration-ports.ts,execute.ts,group-commands.ts,inbox-commands.ts,ports.ts,work-ports.ts}`、`packages/contracts/generated/**`、`packages/contracts/schema/{collaboration.json,original.json}`、`packages/domains/memory/src/{originals.ts,relations.ts}`、`packages/search-views/src/{conversation-groups.ts,original-links.ts}`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/backup/verify.ts`、`packages/sqlite-store/src/{group-read.ts,read-worker.ts,role-activity-read.ts,source-visibility.ts,world-db.ts,writer.ts}`、`packages/sqlite-store/test/slice-3g-06/**`、`packages/sqlite-store/test/stage-3/task-3g-06/**`、`apps/engine/test/stage-2/task-13/group-mail.test.ts`、`apps/engine/test/stage-2/task-ov2/artifact.test.ts`、`apps/engine/test/stage-2/task-wire/public.test.ts`、`apps/engine/test/stage-3/task-3f-05/archive.test.ts`、`apps/engine/test/stage-3/task-9/peer-collection.test.ts`、`apps/engine/test/stage-3/task-9/peer-mail.test.ts`、`packages/search-views/test/stage-2/task-29/role-activity.test.ts`、`packages/sqlite-store/test/stage-2/task-12/collaboration.test.ts`、`packages/sqlite-store/test/stage-2/task-16/inbox.test.ts`、`apps/engine/test/stage-3/task-22/remote-evidence.test.ts`、`apps/engine/test/stage-3/task-i9/groups.test.ts`。含 group-read 与迁出后的 source-visibility，以及 read-worker 的通用快照。mailIsVisible、canReadAction、workIsVisible 在本窗接通。A9 的撤除由 del3 交接。 另含第 8 节记忆及盲评旧输入专项，限本单直接导致失败的既有测试。首派盘点后补（调度方）：`scripts/performance/3g/{bench-worker.mjs,explain.mjs,lib.mjs,seed-core.mjs,verify-equivalence.mjs}`、`apps/engine/test/stage-3/task-3g-01/read-split.test.ts`、`apps/engine/test/slice-3g-01/read-split.slice.test.ts`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-9/fixture.ts`、`apps/engine/test/stage-2/task-4/round-input.test.ts`、`apps/engine/test/stage-2/task-24/handoff.test.ts`、`apps/engine/test/slice-3f-05/final-reader.slice.test.ts`、`apps/engine/test/stage-3/fxa/assignment.test.ts`。约束：`lib.mjs` 的快速造库写口与 `writer.ts` 的同事务发布、序号、新表和回执剥正文保持逐字节等价，`verify-equivalence.mjs` 改对新表；`explain.mjs` 原位改写第 16、17、32、33 条，总数仍为 36；G02 指标口径和 `instrumentWriterDatabase` 不变；既有测试只替换被删表、域和旧全量收集调用，不删用例、不降断言。`worldSchemaVersion` 保持 18；`sqlite-store` 经已有 `@rawdesk/command-runtime` 依赖复用 `@rawdesk/memory`。首审后补（调度方）：`writer.ts` 超过工程规范 800 行拆分线，记忆发布与补记拆进新建的 `packages/sqlite-store/src/memory-publication*.ts`（包内私有，不改 package.json 导出）。
- **动作**　在原世界写者分配稳定序号，四类创建的排序按契约。用 SAVEPOINT 一起发布原文、消息映射、显式关系、受众与查询索引；同笔失败只回滚子块，保存原来源和创建位置。主事务失败全撤。私答直接发布私密原文，失败载荷入独立表，通用快照取不到；先验汇总人，缺原文时在触发器前返回 WRITE_CONFLICT、retry=reconcileFirst、零投递。去盲评专表、预约行，按实际投递重写 reveal 约束。来源持有者区分世界/岗位；回复、审批、更正、派单、交货取规范原文键。统一按受众和显式揭示批量核查工具输入、对应输出、图边、交接与草稿。收集器只补失败来源，按原号先端点后关系。去 collection/final 单行、world.sql 的 WHEN 'memory.collection' THEN id = 'final'，接 del3 已删 A9 indexRoundControls 的结果，只撤剩余 execution.mailIndex/byCommand 启动扫描、mailCommand、mailContext 的定义与常规写入；同窗把 wake 的原范围、审批来源/回复、旧群列表的末次发言与私答、活动 originalsThrough 和原文图换到新事实；移除 mailSkipped，通用读线程不可直出私答。保留 F08b 已提交的草稿顺序，到 G11 才切公开分页协议。图及活动 originalsThrough 从同快照可见最早缺口减一派生，无缺口取 W。回执先对完整规范请求算摘要，再剥正文、按引用及当前权限重构。控制事件的 finalEvidence 和相应原文只留控制事实、messageId/recordId。在写者将 G02 的四个单调时刻关联实际事务。 将统一非聊天消息鉴权放入 sqlite-store/src/source-visibility.ts。由 openRoleActivityRead 的 mailIsVisible、canReadAction、workIsVisible 在同一读快照调用，覆盖 role-activity-read.ts 基线行 95、100、116 和 world-views.ts 行 44。记忆消息映射或在途信封/待补记身份均可解析，再核持有者、受众及当时的揭示关系与当前权限。同步改 group-read.ts 的私答读取及 read-worker.ts 的通用快照；collectControlEvent 只写控制引用。G08/G10/G11/G14 直接消费此实现。
- **本地证明与完成标志**　停收集循环，发信/轮终返回后另一个连接已见逐字原文、引用、位置。分别在原文/关系处注错：工作事实成功、聊天无早泄、图/活动水位只滞后受影响读者。重启补记，原号只发布一次；改正文复用命令号冲突。私答失败时用通用快照、无权直读、工具及提前揭示实查；补记后一次合法揭示。用无信行样库验证世界级直读、备份还原、审批原文与控制引用。 在 G06 单独的工作树中用 openRoleActivityRead 直接跑三个入口：已清信和保存点失败尚未补记时，有权岗均可见原审批及工作，未授权私答的身份和受限引用均不可见；普通聊天仍只返回已提交记忆。 在同一候选跑本单直接影响的原测试，核对每个用例的原断言、失败条件及 enforced 场景仍执行。
- **依赖**　G01、G02、G05
- **派给谁**　Hydrogen。

### Task-G07 — 验证三套原生设置确认与签名

- **目标**　本人看到的范围、额度和逐项授权与引擎实际验的规范字节一致。
- **写面**　`packages/system-integrations/test/slice-3g-07/**`、`packages/system-integrations/test/stage-3/task-3g-07/**`、`scripts/build-owner-proof.mjs`；首派盘点后补（调度方）：`packages/system-integrations/src/native-owner/{review.ts,settings-review.ts}`、`packages/system-integrations/native/owner/embed-review.cjs`、`packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/{Services.swift,SettingsReview.swift,EmbeddedSettingsReview.swift}`、`packages/system-integrations/test/task-s1owner/confirmation.test.ts`、`packages/system-integrations/test/slice-2/owner-proof-dev.slice.test.ts`、`packages/system-integrations/test/stage-3/task-5/owner.test.ts`、`apps/supervisor/test/stage-3/slice-1/trust-prompt.slice.test.ts`、`packages/system-integrations/test/task-36/integration.py`。按架构 Stage-3G 原生持钥程序一行，`native-owner/review.ts` 与 `settings-review.ts` 经 `embed-review.cjs` 同源嵌入 Swift 和 C++，Mac 固定程序的独立操作审阅改走嵌入源，`Services.swift` 里重复的手写校验删掉；三端返回同一错误码。用现行 native/owner/embed-review.cjs、binding.gyp 实际生成并执行 review-source.h，不把验收目录中的头文件入库。
- **动作**　用 G05 交付的 review.ts、settings-review.ts、EmbeddedSettingsReview.swift 和生成器，重编并实跑 Mac 固定程序；按 binding.gyp 同一生成动作产出 Windows/Linux 使用的 review-source.h，在本地分别执行其中真正嵌入的审阅内容。只写本单证明及必要的实跑组装，系统本人确认归 F。
- **本地证明与完成标志**　同一组节点改额、逐设备/资源授权、取消、替换目标和旧形状逐端核显示、规范字节、前后值、预期版本及拒绝零写；CLI/含需确认项的批量保存和桌面仅改预算各走原产品路径。记录候选与嵌入摘要，系统弹窗与真实签名由 F 本人跑。复用已清授权通知信的实例，按设置目标、授权版本及设备号复核签注。
- **依赖**　G05
- **派给谁**　Hydrogen。

### Task-G08 — 把等待、老板卡与资产改为按业务原件读取

- **目标**　信删后仍能按原权限开卡、回复、查待办、取附件和交货，记忆暂缺也能继续办原事。
- **写面**　`apps/engine/src/execution/{handoff-material.ts,peer-artifacts.ts,peer-delivery.ts,peer-mail-read.ts}`、`apps/engine/src/runtime/final-reader.ts`、`apps/engine/test/slice-3g-08/**`、`apps/engine/test/stage-3/task-3g-08/**`、`packages/command-runtime/src/{assignment-commands.ts,collaboration-ports.ts,inbox-commands.ts,managed-action.ts,wait-commands.ts}`、`packages/domains/owner-inbox/src/item.ts`、`packages/search-views/src/original-links.ts`、`packages/sqlite-store/src/{read-worker.ts,work-source.ts}`。经 G01 的 work-source 和 G06 的 openRoleActivityRead 调用权威解析。 首派盘点后补（调度方）：`packages/command-runtime/src/ports.ts`、`packages/sqlite-store/src/writer.ts`（扩 `TransactionReader`，可见性直接调 `source-visibility.ts` 已有读口，不另写规则）、`packages/command-runtime/src/peer-outbox.ts`（发端同事务写无正文的已发信元数据内部域，`acknowledgePeerMail` 改读它）。不动 `devices` 契约与 schema、`world.sql`、`world-commands.ts`、`peer-grants.ts`。
- **动作**　按同一读快照解析记忆消息映射或仍在途信封/待补记身份，再核原范围、来源、受众、资产授权与私答限制。开卡冻结作者、命令号、成员版本、会话、目录及来源，以原卡去重/回复/撤回并按 F08 分流。等待匹配可见受众、揭示与交货；原单读域按原单和资产引用取件。附件目录与续传取设备清单和资产事实。换岗材料依原单冻结目录、原文引用及私密关系。审批原文图、卡上最后发言和消息回复沿原号。 非聊天业务读权复用 G06 已接通的 openRoleActivityRead/source-visibility；不另写消息可见性判断。
- **本地证明与完成标志**　分别在已清传输行和保存点失败尚未补记的世界，用正式调用取原单、原审批、待办、附件、交货、开卡/回复和等待匹配。合法岗得到原版本、摘要与来源；未授权者取不到标识。系统提醒不进岗位卡，同一授权卡只生成一次；补记后重读与原号一致。
- **依赖**　G06
- **派给谁**　Hydrogen。

### Task-G09 — 按岗取在途输入，保留原轮消费证据

- **目标**　叫醒一个岗只找它仍可带入的信。删掉已消费的一封后，同批余项和迟报仍能归原轮。
- **写面**　`apps/engine/src/execution/{account-recovery.ts,dispatch.ts,handoff-worker.ts,ingest.ts,intervene.ts,peer-round-actions.ts,provider-requests.ts,round-activity.ts,round-admission.ts,round-boundary.ts,round-preparation.ts,triggers.ts,wait-boundary.ts,wake.ts}`、`apps/engine/test/slice-3g-09/**`、`apps/engine/test/stage-3/task-3g-09/**`、`packages/domains/conversations/src/{delivery.ts,mailbox.ts,members.ts}`、`packages/domains/wakeups/src/{mail.ts,occurrences.ts,sources.ts}`。若离线计划需要在途组合索引，由 G15 独占 SQL 落地。 合入切片后补（调度方）：`scripts/performance/3g/seed-core.mjs`，快速造数写 `execution.openInput` 等轮批行时与真实写者同形（直接调生产函数），让真实/快速逐字节对账恢复一致。
- **动作**　available/nextMail/prepareMailWake/refreshWake 用完整收件岗、状态、不可变发送序和占用定位首个有效触发，批取所有该轮来信及成员版本；选范围与开轮复用同一读版本，跨事务重核。区分点名、静默、来源抑制、办公室/节点和原单副本。冻结 attempt、prompt/vendorRequest、各输入和 evidenceRef。收到只推进 received，只有精确消费才记 consumed。把待醒选择与 advanceMailPosition 分离，在途/未读数按实际投递计算。挂起、转下轮、交接、本机/跨机放弃按确证未发归还；已发未知保留原轮。控制活动按 G06 引用取作者、会话和更正。
- **本地证明与完成标志**　小样同时有点名、旁听、不同范围/目录、插话、派单副本和未决输入，核首个触发及整批实际 ID。两封同批先部分消费，移除首封的全部专属行后，迟到重报和第二封消费只各记一次。重启还能用原 attempt 取回证据和剩余输入；临时岗续轮取原单目录。未决不挡邻岗，额度满仍收信、不杀活轮。
- **依赖**　G06
- **派给谁**　Hydrogen。

### Task-G10 — 按事件和岗位读取活动页及增量

- **目标**　单岗和全局首页直接取最近一页，历史与断线补读能接上同次提交的剩余变化。
- **写面**　`apps/engine/src/runtime/activity-page.ts`、`apps/engine/test/stage-3/task-i10/system-messages.test.ts`、`apps/engine/test/stage-3/task-i16/subscription.test.ts`、`fixtures/field-regressions/{U10.json,U15.json}`、`packages/contracts/generated/**`、`packages/contracts/schema/base.json`、`packages/search-views/src/role-activity.ts`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/role-activity-read.ts`、`packages/sqlite-store/test/slice-3g-10/**`、`packages/sqlite-store/test/stage-3/task-3g-10/**`、`apps/engine/test/stage-2/task-wire/public.test.ts`、`apps/engine/test/stage-3/fxa/activity.test.ts`、`apps/engine/test/stage-3/task-22/remote-evidence.test.ts`、`apps/engine/test/stage-3/task-3f-08/field.test.ts`、`packages/search-views/test/stage-2/task-29/role-activity.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`（只适配活动查询与订阅）；首派盘点后补（调度方）：`apps/engine/test/stage-3/task-3g-01/read-split.test.ts`、`apps/engine/test/slice-3g-01/read-split.slice.test.ts`、`apps/supervisor/test/slice-ichain/chain.test.ts`、`apps/engine/test/slice-3f-08/views.slice.test.ts`、`apps/supervisor/test/slice-i16/stream.ts`、`apps/supervisor/test/stage-3/slice-1/paired.slice.test.ts`，只把活动查询与订阅适配到新断点和批返回，不删用例、不降断言，在线唤醒验证保留。`scripts/performance/3g/*` 不归本单，活动冷补的新协议由 G15 切换。活动路由和订阅写 runtime/activity-page.ts；role-activity-read.ts 只改活动取数，复用 G06 已提交的鉴权。 另含第 8 节岗位活动旧批格式专项，限本单直接导致失败的既有测试。
- **动作**　按 G06 同提交位置规则定位 F08 事件与相关岗位，事件按原号去重；在 W 批取该页全部岗位的 wait、occurrence、liveResource 和派单状态。首页最近百事件附所选岗快照，翻页固定 W 不重带快照；订阅按排他位置交 events/from/through/caughtUp，每批至多 100。同岗同提交只更新一次。用实际原号查无本机收件人的审批、在岗、阻塞和历史，原文水位来自 G06。全局与单岗都重验权限。 非聊天业务读权复用 G06 已接通的 openRoleActivityRead/source-visibility；不另写消息可见性判断。
- **本地证明与完成标志**　删信后查单岗/全局、待批审批、待办和原请求，核事件号、可见性、committedThrough 与 originalsThrough。在一笔提交中断开超过 100 项的读取再续，事件无漏重；翻历史不改实时位置。用小样计划和调用数证明按岗定位且批取快照。 在同一候选跑本单直接影响的原测试，核对每个用例的原断言、失败条件及 enforced 场景仍执行。
- **依赖**　G06
- **派给谁**　Hydrogen。

### Task-G11 — 把两条聊天读路径接到记忆分页与变更流

- **目标**　老板打开、翻页、实时接收和断线续读同一段聊天，页外更新和草稿各归原位。
- **写面**　`apps/cli/src/mail.ts`、`apps/engine/src/execution/world-commands.ts`、`apps/engine/src/mcp/tool-schema.ts`、`apps/engine/src/runtime/{mail-routes.ts,readers.ts,round-updates.ts,world-views.ts}`、`apps/engine/test/slice-3g-11/**`、`apps/engine/test/stage-3/task-3g-11/**`、`apps/engine/test/stage-3/task-i16/subscription.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-proof.ts`、`apps/supervisor/test/stage-3/slice-i14/performance.ts`、`fixtures/field-regressions/{U03.json,U14.json,U15.json}`、`packages/contracts/generated/**`、`packages/contracts/schema/{base.json,collaboration.json}`、`packages/search-views/src/conversation-groups.ts`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{conversation-page.ts,group-read.ts,read-worker.ts}`、`scripts/test-3f-performance.mjs`、`apps/engine/test/stage-2/task-13/group-mail.test.ts`、`apps/engine/test/stage-2/task-18/waits.test.ts`、`apps/engine/test/stage-2/task-wire/public.test.ts`、`apps/engine/test/stage-3/task-15/peer-grants.test.ts`、`apps/engine/test/stage-3/task-3f-07/field.test.ts`、`apps/engine/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/stage-3/task-9/peer-mail.test.ts`、`apps/engine/test/stage-3/task-i16/round-updates.test.ts`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-i19/organization-notice.test.ts`、`apps/engine/test/stage-3/task-iorg/organization.test.ts`、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts`、`packages/sqlite-store/test/stage-2/task-16/inbox.test.ts`、`apps/engine/test/stage-3/task-i9/groups.test.ts`。仅改公共聊天页、订阅及其直接消费者。五读夹具从 G05 交入。 另含第 8 节聊天旧读口专项，限本单直接导致失败的既有测试。 另含首派 BLOCKED 后调度方补入（协调 509）：生产 `packages/command-runtime/src/wait-commands.ts`（删 `WaitServices.readMailbox`）、`packages/sqlite-store/src/{role-activity-read.ts,source-visibility.ts,memory-publication.ts,memory-publication-statements.ts}`、`packages/search-views/src/role-activity.ts`（岗位活动里的聊天切到新条目格式、从记忆读）、`apps/engine/src/runtime/final-collection.ts`（补记发布后广播唤醒）、`scripts/performance/3g/bench-worker.mjs`（只换聊天读/订阅入参与计数，G02 口径不动）；既有测试 `apps/engine/test/stage-3/task-3g-01/read-split.test.ts`、`apps/engine/test/slice-3g-01/read-split.slice.test.ts`、`packages/contracts/test/stage-3/task-3g-05/frozen-scope-and-db.test.ts`、`packages/sqlite-store/test/stage-3/task-3g-06/{atomic-publication.test.ts,blind-and-visibility.test.ts,savepoint-reconciliation.test.ts}`、`packages/sqlite-store/test/slice-3g-06/memory-publication.slice.test.ts`、`apps/engine/test/stage-3/task-3g-08/waits-and-inbox.test.ts`、`packages/sqlite-store/test/slice-3g-10/activity-stream.slice.test.ts`、`packages/sqlite-store/test/fix-mailread/mail-read.test.ts`、`apps/cli/test/stage-2/task-20/wakeups.slice.test.ts`、`apps/supervisor/test/slice-ichain/chain.test.ts`、`apps/supervisor/test/slice-i16/stream.ts`、`packages/sqlite-store/test/stage-2/task-12/collaboration.test.ts`、`apps/engine/test/s4fix/terminal-reply.test.ts`、`apps/engine/test/stage-2/task-2/organization.test.ts`、`packages/search-views/test/stage-2/task-29/role-activity.test.ts`、`apps/engine/test/slice-3f-08/views.slice.test.ts`、`apps/engine/test/stage-2/task-19/triggers.test.ts`、`apps/engine/test/slice-3f-01/world-runtime.slice.test.ts`、`apps/engine/test/stage-3/slice-i14/first-install.slice.test.ts`、`apps/supervisor/test/slice-3f-07/paired-chain.slice.test.ts`、`apps/supervisor/test/stage-3/slice-3/mail.slice.test.ts`（只改到新读口、新形状，原用例和断言保留）。
- **动作**　统一旧 mailboxReader 与公开 world-views；首读取快照 W 下已发布的最近百项，页内按创建位置升序，末页才 complete。游标含身份/过滤/W/最老创建位置并重验当前权限；提交中间和提交末尾两类排他断点均可续。按契约返回四种条目、可见在途明细、终态位置及轮变化，同笔交付全局排序。补记以新发布位置出现并放回原创建位置，断点前已见发布也能按原键收终态；合并创建和完成不能跨未交对象。盲评按身份只显示一种条目，每封揭示独立完成。会话列表末次时间取实际可见原发生时刻；轮终先发布正式回复再清草稿，失败保留至补记，明确无回复才直接清。无关提交稳态零空包。 非聊天业务读权复用 G06 已接通的 openRoleActivityRead/source-visibility；不另写消息可见性判断。
- **本地证明与完成标志**　两种读口与 CLI/MCP 均验默认会话/全岗筛选。250 条翻成 100/100/50，101 项同提交在第 100 项后重连；翻旧页同时收到新信、旧卡更新和已删信终态，断点和缓存均无漏重。另验非消息独占一页、四类同笔、空页、错游标、迟补、已删信上回复、两封分别揭示、三类读者和三种草稿交接。逐键对照写者和真实权限，读取不触发消费/唤醒。 在同一候选跑本单直接影响的原测试，核对每个用例的原断言、失败条件及 enforced 场景仍执行。
- **依赖**　G06、G08、G10
- **派给谁**　Hydrogen。

### Task-G12 — 取消组织上级判定，按原事项交办与接班

- **目标**　同世界岗位能点名传话、管理另一岗、沿原单收成果；本轮汇报回自己的老板对话。
- **写面**　`apps/engine/src/execution/{agent-commands.ts,handoff-material.ts,handoff-worker.ts,ingest.ts,intervene.ts,message-source.ts,role-agent.ts,role-input.ts,round-config.ts,subagent-reports.ts,work-commands.ts}`、`apps/engine/test/slice-3g-12/**`、`apps/engine/test/stage-3/task-3f-04/appointments.test.ts`、`apps/engine/test/stage-3/task-3f-07/field.test.ts`、`apps/engine/test/stage-3/task-3g-12/**`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-ichain/appointments.test.ts`、`fixtures/field-regressions/{U19a.json,U19b.json,U20.json,U21.json}`、`packages/command-runtime/src/{assignment-commands.ts,group-commands.ts,harness-ports.ts,occupancy-commands.ts,organization-commands.ts,work-ports.ts}`、`packages/domains/assignments/src/{todos.ts,work.ts}`、`packages/domains/occupancy/src/{close-worker.ts,handoff-input.ts,handoff.ts,subagents.ts}`、`packages/domains/organization/src/{relations.ts,workers.ts}`、`packages/domains/workspaces/src/{files.ts,trees.ts}`、`packages/search-views/src/original-links.ts`、`presets/default/roles/{leader.json,pm.json,raw.json}`。岗位角色提示为 G04 改名后的 raw.json 及 leader.json、pm.json。本窗不写 mail-routes.ts、world-commands.ts 或 schema。另含 `packages/command-runtime/test/stage-2/task-6/trusted-frame.test.ts`、`apps/engine/test/stage-2/task-27/subagent-reports.test.ts` 和第 8 节上级判定旧签名专项，限本单直接导致失败的既有测试。 另含首派 BLOCKED 后调度方补入（协调 519）：`packages/command-runtime/src/ports.ts`（`MemorySourceContext` 加纠偏关联的原事项目标）、`packages/sqlite-store/src/{memory-publication.ts,memory-publication-pending.ts}`、`apps/engine/src/memory/consume-final.ts`（发布与补记重放时同步写纠偏原文指向原单、派单原信或原请求的 `supplements` 显式关系）、`apps/engine/src/mcp/tool-schema.ts`（删「父岗位」「supervises」旧提示）。不改 schema，`Correction` 与 `work.json` 不加字段。实施首审后补（协调 522）：`presets/default/world.json` 默认世界关系名 `supervises` 改 `link`，随之改 `packages/domains/organization/test/{task-3/preset.test.ts,stage-3/task-3g-03/world-preset.test.ts}`、`apps/engine/test/stage-3/task-iorg/organization.test.ts`；`apps/engine/test/stage-2/task-2/organization.test.ts` 删 `read-direct-report-chat` 权限标签。复审后再补（协调 523）：`packages/domains/organization/src/world-preset.ts`（内嵌默认预设的同名关系）、`apps/supervisor/test/stage-2/task-wire/pressure-assembly.mjs`、`apps/engine/test/stage-3/task-3g-04/world-roster.test.ts`、`packages/domains/organization/test/stage-3/task-3g-03/test-presets.ts`（注释里的 supervision edges）。
- **动作**　移除 controlsChild 和按上级推 actor/收件/读权限的逻辑。岗位与老板可管理同世界任意岗，单停真实厂商子项仍验父轮、代次和已证驱动能力。临时岗按原创建请求冻结任命、执行机、目录、范围，随后独立。组职责按明确组/链接版本，原单冻结 origin，转单/返工沿原号；主动传话点明收件人，本轮最终回复只进 owner/本岗。纠偏只在交办方原事项关联原文，移除 supervisorAtSource/read-direct-report-chat。同世界普通工作记录可主动查看，私料和盲评依原授权。 派单/交还由 assignment-commands.ts、work-commands.ts 取原单；定向传话由 group-commands.ts 取实际双方；干预及最终汇报由 intervene.ts、ingest.ts 取原动作与本岗。纠偏入口在 original-links.ts 与原单/原文写者接显式关系。RAW、Leader、PM 提示移除上级标签；G11 独占 mail-routes.ts、world-commands.ts 的公共聊天读路径。
- **本地证明与完成标志**　契约退出 2–5 各建可独立重开的零节点世界：静默/点名、同轮传话和汇报；定向/公开竞争认领一胜、显式转单/他岗停临时岗；子单/原单交真文件及返工；暂停/换人后原岗收件，携进度和清空两种接班。移除传输行再按原单取回聊天、交货摘要、纠偏、未消费来信及原账。同岗跨两节点后逐单核目录；无链接岗可管理，不能误停另一厂商子项。
- **依赖**　G05、G08、G09、G11
- **派给谁**　Hydrogen。

### Task-G13 — 核对原轮恢复、额度周期和逐桶结算

- **目标**　外发前后退出、配置竞争或迟报发生时，原意图最多开一次，钱、额度及输入均能逐笔核对。
- **写面**　`apps/engine/src/execution/{account-recovery.ts,dispatch.ts,peer-round-actions.ts,pending-recovery.ts,provider-requests.ts,round-admission.ts}`、`apps/supervisor/test/slice-3g-13/**`、`apps/supervisor/test/stage-3/task-3g-13/**`、`packages/command-runtime/src/{account-commands.ts,admit-round.ts,pricing-commands.ts,round-ports.ts}`、`packages/domains/budget/src/{limits.ts,prices.ts,reserve.ts,settle.ts}`。只接同协议恢复，复用已合入的 F05、F07。 另含首派 BLOCKED 后调度方补入（协调 508）：`apps/engine/src/execution/round-messages.ts`（实施首审后补，协调 512：本机正常开轮收到 `driver.openRejected` 后标记已处理并重新调度）、`apps/driver-host/src/{claude-host.ts,engine-link.ts,sessions.ts,shared-host.ts}`、`apps/supervisor/src/{host-messages.ts,host-reconnect.ts,host-recycle.ts,host-session.ts,peer-executor.ts,peer-host.ts}`、`packages/domains/occupancy/src/attempt.ts`、`apps/engine/src/execution/reconnect-actions.ts`，以及既有测试 `apps/supervisor/test/stage-2/task-ov1/guardian.test.ts`、`apps/engine/test/stage-3/task-3f-05/host-exit.test.ts`、`apps/supervisor/test/stage-3/slice-7/peer-session.slice.test.ts`（只改到新入参和新消息形状，原断言保留）。用于宿主交回未发回执、执行机重启后查原号、释放已开运行时但输入未发的原轮、失联观察带回代次与行版本、放弃后的未发拒执进原账。
- **动作**　按原世界、领域、原号、代次与行版本登记，在事务外取证，回写复核版本。received/notSent/unknown/actionable 各走原有出口。主机持账，比较实际发送、原许可是否已用、原输入与消费号；未发有证才释放，可能已发按契约保留占用或以有根据的用量/估算结清。金额按桶的持仓和有符号 posting 稽核；订阅按 windowCycle，credits 按官方余额覆盖占款。80% 提醒一次，100% 停新派单与定时唤醒。结清和释放互斥。沿 del3 后的现行周期键。
- **本地证明与完成标志**　六类故障分开做：两岗各要 60、任一适用桶只余 100；改限额/换账号/撤授权交错；旧预留跨窗口重置；真实进程在外发前和可能已发处退出；两实例写前/提交后确认丢失；并发终态、乱序用量与价格正负订正。每项记独立预期、实际外发/批准/交货数、原号、输入与每桶差额；同号重放后差额为零，邻岗可继续。用已删输入/收到迟报检查原轮仍可查。
- **依赖**　G05、G09
- **派给谁**　GPT（Astra max）。引擎、宿主和执行机竞争回报又可能崩溃，错判许可会静默重开、重复结算或少扣，普通单机顺序用例看不出。

### Task-G14 — 两端按原号确认整信终态和附件

- **目标**　跨机删去发件载荷后，两端仍能核对原单、收件结果与附件，重连不会重复交货。
- **写面**　`apps/cli/src/mail.ts`、`apps/engine/src/execution/{intervene.ts,peer-artifacts.ts,peer-delivery.ts,peer-mail-read.ts,peer-mail.ts,peer-receive.ts,remote-evidence.ts}`、`apps/engine/src/mcp/tool-schema.ts`、`apps/engine/src/runtime/{device-routes.ts,world-views.ts}`、`apps/supervisor/src/{peer-delivery.ts,peer-mail.ts}`、`apps/supervisor/test/slice-3g-14/**`、`apps/supervisor/test/stage-3/task-3g-14/**`、`packages/command-runtime/src/{peer-inbox.ts,peer-outbox.ts}`、`packages/contracts/generated/**`、`packages/contracts/schema/{devices.json,intervention.json}`、`packages/domains/devices/src/{ports.ts,routes.ts}`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{delivery-status.ts,group-read.ts,read-worker.ts}`、`apps/engine/test/s4fix/terminal-reply.test.ts`、`apps/engine/test/stage-3/task-1c/peer-cancellation.test.ts`、`apps/engine/test/stage-3/task-22/remote-evidence.test.ts`、`apps/engine/test/stage-3/task-3f-01/mail-recovery.test.ts`、`apps/engine/test/stage-3/task-9/peer-mail.test.ts`、`apps/engine/test/task-18/intervene.test.ts`、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts`、`packages/contracts/test/stage-3/task-1a/peer-mail.test.ts`、`packages/contracts/test/stage-3/task-1c/peer-cancellation.test.ts`。投递状态公开入口在 world-views.ts，设备读及确认以原始设备身份核权。 另含第 8 节跨机投递旧终态专项，限本单直接导致失败的既有测试。 另含首派 BLOCKED 后调度方补入（协调 525）：`apps/engine/test/stage-3/task-3g-08/handoff-and-peer.test.ts`，只给两处手写确认对象补 `state: 'inFlight'`，断言不动。
- **动作**　发端和收端分别存原来源/目标、代次、号、序号、摘要、两端提交和独立资产引用。判重查记忆映射及在途/待补记，同源异命令冲突，异源碰号消歧。按契约切 PeerMailAcknowledgement 两态与 deliveryStatus 四数组。acknowledgePeerMail 按当前认证连接核双方与原投递、附件及收端完成位置；路由收件水位和岗位消费分开。首次合法完成单调落设备事实及待回报，删 outbox 后仍可验重放。撤对或永久错误不改已成的本地终态。确证未发按 F07 取消。接收世界先存本地终态和待回报位置，发送世界收到已处理原号确认且附件责任解除才释放。自身的办完不以对方也删行为条件。将事实变化交给 G15 按号重核。 非聊天业务读权复用 G06 已接通的 openRoleActivityRead/source-visibility；不另写消息可见性判断。
- **本地证明与完成标志**　双独立根的实际配对连接分别在写入前、目标提交后丢确认，重启一端、复用原号查两端。删掉 outbox 后同号终态重发、迟到 inFlight 不复活或扣账；错误摘要、冲突位置、错世界零写。收方已办完而撤对/回报永久失败，本地证据仍在；待补记期间合法附件/交货能取，未授权被拒。查 deliveryStatus 已完成项无逐岗名单，更正可独立查。 在同一候选跑本单直接影响的原测试，核对每个用例的原断言、失败条件及 enforced 场景仍执行。
- **依赖**　G08、G09、G11、G12、G13
- **派给谁**　GPT（Astra max）。两端独立提交后可能在确认落库前断线或重启，乱序重报会静默重复交货或丢终态，顺序成功用例看不出。

### Task-G15 — 按真实依赖完成整封信的物理删除

- **目标**　最后一个依赖满足即删除信封与专属行；中途退出或迟到回执都能按原号继续。
- **写面**　`apps/engine/src/execution/{ingest.ts,intervene.ts,peer-mail.ts,provider-requests.ts,wake.ts}`、`apps/engine/src/runtime/final-collection.ts`、`packages/command-runtime/src/{execute.ts,peer-inbox.ts,peer-outbox.ts,ports.ts}`、`packages/domains/conversations/src/{delivery.ts,mailbox.ts}`、`packages/search-views/src/role-activity.ts`、`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{role-activity-read.ts,writer.ts}`、`packages/sqlite-store/test/slice-3g-15/**`、`packages/sqlite-store/test/stage-3/task-3g-15/**`、`scripts/performance/3g/{bench-worker.mjs,diag-scaling.mjs,explain.mjs,lib.mjs,run-bench.mjs,seed-core.mjs,seed-dbs.mjs,verify-equivalence.mjs}`、`apps/engine/test/s4fix/terminal-reply.test.ts`、`apps/engine/test/stage-2/task-11/intervention.test.ts`、`apps/engine/test/stage-2/task-13/group-mail.test.ts`、`apps/engine/test/stage-2/task-18/waits.test.ts`、`apps/engine/test/stage-2/task-2/organization.test.ts`、`apps/engine/test/stage-3/task-15/peer-grants.test.ts`、`apps/engine/test/stage-3/task-1c/peer-cancellation.test.ts`、`apps/engine/test/stage-3/task-3f-05/archive.test.ts`、`apps/engine/test/stage-3/task-9/peer-collection.test.ts`、`apps/engine/test/stage-3/task-9/peer-mail.test.ts`、`apps/engine/test/task-18/intervene.test.ts`、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts`、`packages/command-runtime/test/stage-3/task-i13/settings.test.ts`、`packages/contracts/test/stage-3/task-1c/peer-cancellation.test.ts`、`packages/search-views/test/stage-2/task-29/role-activity.test.ts`、`packages/sqlite-store/test/stage-2/task-12/collaboration.test.ts`、`packages/sqlite-store/test/stage-2/task-16/inbox.test.ts`。先真删，再独占适配 scripts/performance/3g 的八个模块。消费位置只涉及上述实际写者和读者，contracts/schema 没有这个字段。其他 outbox 只验不改。 另含第 8 节办结信封及旧消费位置专项，限本单直接导致失败的既有测试。 另含 G14 审查后调度方补入（协调 527）：`packages/sqlite-store/src/{read-worker.ts,delivery-status.ts}`（删干预读口到不了的 `conversation.deliveryStatus`、读线程 `deliveryStatus` 查询和 `closedDeliveryStatus`）、`apps/supervisor/test/slice-3g-14/**`、`apps/supervisor/test/stage-3/task-3g-14/**`（接上真实删除后改用共用夹具删行，删 `budget.posting` 空断言）。 另含首派盘点 BLOCKED 后调度方补入（协调 531）：直接因本单删函数、删查询、改终态显示而失败的 7 个测试 `apps/engine/test/stage-3/task-3g-09/mailbox-selection.test.ts`、`apps/supervisor/test/slice-3g-02/performance-3g.slice.test.ts`、`apps/supervisor/test/stage-3/task-3g-02/performance-3g.test.ts`、`apps/engine/test/stage-3/task-3g-01/read-split.test.ts`、`apps/engine/test/slice-3g-01/read-split.slice.test.ts`、`apps/supervisor/test/slice-ichain/chain.test.ts`、`apps/supervisor/test/slice-i16/stream.ts`（只改回复点名的行）；以及实跑确认因真删直接失败才改的 5 个 `apps/engine/test/slice-3g-08/originals-and-pending.slice.test.ts`、`apps/engine/test/slice-3g-11/chat-pagination-and-reconciliation.slice.test.ts`、`apps/supervisor/test/slice-3g-13/paired-delivery.slice.test.ts`、`packages/system-integrations/test/slice-3g-07/product-paths-and-cleared-mail.slice.test.ts`、`apps/engine/test/stage-3/task-3f-01/mail-recovery.test.ts`（不删用例、不弱化断言、不放宽超时）。
- **动作**　G09/G14 已交付原轮与两端证据，此处只由本地世界单写者裁定本地信的删除。新增或解除依赖时随该世界事实提交按消息号合并待核键；启动/提交后取键，在独立后续世界写事务逐封重核，并可批办。按发送时成员版本逐岗核 consumed、原轮输入证据、跨机收方处理及附件责任交接、原文内容/关系/权限、私答/揭示或更正依赖。缺任一项只消费本次键，下次事实变化再登记。齐全则同笔写无正文完成标记/不可变位置、按键及预期版本真 DELETE 信封、投递、roundDelivery+mailInput、专属索引及已交接载荷。保留原轮共享消费批、设备待回报、原单、事项和其他类型 outbox；同时移除 wake/ingest 的 advanceMailPosition、conversations.consumePosition 及 role-activity-read、search-views/role-activity 的 unreadDeliveries.processedThrough。清点 SQL 触发器、原文键、命令索引与已撤定义。按 G02 采样单封事务。 真实删除事务接通后，由本单在同一独占窗接手 G02 的八个模块。seed-core/seed-dbs 用当前库版本、raw、node、已完成记忆及零传输行造数；bench-worker 从新聊天与活动分页/订阅读到固定 W，采发送到发布、隔离单封删除及写者四时刻；verify-equivalence、explain、diag-scaling、lib、run-bench 随当前事实和查询键更新。50 岗离线格另加 96 封。此后八个脚本直接走新格式。
- **本地证明与完成标志**　用真写者和收集/引擎进程分别走记忆先到、消费先到、部分消费、零收件、跨机未知和独立附件。删除提交前后中断重启，逐表数键/正文/专属行/完成位置，重放只见原结果。按第 9 节覆盖表经正常入口逐项复取，核原文逐字、权限、原轮、账与其他 outbox。独占适配后的脚本用 5 岗 25 封对真实逐轮库逐表对账，隔离一信一收件人，观察实际删行数/事务、计划和写者四时刻。十万档留段末候选。 在同一候选跑本单直接影响的原测试，核对每个用例的原断言、失败条件及 enforced 场景仍执行。
- **依赖**　G02、G06、G08、G09、G10、G11、G12、G14
- **派给谁**　Hydrogen。

### Task-G18 — 摘要交接与远端续会话

- **目标**　在岗换人可选 `carry`（原文）、`summary`（摘要）、`clear`（清空）。选择摘要时，接班 Agent 第一轮拿到交出方写的进度和下一步。远端执行机上的同一岗位连续开普通轮，第二轮能接着第一轮的内容工作。
- **写面**　`packages/contracts/schema/{harness.json,round.json}`、`packages/contracts/generated/**`、`packages/command-runtime/src/{account-commands.ts,occupancy-commands.ts,harness-ports.ts,ports.ts}`、`packages/domains/occupancy/src/{handoff.ts,handoff-input.ts,attempt.ts}`、`apps/engine/src/execution/{placement.ts,handoff-material.ts,handoff-worker.ts,round-preparation.ts,round-admission.ts,wake.ts,dispatch.ts,ingest.ts,schedule.ts,open-round.ts,round-control.ts,reconnect-actions.ts,peer-placement.ts,peer-round-actions.ts}`、`apps/engine/src/runtime/final-reader.ts`、`apps/driver-host/src/sessions.ts`、`apps/supervisor/src/{peer-executor.ts,peer-host.ts,peer-round-route.ts}`、`apps/engine/src/mcp/tool-schema.ts`、`packages/sqlite-store/src/writer.ts`、`apps/cli/src/main.ts`、`apps/engine/test/stage-2/task-25/placement.test.ts`、`apps/engine/test/stage-3/task-3g-18/**`、`apps/engine/test/slice-3g-18/**`。另含第 8 节交接结案旧断言专项，以直接失败和逐文件移交为准。生成物由 schema 同源生成。CLI、MCP 沿现有命令登记与校验器，三个入口直接使用当前枚举。老板原话：「旧的都删别听傻逼 gpt 的防御性建议」。
- **动作**
  1. 在 `harness.json` 的 ReplaceOccupancyParams、BindAccountParams、SelectAgentParams 共用同一组三值；带执行机位置的 replace 沿其引用校验。CLI 命令参数、MCP 工具描述和桌面契约同步。在岗必须显式选方式，首次绑定或选 Agent 可照常省略。远端目标的容量探测覆盖三个入口，取实际目标配置和配置摘要。
  2. 世界写者先登记交接号、原任命代次、原会话和目标配置，立即回受理号。原岗忙时等真实轮终，原轮可继续收回报和接受老板接管；普通下一轮来信留在途。此时不走现有 replace 的撤权、摘除 attempt 和释放树步骤。同岗自己调用 MCP 也能先返回并结束当前轮。空闲后只在原厂商会话开一轮，以交接号标识这次系统输入，复用发生项输入帧的 prompt 字段传写作要求，由交接办理器驱动这一轮，摘要轮的输入只有写作要求，`messageIds` 为空。将交接号和摘要 attempt 的关联冻结在本轮意图；`open-round.ts` 与 `reconnect-actions.ts` 创建或重建控制时均按该意图识别摘要轮。`round-control.ts` 的公共 drive 保留 `driveInterrupt` 和必要的权限处理，跳过 `takeHarnessMail` 和 `takeInterventionMail`，包括无插话能力时标记 nextRound 的分支。轮前积压和写作中新到的来信保持原投递状态。预算按交出时冻结的工作范围（世界或节点）和实际写摘要的原账号，从世界主机取得本轮独立预留，按正常开轮的许可与消费号结算；未报用量沿 G13 标未知或估算。新岗首轮另记。
  3. 取接班配置的 `contextTokens` 减设置、工具描述（含信箱、记忆工具与分隔符）、输出预留和估算余量；有目标编码器就用该版计数且估算余量为零，缺编码器时沿 `utf8-bytes-v1` 加目标配置的估算余量。把可用长度告诉交出方，轮终复量含摘要标题的实际提示词。没有可用容量、无法确定目标容量、正式回复为空或整段超额就报具体原因。完整正式回复照常存原文，即便超额也不截改原话。只有合预算且属于本次原轮的成功终稿才可进入新岗提示词，不取草稿、压缩产物或其他轮回复。
  4. 摘要轮在交出方设备续同一个厂商会话。本机先用身份相符且可用的原活树。无活树时，由 `latestVendorRound` 按岗位、原任命代次和原会话取已验证的 `vendorSessionId` 和该轮的 `sourceTree`，用 `generation = vendorConnectionGeneration + 1` 冷续开。本机和远端的摘要轮在原代次从未建立厂商会话时，直接失败「原会话尚未建立」。
  5. 远端普通新轮与摘要轮共用同一条冷续开路径。
     - **选会话。** 主机按完整岗位地址、岗位会话和任命代次从 `latestVendorRound` 取最近一次已验证的厂商句柄，核原账号、设备和对应的 `sourceTree`。本代首次建立厂商会话的普通轮新开，换 Agent 或清空后的首轮也在新代建立会话。已有原轮但缺少可验证句柄时，先按原尝试查证。只有证实从未建立会话且原输入未发，普通轮才可按首次开轮办理。
     - **交替占用。** 每个普通新轮及摘要轮各分配新的 `tree.launchId`。同一尝试的重放使用已登记的 launchId、句柄及许可。主机在 `round-admission.ts` 将 `resume{vendorSessionId,generation,sourceTree}` 随 `PeerOpenContext` 固定并传到执行机，连接代次取原值加一。执行机核原岗位、账号、代次、设备和树身份。旧树仍在时先证实原轮结束。退休 `sourceTree` 前，`peer-host.ts` 按旧 launchId 调用归档流的 `finish()`，排空原始输出与 MCP 归档，再让空闲旧树安全退出。旧树已经退出时也要核实该树的归档与退出证据。退休完成后，`peer-round-route.ts` 中止并移除 `started` 中该 launchId 的读流，收掉文件监听、套接字与重试计时器。执行机保留原号证据，`originals()` 排除已归档并退休的树，重连只恢复仍待处理的树。归档或退休中断时按原号核实进度，旧树退出有据且新树尚未启动才放行。新树若已启动，核实身份后接回。Codex 从执行机本地 `sourceTree` 的检查点取得 `meterSource`，随 resume 交驱动宿主。
     - **三家能取得的会话证据。** Codex 在消费许可前核对返回的 threadId。agy 在同一阶段核对 ACP 续开请求关联的原会话、响应中给出的会话号及恢复输出边界。Claude Code 在 `prepareOpen` 中用 `--resume` 传入原句柄，消费许可前能查启动、`initialize` 和 `setMcpServers` 的结果。初始化没有会话号，首条业务输入发出后，沿现有输出过滤只认原 `vendorSessionId` 的事件。三家继续使用现有驱动，在 `sessions.ts` 的开轮边界保留可取得的失败证据。[Codex](../../../packages/driver-codex/src/app-server.ts#L44) · [agy 回执](../../../packages/driver-agy/src/acp.ts#L247) · [agy 恢复边界](../../../apps/driver-host/src/vendor-adapter.ts#L209) · [Claude 启动](../../../packages/driver-claude/src/sdk.ts#L175) · [Claude 输出](../../../packages/driver-claude/src/events.ts#L171)
     - **普通轮续开被拒。** 执行机将会话不存在、协议不支持、句柄不符或旧树退出未证实的实际原因，连同原尝试及对应证据，写入可按原号查询的认证拒绝回执。用现有错误字段区分原因，实时 `failed` 回调传同一份结构化结果。`peer-round-actions.ts` 的回调与 `round-admission.ts` 的 lookup 按同一原号幂等结案。主机核实原许可未消费且有执行机认证的 `notSent` 回执，才释放原尝试和预留、归还来信，同笔写入老板可见的失败事项，列明尝试号、中文原因和来信已回队。凭据撤权等普通拒绝沿用 `invalidReportItemId` 的 resolved 行为。仅凭断线、退出不明或句柄校验失败不足以认定未发。上述仅指远端轮：凡远端轮许可已消费或发送结果未知，原尝试留在 `needsReconciliation`，保留原输入和消费号，按原账核对。[本机续开拒绝](../../../apps/driver-host/src/vendor-adapter.ts#L53) · [本机未发与待核对分支](../../../apps/engine/src/execution/dispatch.ts#L220) · [本机预留处置](../../../packages/domains/budget/src/settle.ts#L286) · [远端回执核验](../../../apps/engine/src/execution/round-admission.ts#L297)
     - **回队后的调度。** 确证未发并有厂商证据表明该句柄不可续时，主机在释放原轮的事务中按 `(role, sessionId, occupancyGeneration, vendorSessionId)` 持久登记不可续事实。`setImmediate(deps.schedule)`、已有的五秒重试和重启后的唤醒均在分配 attempt、launchId 与预留前查同一事实。来信保持待办，同一失效句柄不再自动开轮，也不另开空白会话。老板显式换 Agent 或清空可转入新代首轮，修复后按原号核实可续才解除同代记录。只有退出证据欠缺时，继续核原树归档与占用，取得证据后再办，不能把它记作厂商句柄失效。
     - **摘要交接结案。** 无法证实旧树退出、冷续开失败或回报会话不符，均报告「原会话不可续」，保留原岗位任命，按退出证据显示旧树状态。重连或重放查同一摘要尝试。世界主机从配对通道按交接号、设备、会话、代次及 attempt 收终稿，只落一次原文。写好后复核目标配置及原任命，旧方资源释放有据才发布新代次。新 Agent 首轮由现有领取通道取得基础提示词和摘要。三种方式都由 Agent 自行查记忆。
  6. 在 `round.json` 定义 `OccupancyStatus.summaryHandoff`。缺省参数读岗位现况，有在办摘要交接才附交接号和阶段。等原轮结束报 `waiting`，开始准备摘要轮报 `opening`。`ingest.ts` 收到匹配摘要 attempt 的 `driver.cancelReady` 或先到的模型活动、工具回报即报 `writing`；发送前的 `driver.roundOpenedV2` 不推进阶段。零来信摘要轮无需 `driver.accepted`。首个有效回报若就是 `driver.terminal`，直接按终稿、取消或错误证据进入 `ready` 或失败，不补造中间状态。只有成功终稿已存原文且整段通过目标容量校验才报 `ready`。后到证据不能回退已发布阶段。
  7. `carry / summary / clear`（含 reset 的清空交接）结案同笔删除在办步骤，按原命令六元键及请求摘要原地更新 `command_receipts` 的受理回执，终态回执保留 `actionId = handoffId`；首轮待领输入在确认交付后清理。按原命令重放及重复办理均取同一终态。传 `params.handoffId` 时，`final-reader.ts` 先核调用者对目标岗位的读取权限，按完整岗位地址与交接号读在办步骤；已删则在 `command_receipts` 按 `world_id`、`request_json.target` 的完整岗位地址、换人操作及 `receipt_json.actionId = handoffId` 查终态。按号查摘要时，`summaryHandoff` 返回 `applied` 加 `occupancyGeneration`，或 `failed` 加 `reason`。查不到与拿其他岗位的号查本岗给同一未命中结果。原 `handoff` 字段仍表达驱动会话资源。
  8. 摘要失败原因使用固定枚举：`sessionNotEstablished` 原会话尚未建立、`sessionUnavailable` 原会话不可续、`accountOffline` 账号掉线、`waitTimeout` 等原轮超时、`writingTimeout` 写作超时、`interrupted` 被打断、`emptyReply` 回复为空、`capacityUnknown` 无目标容量证据、`inputTooLarge` 超出接班容量。其余开轮或厂商执行失败报 `roundFailed` 并沿原轮查具体故障。失败回执沿用 `FailedReceipt`，只用既有 `error.code` 与规范化的 `error.location`（`handoff.summary.<原因枚举>`）表达原因，保留必填的关联与重试字段。`CommandError` 无需扩展。状态读口从终态回执还原同一 reason，桌面与 CLI 用同一原因表显示。失败解除本次交接占用，保留原代次和原暂停设置，由发起方另选原文或清空。等待和写作各有截止时刻，重启沿原期限。迟报按原轮记原文和费用，不能发布新任命。
- **本地证明与完成标志**　A 层验三入口三值、缺省参数、目标编码器与字节估算刚好装下及超一单位。D 层用三家现有假驱动和公开 CLI/MCP，在原会话埋一个细节，核新 Agent 实际首轮只带设置、工具和逐字摘要。另验原文与清空。分例核下列交界：
  - 本机及回环配对的远端各在摘要轮放一封待处理来信，经首次登记及重连控制触发 drive，核写作输入零来信、工具未插话、投递行未动，接班后才领取。原工作轮忙时可自然结束。老板打断摘要轮后查 `interrupted` 及原任命，仍可手动改选。
  - 零来信的假驱动只按真实回报推进：发 roundOpenedV2 仍为 opening，cancelReady 或先到的模型活动/工具回报才为 writing；一包直接终态可到 ready 或 failed。超容量终稿逐字留原文，交接报 inputTooLarge。原岗从未开轮时查 sessionNotEstablished，摘要轮的外发和费用均为零。另分例验断线、会话已关、空稿及两种超时，使用可控时钟。
  - 两个独立根交换交出方与接班方的位置。本机丢失活树后用原句柄续开。交出方在远端时核旧树退出先于新树占用、launchId 已换、厂商会话号相同、连接代次递增；Codex 计量从原检查点接续。续开被拒仍保留原任命。核原账一次、接班首轮另账，同号重放、迟报均不重开。
  - 远端普通轮用两个独立实例根、回环配对和假驱动走正式开轮入口。假驱动仅按厂商会话号保存第一轮收到的识别词，新会话读不到该词。第二轮只问上一轮的词。复用同一用例分别从旧树已退、原轮结束但旧树仍驻留两个起点运行。核第二轮实际收到第一轮的 vendorSessionId、新 launchId、递增的连接代次，正确答出识别词。按进程启退事件验同一会话最多一个持有者。单独在退旧树后重启再办原尝试，核只开一次、只消费一次。核归档末段已确认、退休旧树的监听已清，执行机重连后不再对该树启动读流或回放检查点。换 Agent 和清空后各核新代首轮取得新句柄。实现前先在原基线记录第二轮没有 resume 的失败，修后用同一入口复跑。
  - 远端厂商拒绝丢失句柄时，分别让实时 failed 和重连 lookup 先到，再重放同一证据。核认证未发且许可未消费，原尝试与预留已释放，来信回队，老板按尝试号只查到一条含真实中文原因和输入去向的失败事项。触发立即调度并推进可控的五秒重试，再重启主机调度。核该句柄新增 attempt、launchId、预留和空白会话均为零，换代或修复后可继续。另验 Codex/agy 消费前错句柄有认证未发回执时未发回队，Claude 消费后收到他会话输出时不采信，发送结果未知按原号待核。凭据撤权仍跑既有 remote-open.slice.test.ts 的 resolved 断言。
  - 三种交接都验结案步骤消失、按原命令重放得终态、重复办理只任命一次。按交接号查本岗摘要成功代次及各失败原因；用别岗交接号与不存在的号得到同一未命中结果。等首轮领取后核临时输入已清、摘要原文可读。本地证明用假驱动，真实账号交第 10 节 F。
- **依赖**　G12、G13、G14、G15
- **派给谁**　GPT（Astra max）。原摘要任务按老板「方案还是 gpt 写吧，实现让 hy」排工。本次并入远端普通轮后，主机与执行机要在退旧树、开新树之间处理并发回报和崩溃恢复。错接空白会话仍会正常回话，却静默丢失上轮上下文，重复开轮还可能重复消费，常规单机和单轮测试看不出。

### Task-G16 — 交割接表、测速证据和逐项现场结果

- **目标**　调度拿同一候选核销十三项退出，产品仓据实际机器字段锁版联验。
- **写面**　`apps/driver-host/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/stage-2/task-2/organization.test.ts`、`apps/engine/test/stage-3/task-3f-04/appointments.test.ts`、`apps/engine/test/stage-3/task-3f-07/field.test.ts`、`apps/engine/test/stage-3/task-3f-08/field.test.ts`、`apps/engine/test/stage-3/task-i10/system-messages.test.ts`、`apps/engine/test/stage-3/task-i16/{round-updates.test.ts,subscription.test.ts}`、`apps/engine/test/stage-3/task-i17/agents.test.ts`、`apps/engine/test/stage-3/task-i18/relay.test.ts`、`apps/engine/test/stage-3/task-i19/organization-notice.test.ts`、`apps/engine/test/stage-3/task-i7/agents.test.ts`、`apps/engine/test/stage-3/task-i9/{avatars.test.ts,groups.test.ts}`、`apps/engine/test/stage-3/task-ichain/appointments.test.ts`、`apps/engine/test/stage-3/task-iorg/organization.test.ts`、`apps/supervisor/test/slice-3g-16/**`、`apps/supervisor/test/stage-3/task-3f-08/field.test.ts`、`apps/supervisor/test/stage-3/task-3f-10/field.test.ts`、`apps/supervisor/test/stage-3/task-3g-16/**`、`docs/blueprint/stages/Stage-3G.md`、`fixtures/field-regressions/{U01.json,U02.json,U03.json,U04a.json,U04b.json,U05.json,U06a.json,U06b.json,U06c.json,U07a.json,U07b.json,U07c.json,U07d.json,U07f.json,U07g.json,U08.json,U09.json,U10.json,U11.json,U12.json,U13.json,U14.json,U15.json,U16.json,U17.json,U18.json,U19a.json,U19b.json,U20.json,U21.json,U22.json}`、`packages/command-runtime/test/stage-3/task-i13/settings.test.ts`、`packages/sqlite-store/test/stage-2/task-i45/inbox-time.test.ts`、`packages/system-integrations/test/stage-3/task-3f-09/field.test.ts`、`scripts/test-3f-performance.mjs`。按 F12 最终条目逐项复核；只改实际受影响的既有断言及条目。在蓝图第 5、10、12 节登记实际联验结果。
- **动作**　接 F12 最终账本逐条登记原动作与原失效条件，交第 5 节实际接口、构建摘要和产品应锁版本。本片先交本地小规模跨片复核和可重放样例，含 G18 两个普通轮复用远端厂商会话的双实例记录。调度在含 G15、G18 的最终候选单独调用第 10 节段末矩阵、核 F11 同候选证据、实跑批准/双机/产品端现场；产品锁版联调后才安排重装。
- **本地证明与完成标志**　本地用独立实例重放第 5 节样例、公开 CLI/MCP 和场景短断言；本地核 F12 全部 enforced 和外仓条目；阶段退出时调度另核完整七格和现场回证。以最终真删分支重跑两端原号、聊天断点和隐私读权。F 中登记真实账号、本人、原生平台与桌面版本/用例/结果；某项待验就明列缺项，交付蓝图与阶段通过分别记。
- **当前实现进度（Task-G16 第 5 轮，基于 `8a4d202` 合入最新 `build/int2` `1a570ac` / G18、#26、#30 已合入）**
  - **已完成**：(1) 协调 500：更新 `performance-health.json` 为 `s3g-s3`（`cdd3b983`），改造 `scripts/test-3f-performance.mjs` 由对照树自驱采样汇总并校验对照根目录与 `mock` 隔离（`task-3g-16/performance-reference.test.ts`）；(2) 协调 505：将 `wire.test.ts`、`credits.test.ts` 内联编译移入 `build:test-fixtures` 并登记历史 C 层性能排查；(3) 契约第 236 行与第 5 节：共享跨平台 `slice-harness.ts` 与 `paired-proof.ts`，移除 darwin 跳过与旧结构副本，经 Owner CLI / Role CLI / MCP HTTP / 配对双机（含双端 `letterCompletion`、过期 `inFlight` 不回退、撤信任重启查终态）与真实抓取报文实证（`task-3g-16/contract-236-and-mcp.test.ts`、`slice-3g-16/four-surfaces-delivery-status.slice.test.ts`）；(4) 零节点世界全退出：覆盖退出 1–4、8（`slice-3g-16/zero-node-work-and-deletion.slice.test.ts`）、退出 6 与 U11 真恢复加 `hostReconnect` 后验（`slice-3g-16/zero-node-recovery.slice.test.ts`）及退出 5 三入口三模式（`slice-3g-16/g18-zero-node-exit5-surfaces.slice.test.ts`）加全读端×全身份真删重开矩阵（`task-3g-16/per-reader-post-deletion.test.ts`）；(5) 原 G18 延后三项（已于本轮补齐）：`slice-3g-16/g18-remote-rounds-and-handoff.slice.test.ts`、`g18-remote-exit5-modes.slice.test.ts`、`g18-remote-summary-and-failure.slice.test.ts`、`g18-remote-summary-fallback.slice.test.ts` 与 `g18-zero-node-exit5-surfaces.slice.test.ts`（共用 `g18-ledger-check.ts` 核对 `budget.reservation`/`budget.permitUse`/全量 `budget.posting`×`budget.ledger` 零差额）；(6) 完成 F12 31 份 `fixtures/field-regressions/U01..U22.json` 对账（含 `U01/U02/U06a/U06c/U07b/U07g/U12` 二次复核与 `U10` 双清零 `delivery`/`roundDelivery` 对齐）。
  - **第 4 轮改正**：(a) 切片夹具把 `vendorEnv` 写进生成的 vendor 脚本（win32、POSIX 两支），持停门控 `RAWDESK_FINISH_GATE` 真正到达模拟厂商；夹具另在 vendor 侧记每个 `turn/completed`（`vendor-completions`），用例按厂商侧在开轮数确认轮被悬停。(b) 零节点退出 2 改为：门控悬停 analyst 一轮期间发 `g-msg-reply` 到 `group/team`；岗位往 `owner/analyst` 发信被拒 `INVALID_ARGUMENT`（#26）；放开后本轮终稿 `roundReply` 只进 `owner/analyst`、`g-msg-reply` 只进群且记在该轮终态之前、无回环轮。(c) 零节点退出 6 边界 B 按 `execution.mailIntent.intentId` 沿原号核对：重启后 attempt 为 `needsReconciliation`、`recoveryStatus.state` 为 `rechecking`、`check` 回 `unknown`、`abandon` 回 `abandoned`、同号重放同一回执；放弃后原信、投递和输入记录保留，不随下一轮重发；边界 A 核两笔预留 `released`/`settled` 与 1 笔 `permitUse`。两处门控与原号各做反证：去掉门控注入两份切片均红，原号改回 `attemptId` 边界 B 报 `INVALID_ARGUMENT params.originalRequestId` 变红。
  - **第 5 轮改正**：(a) 零节点退出 1–4、8 切片删掉岗位级 `businessRules`，只留 `settings.prompt`（ORG1 #20/#22：业务规则只放在业务上）。(b) 跟随 `f8fce65` 把 `g18-zero-node-exit5-surfaces` 的模型窗口 `contextTokens` 调到 1000000；`g18-remote-summary-fallback` 的超长词改为 300,000 个「长」（900,000 字节），实测接班预留 200,645（工具描述 199,040）加摘要 900,085 共 1,100,730 > 1,000,000，仍报 `inputTooLarge`；词再长会让测试 CLI 的 `--params` 超过 macOS 参数上限（1 MiB，`spawn E2BIG`）。断言与时限都没改；把超长词改回 70,000 个字时该切片变红（交接 `applied`、第 2 代）。
  - **阶段待验项（交 F 阶段）**：第 10 节三家真实账号、macOS/Windows/Linux 原生本人端到端实跑、段末三格+96 封离线积压格及 `U07f`/`U07g` 闭源桌面锁版联验。
- **依赖**　G02、G07、G12、G13、G15、G17、G18
- **派给谁**　Hydrogen。

### 删信涉及的生产入口与责任单

下表是上述 Task 写面与验收的组成部分。位置已核到本蓝图的基线，开工后按同一符号重定位。标 del3 的入口由前置任务交接；“其他 outbox 命中”由 G15 读取并回归其既有派发，均不因该行取得业务写权。其余每一行都在责任单的写面内。

| 生产场景 | 责任单 | 基线入口和行 | 清除相应传输行后所验的结果 |
|---|---|---|---|
| 记忆主事务及重试 | G06 | [packages/sqlite-store/src/writer.ts 行 37, 70, 93, 114](../../../packages/sqlite-store/src/writer.ts#L37)；[apps/engine/src/runtime/final-collection.ts 行 22, 72, 88, 95, 127, 145](../../../apps/engine/src/runtime/final-collection.ts#L22)；[apps/engine/src/memory/consume-final.ts 行 48, 109, 160, 207, 226, 255](../../../apps/engine/src/memory/consume-final.ts#L48)；[packages/domains/memory/src/originals.ts 行 27, 36, 57](../../../packages/domains/memory/src/originals.ts#L27)；[packages/contracts/schema/original.json 行 238](../../../packages/contracts/schema/original.json#L238)；[packages/command-runtime/src/collaboration-ports.ts 行 53](../../../packages/command-runtime/src/collaboration-ports.ts#L53)；[packages/command-runtime/src/group-commands.ts 行 98](../../../packages/command-runtime/src/group-commands.ts#L98)；[packages/command-runtime/src/inbox-commands.ts 行 153](../../../packages/command-runtime/src/inbox-commands.ts#L153)；[apps/engine/src/runtime/final-reader.ts 行 278](../../../apps/engine/src/runtime/final-reader.ts#L278) | 提交返回即见原文；失败来源独占原号，补记后只发布一次。 |
| 盲评落库、揭示和受限引用 | G06 | [packages/sqlite-store/migrations/world.sql 行 139, 536, 547, 612](../../../packages/sqlite-store/migrations/world.sql#L139)；[packages/command-runtime/src/collaboration-ports.ts 行 69, 92, 95, 119](../../../packages/command-runtime/src/collaboration-ports.ts#L69)；[packages/command-runtime/src/group-commands.ts 行 119](../../../packages/command-runtime/src/group-commands.ts#L119)；[packages/sqlite-store/src/group-read.ts 行 35, 61, 80, 153](../../../packages/sqlite-store/src/group-read.ts#L35)；[apps/engine/src/execution/handoff-material.ts 行 295](../../../apps/engine/src/execution/handoff-material.ts#L295)；[apps/engine/src/runtime/round-updates.ts 行 204](../../../apps/engine/src/runtime/round-updates.ts#L204)；[packages/contracts/schema/collaboration.json 行 438](../../../packages/contracts/schema/collaboration.json#L438)；[packages/sqlite-store/src/read-worker.ts 行 174](../../../packages/sqlite-store/src/read-worker.ts#L174) | 待补记的载荷与引用均不泄露；有权汇总人补记后可揭示。 |
| 会话、群聊与公开读口 | G11 | [packages/search-views/src/conversation-groups.ts 行 23](../../../packages/search-views/src/conversation-groups.ts#L23)；[packages/sqlite-store/src/group-read.ts 行 174, 208](../../../packages/sqlite-store/src/group-read.ts#L174)；[packages/sqlite-store/src/read-worker.ts 行 50, 72](../../../packages/sqlite-store/src/read-worker.ts#L50)；[apps/engine/src/runtime/mail-routes.ts 行 98, 108](../../../apps/engine/src/runtime/mail-routes.ts#L98)；[apps/engine/src/runtime/readers.ts 行 224](../../../apps/engine/src/runtime/readers.ts#L224)；[apps/engine/src/runtime/world-views.ts 行 82, 103, 107](../../../apps/engine/src/runtime/world-views.ts#L82)；[apps/engine/src/execution/world-commands.ts 行 24, 36](../../../apps/engine/src/execution/world-commands.ts#L24) | 两套读口都能从记忆翻页；会话最近时间只计该读者可见的发言。 |
| 活动、审批可见性与待办 | G08 | [packages/command-runtime/src/managed-action.ts 行 181](../../../packages/command-runtime/src/managed-action.ts#L181)；[apps/engine/src/runtime/final-reader.ts 行 181](../../../apps/engine/src/runtime/final-reader.ts#L181) | 零收件审批通知已删，审批、阻塞、原请求、待办及历史仍可见。 |
| 活动、审批可见性与待办 | G10 | [packages/sqlite-store/src/role-activity-read.ts 行 125, 145, 192, 282, 353, 411, 446, 456](../../../packages/sqlite-store/src/role-activity-read.ts#L125)；[packages/search-views/src/role-activity.ts 行 74, 203](../../../packages/search-views/src/role-activity.ts#L74) | 零收件审批通知已删，审批、阻塞、原请求、待办及历史仍可见。 |
| 活动、审批可见性与待办 | G06 | [packages/sqlite-store/src/role-activity-read.ts 行 95, 100, 116](../../../packages/sqlite-store/src/role-activity-read.ts#L95)；[apps/engine/src/runtime/world-views.ts 行 44](../../../apps/engine/src/runtime/world-views.ts#L44) | G06 的统一鉴权已接入活动与群列表，清信和待补记两种状态均能按真实权限取原件。 |
| 审批来源、原文图与回复链 | G08 | [apps/engine/src/runtime/final-reader.ts 行 134, 137, 213, 318, 324](../../../apps/engine/src/runtime/final-reader.ts#L134)；[packages/search-views/src/original-links.ts 行 38, 59](../../../packages/search-views/src/original-links.ts#L38) | 原审批及被更正/回复的原文可按原消息号和显式关系查回。 |
| 审批来源、原文图与回复链 | G06 | [apps/engine/src/execution/message-source.ts 行 8](../../../apps/engine/src/execution/message-source.ts#L8)；[apps/engine/src/memory/mail-evidence.ts 行 24, 32](../../../apps/engine/src/memory/mail-evidence.ts#L24)；[packages/command-runtime/src/group-commands.ts 行 85](../../../packages/command-runtime/src/group-commands.ts#L85)；[apps/engine/src/execution/ingest.ts 行 302](../../../apps/engine/src/execution/ingest.ts#L302) | 原审批及被更正/回复的原文可按原消息号和显式关系查回。 |
| 轮内活动、临时岗与换岗材料 | G09 | [apps/engine/src/execution/round-activity.ts 行 379, 391, 444](../../../apps/engine/src/execution/round-activity.ts#L379)；[apps/engine/src/execution/wake.ts 行 244](../../../apps/engine/src/execution/wake.ts#L244) | 更正、作者/会话和交接资料从引用取回，临时岗续轮用原目录。 |
| 轮内活动、临时岗与换岗材料 | G08 | [apps/engine/src/execution/handoff-material.ts 行 108, 120, 214, 266, 322](../../../apps/engine/src/execution/handoff-material.ts#L108) | 更正、作者/会话和交接资料从引用取回，临时岗续轮用原目录。 |
| 轮内活动、临时岗与换岗材料 | G06 | [apps/engine/src/execution/round-activity.ts 行 20](../../../apps/engine/src/execution/round-activity.ts#L20)；[apps/engine/src/runtime/final-collection.ts 行 55, 130](../../../apps/engine/src/runtime/final-collection.ts#L55) | 更正、作者/会话和交接资料从引用取回，临时岗续轮用原目录。 |
| 轮内活动、临时岗与换岗材料 | del3 | [apps/engine/src/execution/round-activity.ts 行 58](../../../apps/engine/src/execution/round-activity.ts#L58)；[apps/engine/src/runtime/final-collection.ts 行 15, 129](../../../apps/engine/src/runtime/final-collection.ts#L15) | 前置交接，仅核对 A9 定义、导入与启动调用均已删除。 |
| 原轮部分消费及 F05 核对 | G09 | [apps/engine/src/execution/provider-requests.ts 行 557](../../../apps/engine/src/execution/provider-requests.ts#L557)；[apps/engine/src/execution/ingest.ts 行 108, 124](../../../apps/engine/src/execution/ingest.ts#L108)；[apps/engine/src/execution/intervene.ts 行 129, 166, 177, 208, 258, 323, 452](../../../apps/engine/src/execution/intervene.ts#L129)；[packages/domains/conversations/src/delivery.ts 行 45, 54](../../../packages/domains/conversations/src/delivery.ts#L45)；[packages/domains/conversations/src/mailbox.ts 行 80](../../../packages/domains/conversations/src/mailbox.ts#L80) | 同批两信先删一封，另一封与首封的迟报均按原轮只消费一次。 |
| 现场换岗、重开及原请求释放 | G09 | [apps/engine/src/execution/handoff-worker.ts 行 157, 168, 178](../../../apps/engine/src/execution/handoff-worker.ts#L157)；[apps/engine/src/execution/round-boundary.ts 行 67](../../../apps/engine/src/execution/round-boundary.ts#L67)；[apps/engine/src/execution/round-admission.ts 行 296](../../../apps/engine/src/execution/round-admission.ts#L296)；[apps/engine/src/execution/peer-round-actions.ts 行 113](../../../apps/engine/src/execution/peer-round-actions.ts#L113)；[apps/engine/src/execution/dispatch.ts 行 68](../../../apps/engine/src/execution/dispatch.ts#L68) | 同版本重启、换岗、远端放弃只归还确证未发项，未决留原轮。 |
| 待醒工作、待办与交货查询 | G09 | [apps/engine/src/execution/wake.ts 行 141, 165, 228, 237](../../../apps/engine/src/execution/wake.ts#L141)；[apps/engine/src/execution/account-recovery.ts 行 507](../../../apps/engine/src/execution/account-recovery.ts#L507) | 唤醒只取可用在途；等待、原单、实际交货按各自事实找到。 |
| 待醒工作、待办与交货查询 | G08 | [packages/command-runtime/src/wait-commands.ts 行 33, 83](../../../packages/command-runtime/src/wait-commands.ts#L33)；[packages/command-runtime/src/collaboration-ports.ts 行 75](../../../packages/command-runtime/src/collaboration-ports.ts#L75)；[packages/command-runtime/src/assignment-commands.ts 行 510, 560](../../../packages/command-runtime/src/assignment-commands.ts#L510)；[apps/engine/src/runtime/final-reader.ts 行 385](../../../apps/engine/src/runtime/final-reader.ts#L385)；[apps/engine/src/execution/peer-mail-read.ts 行 125](../../../apps/engine/src/execution/peer-mail-read.ts#L125) | 唤醒只取可用在途；等待、原单、实际交货按各自事实找到。 |
| 老板卡、权限与分流 | G08 | [packages/domains/owner-inbox/src/item.ts 行 55, 63, 68](../../../packages/domains/owner-inbox/src/item.ts#L55)；[packages/command-runtime/src/inbox-commands.ts 行 83, 93, 125, 202, 260, 337, 364](../../../packages/command-runtime/src/inbox-commands.ts#L83) | 同源授权卡去重，回复/撤回带原作者、目录和成员版本，系统与岗位卡分别归位。 |
| 资产、附件与远端交货 | G08 | [packages/sqlite-store/src/read-worker.ts 行 158](../../../packages/sqlite-store/src/read-worker.ts#L158)；[apps/engine/src/execution/peer-artifacts.ts 行 84, 104, 121, 137, 173, 187, 417, 535](../../../apps/engine/src/execution/peer-artifacts.ts#L84)；[apps/engine/src/execution/peer-delivery.ts 行 73](../../../apps/engine/src/execution/peer-delivery.ts#L73)；[apps/engine/src/execution/peer-mail-read.ts 行 125](../../../apps/engine/src/execution/peer-mail-read.ts#L125) | 原信/载荷清空后列附件、取合法资产、按原单交货；无权岗仍被拒。 |
| 跨机事件、判重及凭据 | G14 | [apps/engine/src/execution/remote-evidence.ts 行 59, 80, 130, 159, 180](../../../apps/engine/src/execution/remote-evidence.ts#L59)；[packages/command-runtime/src/peer-inbox.ts 行 132, 158](../../../packages/command-runtime/src/peer-inbox.ts#L132)；[apps/engine/src/execution/peer-mail.ts 行 104, 108](../../../apps/engine/src/execution/peer-mail.ts#L104)；[apps/engine/src/execution/peer-receive.ts 行 23, 54](../../../apps/engine/src/execution/peer-receive.ts#L23) | 删后重放按原号，异命令占同源号冲突，异来源同号可消歧。 |
| 投递查询与设备确认 | G14 | [packages/contracts/schema/intervention.json 行 99](../../../packages/contracts/schema/intervention.json#L99)；[packages/contracts/schema/devices.json 行 422](../../../packages/contracts/schema/devices.json#L422)；[packages/sqlite-store/src/group-read.ts 行 223](../../../packages/sqlite-store/src/group-read.ts#L223)；[packages/sqlite-store/src/read-worker.ts 行 104](../../../packages/sqlite-store/src/read-worker.ts#L104)；[apps/engine/src/execution/intervene.ts 行 492](../../../apps/engine/src/execution/intervene.ts#L492)；[apps/engine/src/runtime/world-views.ts 行 90, 93](../../../apps/engine/src/runtime/world-views.ts#L90)；[apps/engine/src/execution/peer-mail-read.ts 行 43, 70](../../../apps/engine/src/execution/peer-mail-read.ts#L43)；[packages/command-runtime/src/peer-outbox.ts 行 211, 246, 259](../../../packages/command-runtime/src/peer-outbox.ts#L211)；[packages/command-runtime/src/peer-inbox.ts 行 170, 205](../../../packages/command-runtime/src/peer-inbox.ts#L170)；[apps/engine/src/execution/peer-mail.ts 行 264, 273](../../../apps/engine/src/execution/peer-mail.ts#L264) | 本地已处理、更正、双端终态及附件可查；迟回执不能复活逐岗明细。 |
| 世界级原文、备份与图读取 | G06 | [packages/contracts/schema/original.json 行 111](../../../packages/contracts/schema/original.json#L111)；[packages/domains/memory/src/originals.ts 行 36](../../../packages/domains/memory/src/originals.ts#L36)；[packages/search-views/src/original-links.ts 行 21, 75](../../../packages/search-views/src/original-links.ts#L21)；[packages/sqlite-store/src/group-read.ts 行 150](../../../packages/sqlite-store/src/group-read.ts#L150)；[packages/sqlite-store/src/backup/verify.ts 行 85](../../../packages/sqlite-store/src/backup/verify.ts#L85)；[packages/sqlite-store/src/world-db.ts 行 85](../../../packages/sqlite-store/src/world-db.ts#L85) | 世界/岗位原文直读、图与备份核验各按其身份；有缺口只影响可见范围水位。 |
| 世界级原文、备份与图读取 | G08 | [packages/command-runtime/src/inbox-commands.ts 行 83](../../../packages/command-runtime/src/inbox-commands.ts#L83) | 世界/岗位原文直读、图与备份核验各按其身份；有缺口只影响可见范围水位。 |
| 世界级原文、备份与图读取 | G10 | [packages/sqlite-store/src/role-activity-read.ts 行 456](../../../packages/sqlite-store/src/role-activity-read.ts#L456) | 世界/岗位原文直读、图与备份核验各按其身份；有缺口只影响可见范围水位。 |
| SQL 投递与来源约束 | G15 | [packages/sqlite-store/migrations/world.sql 行 78, 277, 482, 646](../../../packages/sqlite-store/migrations/world.sql#L78) | 校验真实在途和当次投递，迟报命中原轮；专属行归零后仍可查规范原件。 |
| SQL 投递与来源约束 | G06 | [packages/sqlite-store/migrations/world.sql 行 238, 263, 366, 612](../../../packages/sqlite-store/migrations/world.sql#L238) | 校验真实在途和当次投递，迟报命中原轮；专属行归零后仍可查规范原件。 |
| F08 草稿及采样 | G11 | [apps/engine/src/runtime/round-updates.ts 行 35, 64, 204, 239](../../../apps/engine/src/runtime/round-updates.ts#L35)；[apps/engine/src/runtime/readers.ts 行 224](../../../apps/engine/src/runtime/readers.ts#L224) | 正常终稿替换草稿，补记前保留，明确无回复清除；单封删除同口径取样。 |
| F08 草稿及采样 | G06 | [apps/engine/src/runtime/final-collection.ts 行 35, 113](../../../apps/engine/src/runtime/final-collection.ts#L35) | 正常终稿替换草稿，补记前保留，明确无回复清除；单封删除同口径取样。 |
| 其他 outbox 命中 | G15 | [apps/engine/src/execution/wait-boundary.ts 行 24](../../../apps/engine/src/execution/wait-boundary.ts#L24)；[apps/engine/src/execution/triggers.ts 行 246](../../../apps/engine/src/execution/triggers.ts#L246)；[packages/command-runtime/src/wait-commands.ts 行 149](../../../packages/command-runtime/src/wait-commands.ts#L149)；[packages/domains/wakeups/src/sources.ts 行 18](../../../packages/domains/wakeups/src/sources.ts#L18)；[packages/domains/wakeups/src/occurrences.ts 行 18](../../../packages/domains/wakeups/src/occurrences.ts#L18)；[packages/command-runtime/src/occupancy-commands.ts 行 61](../../../packages/command-runtime/src/occupancy-commands.ts#L61)；[packages/command-runtime/src/owner-settings.ts 行 88](../../../packages/command-runtime/src/owner-settings.ts#L88)；[packages/command-runtime/src/update-ports.ts 行 132](../../../packages/command-runtime/src/update-ports.ts#L132)；[packages/command-runtime/src/ports.ts 行 44](../../../packages/command-runtime/src/ports.ts#L44)；[packages/command-runtime/src/work-ports.ts 行 67](../../../packages/command-runtime/src/work-ports.ts#L67)；[packages/domains/devices/src/ports.ts 行 40](../../../packages/domains/devices/src/ports.ts#L40)；[apps/supervisor/src/peer-streams.ts 行 231](../../../apps/supervisor/src/peer-streams.ts#L231)；[apps/driver-host/src/sessions.ts 行 90](../../../apps/driver-host/src/sessions.ts#L90) | 只移除已交接的传信载荷；原等待、唤醒、配置审批和其他 outbox 按既有入口执行。 |

## 10. Verification

**第一项先核基本事实。** 同一世界只有一个 RAW、每岗一个有效任命代次。挑一封真实交办，从原命令核到持有者、工作范围、收件、实际消费、原单与逐字原文。办完后信封及专属行数为零，重复命令只返回原结果，账按原消费号核平。随后按用例核私答/私料和本人批准。

| 层级 | 谁、何时运行 | 证明与预算 |
|---|---|---|
| A | 作者在独立工作树用 Node 24、离线依赖，先 `pnpm build`，再 `pnpm exec vitest run <本单具体文件>` | 局部用例放所属包 test/stage-3/task-3g-<号>/*.test.ts，单文件 ≤5 秒，总 ≤3 分钟。时间/顺序用可控时钟、提交或进度事件。 |
| B、E | 调度每次交付/返工跑 `pnpm test --built --changed <基线>`；Neon 按本单写面定向查 | B ≤120 秒，包括原常跑、现场短断言和独占 ≤15 秒 quick。E 每单 ≤1 分钟。守着既有行为的测试报错先查实际调用方。确实须改变旧断言且超出定稿变更的报第 11 节。 |
| C、D | 每片冷构建后跑 `pnpm test --built`，再 `pnpm exec vitest run <所属包/test/slice-3g-编号/场景.slice.test.ts>` | C ≤5 分钟，D 实进程文件 ≤30 秒、场景 ≤60 秒、合计 ≤8 分钟；每片预算 ≤25 分钟，构建另计。在当片候选核本片结果；第 4 片复核实际删信的跨片效果。用两独立根、回环真配对、模拟厂商与已编译树代理；finally 收 PID 和本次临时库。 |
| 片末测速（D） | `node scripts/test-field-regressions.mjs --mode slice --revision <SHA> --artifact <构建根> --output <新结果>` | 仅跑 F11 原三批，每批一冷二十热。与同片 D 场景合计 ≤8 分钟，每片总计 ≤25 分钟。 |
| 段末测速（Stage） | 调度在 G15 已真删、八个模块适配完成的最终候选上，另调 `node scripts/performance/3g/run-bench.mjs --revision <SHA> --artifact <构建根> --work-dir <独立验收根> --output <新结果>`。这是本蓝图规定的新工具入口。 | 独立参考机跑三格（1 千封）及一个离线积压格，保存本次提交、构建、环境、样本与退出码；缺格、待复核或退化均挡段末合入。造数与测量分别计时，A/B 和 C/D 均不运行全矩阵。 |
| F、G | F 在同一候选跑 `pnpm test --built --stage` 和下列真实联验；修现场缺陷按 G 先复现后修 | F 总 ≤90 分钟，沿工程规范分配；真实厂商账号只在 F 老板在场时开。G ≤10 分钟，用相同最小输入保存红/绿。未验证的厂商启动选项不进正式参数或能力说明。 |

**三格与离线积压格。** 5、50、500 岗各跑 1,000 封已处理消息（老板 2026-12-09「十万删了吧」）。以不同消息号计，登记原文数、关系、累计投递、现场在途数、库文件和 WAL 字节数。完成库的传输行归零，再加 5 封尾信（前 4 封静默，最后 1 封点名 Leader）。最近 50 的前置断点和目标 W 固定为 45 封已完成 + 5 封在途（至少一封有 received 更新）。离线格独用 50 岗/1 千封，停一岗积 96 封含一次点名。邻岗正常，复工一轮全带且各消费一次，清后恢复原在途数。另计整批成本，不给收信设上限。

沿用生产 FULL/fullfsync/secure_delete，每格每操作独立进程；一冷探针，另三批各一预热二十热样，按三批同项中位数判。采集分位、最大值、RSS/堆峰、样本/输出条数、查询计划/调用数/访问行数、负载与构建身份。实测叫醒/准备、原会话/组/全岗首读和历史、实时命中/无关零空包、尾段与从零补齐、单岗/全局活动页及每批冷补、老板收件箱和系统消息。写者逐样本记入 BEGIN IMMEDIATE、取得锁、入 COMMIT、提交返回，直接计算等锁、SQL、刷盘及整笔耗时，分别覆盖发送、准备、签发、消费、轮终、删除。发送与轮终均含记忆写入；单封清理隔离一信一收件岗，多收件与跨机另记。25 封造数与逐轮真写者逐表对账，墙钟字段单列。

在 1 千封上按干活量判：查询不得扫历史或其他岗，也不能每封单查成员/权限；每个操作的语句数是定数，三格相同；返回行数不超过实际输出加固定元数据行；内存按契约底线。毫秒数只登记，RAW 首个百条页 250 ms、全岗补最近 50 封 1,000 ms 是读数参考线。从零追完已完成的信须逐键交齐一次。干活量不过、缺格、缺原计划、返回不全都不能合入。F11 快测按干活量对照健康构建，0 通过 / 1 失败；`confirm` 只做读数复核。测速独占机器，负载超线的批作废重跑。判据、白名单和全部改前数字以[阶段契约的判据](../../architecture/stages/Stage-3G.md#退出-12-的判据)为准。

### 老板在场的真实联验

| 场景 | 真实动作和核对 |
|---|---|
| RAW 建公司并交货 | 在锁版桌面选 RAW 的官方 Agent，让它建岗位、跨节点给另一岗派单、建临时岗、发子单、返工并交回真实文件。核原单、两级交货、持有根、摘要及本岗老板对话；换岗后从原事项取同一成果。另在无节点测试世界逐项跑退出 2–6。 |
| Mac 主机与配对 Windows 执行机续普通轮 | 老板让 Windows 上的同一岗位连续完成两个普通轮，第一轮给一个识别词，第二轮只问上一轮的词。核第二轮能答出、厂商会话号相同、两次 launchId 不同，并登记两端构建及两轮实录。 |
| 三家原会话写交接摘要 | 老板在场，用 Claude Code、Codex、agy 的真实账号各做一次交出方。在原会话留一个可识别的进度和下一步，由老板从桌面或 CLI 选摘要并看进度，在接班首轮核实际提示词。至少一次把接班方放在配对的另一设备；另在原会话已关时看失败原因并手动改选原文或清空。核原会话原文、原账号用量证据，登记设备、厂商、构建及结果。 |
| 三家原生程序的输入与显示 | Claude、Codex、agy 分别在原轮发话、插话/打断，断开再订阅；保留 F08b 迟到提交用例。核驱动可归因的输入/接受/消费、草稿首字和正式回复。删信后翻历史、同时收新信、查原号终态。 |
| 恢复与两本世界的交货 | 本机原轮断开、重启，双机原单写入后断线重连，再取原号和附件。执行机回报原主机；检查重放后只一次开轮、一次批准消费、一次交货。双账号分别观察预算/额度与逐项授权撤销；无证据的费用标未知/估算并保留原号。 |
| 原生本人确认与外仓原现场 | Mac 实跑固定持钥程序；Windows 原生确认查设备和实例。Linux 原生现场按既定真机阶段登记；Windows/Linux 嵌入内容必须已执行验证。给节点改额、给指定设备授权、取消及替换目标，核屏幕、字节、签注与拒绝零写。F12 外仓条目由锁版桌面实跑，带产品提交、用例和结果。 |

F12 的全部 enforced 条目由流水线实际执行。G04 对 U04a/U18/U22，G05 对 U13，G12 对 U19a/b、U20/U21，G10 对 U10/U15、G11 对 U15 的订阅读口，G02 对照 U03/U14 的既有测速判据，各接口作者保留原失效条件，G16 接最终账本逐项对账（含未在此点名的现场及外部条目）。原形状正在被替换的当天，由接口作者同笔适配该现场的输入与取证路径，保持每条独立断言的预期和失败条件（例如 G04 的 ceo → raw、G05 的 U13 节点账、G11 的 U03 聊天读口）。G02 沿用 F11 判定，五读负载的独占交接为 G04（岗位地址）→ G05（U14 performance.ts 与 mailbox-proof.ts 的节点范围）→ G11（聊天分页协议）；G16 不补交中间波应过的断言。只在冻结接口切换时等语义更新输入、输出路径和名称；缺外部证据仍挂原现场。批准、恢复与同协议重连不依赖 del3 已删的换版交接。

### 片末后 F11 健康对照重校规则（协调 500）

1. **基线登记口径**：`apps/supervisor/test/stage-3/slice-i14/performance-health.json` 按 `(platform, arch, node, machine)` 登记当前阶段最近一次**通过片末 `slice` 与 F11 门槛**的健康构建树（提交 `revision`、`artifactDigest` 及三批 `samples`），不得继续沿用已淘汰协议/上一阶段的旧树（Stage-3G 当前登记 `s3g-s3`：`revision=cdd3b9837d3246037df1f24b0d5f7c6b0c59ed9a`、`artifactDigest=81056d5bd1106c72841241cf695504bcc0a097a48d8a624a68823e04ae6ed142`，三批冷 `289.85 / 275.60 / 280.68 ms`、热 P50 `54.94 / 56.80 / 59.48 ms`）。冻结基线文件 `apps/supervisor/test/stage-3/slice-i14/performance-quick.json` 继续留给 `task-3f-11/performance.test.ts` 与历史对比，不覆写。
2. **对照树自驱约束**：`scripts/test-3f-performance.mjs --mode confirm` 真采样路径必须校验对照树自带 `scripts/test-3f-performance.mjs` 与 `node_modules/vitest/vitest.mjs`；以对照树自身为 `cwd` 调用对照树自己的 `sampleBatch`、`summarizeBatch` 与 `summarizeRun`（仅对注入 mock `readBatch` 的单元测试免检外部目录布局），候选不得用自身夹具或原始字段契约解析对照树原始样本，仅按 `max(业务线, 对照同项 × 1.2)` 判分。
3. **重校触发时机**：每逢新 Stage 首片改变创建/五读/开轮热路径协议、或某片末通过更高稳态表现的新构建合入主线并进入下一片片末前，由片末或指定对齐任务将该片末全绿且实测过线的构建树摘要及三批样本写入 `performance-health.json`（保留原 F11 `quick` 规则与 `U03/U14` 业务红线不变）。

### G16 第 5 轮（`8a4d202` 合入最新 `build/int2` `1a570ac` 加第 5 轮改动）本单实测、测速、原生与 F12 登记及既有 C 层基线记录

> 第 5 轮读数在 `8a4d202af68d9629548711b556ade344f5258d91` 合入最新 `build/int2` `1a570acf590cf9d6bebeda2e9c60e43dad9b6a28`（含 `f8fce65`）加本轮改动（只改测试与本蓝图）的临时工作树上于 2026-12-08 19:26–19:33 实跑；合并只为验证，不提交，由流水线合入。`artifactDigest=758489ba0c369709fb2c8445bb3ea7e99ad7747b69a96827348549de651dbfff`。同机另有其他任务在跑，各项旁注当时负载（1/5/15 分钟）。G18 合入前（`40dc231`）的全仓 C 层排查只作历史参考。段末六格与离线积压格由调度方在最终候选上用 `run-bench.mjs` 跑。

- **构建与本单测试**：
  - `pnpm build` 退出码 `0`（含 `cargo build --release`）。
  - 3 份普通测试 `apps/supervisor/test/stage-3/task-3g-16/*.test.ts` 合跑 `1.09s`，4 个用例全过（负载 `15.79`）。
  - 8 份切片逐个单独跑，全过，跑后按进程表核过无残留：`zero-node-work-and-deletion` `8.15s`、`zero-node-recovery` `6.30s`、`four-surfaces-delivery-status` `5.82s`、`g18-remote-rounds-and-handoff` `11.01s`、`g18-remote-exit5-modes` `16.26s`、`g18-remote-summary-and-failure` `17.53s`、`g18-remote-summary-fallback` `17.59s`、`g18-zero-node-exit5-surfaces` `5.34s`（开跑前负载 `4.32`–`5.37`）。
  - 反证：`g18-remote-summary-fallback` 把超长词改回 70,000 个字（接班输入约 41 万字节 < 1,000,000）即变红（交接 `applied`、第 2 代，不再 `inputTooLarge`）；`g18-zero-node-exit5-surfaces` 把窗口改回 200000 即变红（停在第 1 代）。
- **B 门禁**：`node scripts/test.mjs --built --changed HEAD` 共 `116s`（脚本自计 `93.99s`），负载 `9.32 / 8.51 / 7.74` → `11.83 / 10.18 / 8.51`。合入的 int2 改了三份默认预设，受影响集近于全仓。depcruise `1231` 模块 0 违规；常跑集 15 文件 147 用例全过；受影响 308 文件 1273 用例中 1272 过，`apps/engine/test/stage-3/task-11/attachments.test.ts` 一例在负载约 12 时超 `4900ms` 时限（写面外，本轮未改；单独复跑 4 次均过，最后一次 `2.01s`）；F12 `enforced=29 pendingOwner=0 externalProductPending=2`；F11 quick `accept`：`medianColdMs=282.36ms`、`medianHotP50Ms=61.89ms`、`p99Ms=66.38ms`。脚本退出码 `1`，原因只有上述超时一例。
- **F11 confirm**：`node scripts/test-3f-performance.mjs --mode confirm --revision 8a4d202… --artifact . --reference ~/rawdesk-oss-wt/s3g-s3` 退出码 `0`、`accept`（有效样本过线），耗时 `59s`，负载 `15.79 / 8.84 / 7.74`。候选 `medianColdMs=368.47ms`、`medianHotP50Ms=67.59ms`、`p99Ms=176.30ms`；对照 `s3g-s3`（`cdd3b983` / `81056d5b`）`medianColdMs=322.77ms`、`medianHotP50Ms=60.92ms`、`p99Ms=171.42ms`；判线冷 `max(300, 322.77×1.2)=387.33ms`、热 `max(100, 60.92×1.2)=100ms`。

- **G18 合入前（`40dc231`）全仓默认两轮 C 层排查记录（历史参考，未扩改 G16 写面外文件）**：
  - G16 改动前 `e5fdd9f` 空闲基线（383 文件）：总 `263.315s`（静态检查 `3.384s` + R1 302 单测 `35.79s` + R2 81 切片 `210.29s` + `cargo test` `13.75s`），其中 `wire.test.ts` `20,164ms`、`credits.test.ts` `7,017ms`；
  - 移出两处单测内联编译至 `build:test-fixtures` 后，合跑两文件降至 `1.44s`。加入 G16 首版 5 份测试（388 文件，`env -u VITEST_MAX_WORKERS`）默认两轮总 **`324.54s`（`5m24.54s`）**（静态 `3.369s`、R1 305 单测/1345 用例 `34.534s`、R2 83 切片 `maxWorkers=2` `276.520s`、`cargo test` `10.116s`）；
  - **仍超 5 分钟的最慢既有文件清单（全部在 G16 写面外，依裁决仅列明交调度方）**：
    - 第 2 轮最慢切片：`packages/system-integrations/test/task-22/managed-tools.slice.test.ts` (`31,084ms`, 35 tests)、`apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` (`30,312ms`)、`apps/supervisor/test/stage-2/task-wire/mailbox-wakeups.slice.test.ts` (`28,953ms`)、`packages/system-integrations/test/slice-3f-09/install.slice.test.ts` (`22,803ms`)、`apps/supervisor/test/stage-2/task-wire/mailbox-children.slice.test.ts` (`22,677ms`)、`apps/supervisor/test/stage-2/task-wire/mailbox.slice.test.ts` (`20,440ms`)、`apps/supervisor/test/stage-3/slice-7/remote-permission-receipt.slice.test.ts` (`19,464ms`)、`apps/supervisor/test/stage-3/slice-7/remote-native-permission.slice.test.ts` (`18,852ms`)、`apps/supervisor/test/slice-i16/agy.slice.test.ts` (`18,837ms`)、`apps/supervisor/test/two-instances.slice.test.ts` (`18,254ms`)、`apps/supervisor/test/slice-i16/codex.slice.test.ts` (`17,282ms`)、`apps/engine/test/stage-3/slice-8/remote-replay.slice.test.ts` (`17,279ms`)、`apps/supervisor/test/stage-3/slice-6/remote-open.slice.test.ts` (`16,975ms`)、`apps/supervisor/test/stage-2/task-wire/mailbox-recycle.slice.test.ts` (`14,856ms`)、`apps/supervisor/test/slice-i16/claude.slice.test.ts` (`14,701ms`)、`apps/supervisor/test/stage-3/slice-7/remote-approval.slice.test.ts` (`14,156ms`)、`apps/supervisor/test/stage-3/slice-7/remote-merge.slice.test.ts` (`12,877ms`)、`apps/supervisor/test/slice-2/codex-secret-form.slice.test.ts` (`12,214ms`)。
    - 第 1 轮超过 5 秒的最慢文件：`apps/supervisor/test/stage-2/task-wire/mailbox.test.ts` (`26,172ms`)、`packages/command-runtime/test/stage-2/task-6/independent-clients.test.ts` (`25,888ms`)、`packages/command-runtime/test/stage-3/task-7/peer-mail.test.ts` (`18,489ms`)、`packages/command-runtime/test/task-21/managed-action.test.ts` (`17,407ms`)、`apps/engine/test/stage-3/task-16/placement.test.ts` (`13,183ms`)、`apps/engine/test/task-29/handoff.test.ts` (`12,436ms`)、`apps/engine/test/stage-3/task-11/upload.test.ts` (`12,222ms`)。
- **原生确认与 F12**：`fixtures/field-regressions/U01..U22.json` 共 31 条（`enforced=29`、`externalProductPending=2`：`U07f`/`U07g`），第 5 轮 B 门禁现场 B 登记 29、完成 29、通过 29；macOS `RawDeskKeyAgent`、`RawDeskUpdaterTests` 由门禁现建夹具编译通过。Windows/Linux 真机本人确认与闭源桌面锁版联验交 F 阶段实跑。

## 11. Exception Routing

以当次 SHA 核实被挡的是实现、写面、领域裁决还是现场证据。若两个同波任务实际需要同一文件，由调度方合并这部分改动，登记唯一写入者并更新第 8、9 节后派工；跨仓签注或金额语义的改变交架构，归属或可见性的改变交产品。只阻塞依赖该缺口的任务或验收项。

```text
BLOCKED
Task / Slice / 基线 SHA / 关联的退出或现场编号
Owner = Blueprint | Architecture | Product | 调度方
Gap = 哪个调用、字段、写面、实测条件或现场缺失
Evidence = 真实路径及行号、最小命令、预期与实得、候选及对端版本
Blocks = 受影响的任务、读端、测试或阶段验收项
Required Resolution = 一次列齐文件、唯一写者、所需决议或现场证据
```

## 12. Completion

**蓝图已可派工。** 修复阶段全部合入并登记实际 build/int2 后开第一波。实施共 18 单、11 波、4 个 Slice。G16 交同一候选的十三项退出、逐读端真删证据、段末候选六格加积压格、六类恢复稽核、最终协议对照和 F12 全部回归。退出 5 含三种交接及远端续会话。核 G18 的原岗终稿、新岗首轮和原账，收齐三家真实账号、失败改选以及 Mac 主机配对 Windows 执行机同岗连续两轮的现场记录。调度核对原生实跑、产品锁版及老板现场后判阶段退出。计划估时和本地替身均不作为现场验收结果。
