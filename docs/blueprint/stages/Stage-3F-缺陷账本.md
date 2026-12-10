# Stage-3F 缺陷账本

**施工起点为 `184d375`，F12 首轮收口截面为 `4eecf60`（含 `i18`/`i19`、`F01`～`F11`、`del1`、`del2`），本轮复审按当前 `build/int2` 基线 `9fe2e9d` 同步更新（已合入 `F08b`，关闭 `R-3f-08-r2-01`、`R-3f-08-r2-02`、`G3f-alloc` 三项；`del3` 已于 `a96712c` 合入，改写 `U17` 并清理 `del2` 两项遗留）。** 原诊断表取 `f9093e7` 和协调 1～389 的 499 条并按 `184d375` 更新至 501 条；本次随 `Stage-3F` 补入 #18（`U21`，`08800c4`）、#19（`U22`，`cbab3fa`）、12-06～12-07 全部 Stage-3F 审查记录（`R-i18-*`、`R-i19-*`、`R-3f-*`、`R-3f-del*`）及门槛记录（`G3f-*`），并重核原 12 条未修与 56 条不确定记录。现有 **575 条记录**，真实使用 31 条、审查拦下 491 条、门槛发现 53 条。

原表代码位置保留诊断时的路径和行号。有提交前缀的位置按该提交读取。用 `git diff --name-status -M --diff-filter=R 1eada77 184d375` 查 16 个改名路径，用 `git show 184d375:<新路径>` 查施工源码。回归栏的 i17 新增用例按施工起点读取。

## 如何核对

一行对应能单独认领的现场问题、审查意见或门槛发现。同一原现场的补报、作者解释和复审结论并到原行。同一意见列举的同一边界的多个分支可合记一行。不同日期或返工轮有新失败证据才另记。编号 U 对应现场，R 对应原审查的任务、轮次、项次，K 的数字对应协调条号，G 对应门槛记录。H362 和 Hdocs 是跨任务可定位的结构性问题。读 R 编号末两位可回到该份审查的意见顺序。

发现日期优先用原 issue 时间戳、现场转报或协调日。旧条无日期写「未载」。严重度按老板的六档，基于观察到的影响或审查可触发的后果。提到可能重做不可逆动作表示风险，不能据此推断发生过事故。「已修并进主线」须有主线代码或合入记录。i17 的合入修复按 1eada77 和其回归更新。协调 391 的两条遗留按施工起点的代码判定。主线已修与老板在原平台验收分别记。根因栏给主线的出错/修复位置，已移除的分支定位到修后的同一职责。闭源、外部流水线及已丢原文说明能核对到的边界。

回归栏给已入主线的定向证明。Swift XCTest、D 层切片和 B 层短断言各按实际入口登记。「无」表示未找到能直接验证该项的基线断言。计划增加的用例不计入已有覆盖。已列路径也可能只覆盖开源端，U07c/f/g 等的实际界面还需产品侧证明。再次出现按同一因果条件和独立发生轮次排序，同轮多处命中只计一次。下表的复发数含返工中新入口再犯及未修门槛再报。没有原版修后成功、后续同一入口又失败的证据时，不认作线上修后复发。

## 来源与交叉核对

桌面 #1～#17 两份原文全读。#4、#6、#7 拆开不同失败点。#7 关于系统事项的评论归 U10，#7 跟进的两项桌面接线归 U07f/g。#8 是新增头像能力，保留在现场需求中，单独标识。RAW 建「Skill实验室」在两份现场里出现，合记 U18。派单看到黄点但无正文、无法领单分别是 U19a/b，临时岗位不能工作是 U20。历史原文和运行日志留在调度材料，仓内只保留本账的结论。

| 任务目录 | 审查原件（原截面 40 份，含协调 391 复审共 41 份） | 作者回执（共 20 份） | 采信和去重 |
|---|---|---|---|
| i10 | 审查-neon-r1.md、审查-neon.md | 回复.md | 提醒、015、收件箱发起者和门槛漏卡。U07d、U10/11、Gi10、R-i10-r1。 |
| i13 | 审查-neon-r1.md、审查-neon-r2.md、审查-neon.md | 回复.md | 三平台本人确认、旧服务、单项清预算和取消。U13、R-i13-r1/r2。 |
| i14 | 审查-neon-r1.md、审查-neon.md | 回复.md | 建世界、首装并发读、交接计时。U03、U14、Gspeed、R-i14-r1。 |
| i16 | 审查-neon-r1.md、审查-neon.md | 回复.md | 三家流式、回执、草稿和订阅。U12、U15/16、R-i16-r1。 |
| i17 | 审查-neon-r1.md、审查-neon.md | 回复.md | Agent 任命与官方登录。U17、Gi17a/b、R-i17-r1。已合入 1eada77。末次复审两条遗留见 R-i17-r2-01/02。 |
| i7 | 审查-neon-r1.md、审查-neon.md | 回复.md | 本机查找、绑定与生命周期。U07a、R-i7-r1。 |
| i7o | 审查-neon-r1.md、审查-neon.md | 回复.md | 开发本人模块、空路径和环境。U07b、R-i7o-r1。 |
| i9 | 审查-neon-r1.md、审查-neon.md | 回复.md | 头像权限、资产和群成员。U08、U09、R-i9-r1。 |
| ichain | 审查-neon-r1.md、审查-neon-r2.md、审查-neon.md | 回复.md | 默认岗位会话、继承、无参跨范围、组织反引、门槛旧断言。U19a/b、U20、Gchain、H362、R-ichain-r1/r2。 |
| iorg | 审查-neon-r1.md、审查-neon.md | 回复.md | 建业务工具和诊断。U18、R-iorg-r1。 |
| s3-19 | 审查-neon-0049.md、审查-neon.md | 回复.md | 远端审批、身份与写队列。0049 初审为 12-05（协调318/319），两次门槛另记 G19a/b。续审留项与整体审查去重。 |
| s3-21 | 审查-neon-0049.md、审查-neon.md | 回复.md | 远端交货和放弃。0049 初审为 12-05（协调315）。2.2 是回复描述偏差。后续复审确认修复。 |
| s3-22 | 审查-neon-r1.md、审查-neon.md | 回复.md | 交货/归档证据、负载用例、混跑。两条复审建议在整体审查复核，G22 另记实际门槛。 |
| s3-fxa | 审查-neon-r1.md、审查-neon-r2.md、审查-neon.md | 回复.md | 整体审查 S-01～06/P-01。首审 B-01 是独占写窗，C-01～06 是对应修复的前置约束（协调333），不重复计为七个产品故障。二审查原信停发/重试和子项，末审核验。 |
| s3-fxb | 审查-neon-r1.md、审查-neon.md | 回复.md | 正式系统身份、本人服务与包。F-01 对应整体 XP-03，复审 S-06 是过程文件的标注。S-04/05 由协调343补齐。 |
| s3-fxc | 审查-neon-r1.md、审查-neon.md | 回复.md | Windows 采样、测试目标和路径。首审第5项属写面说明。G335 另记实际编译失败。 |
| s3-fxd | 审查-neon-r1.md、审查-neon.md | 回复.md | 夹具进程、Windows 环境、工作区版本。首审第8项是验收说明。G338 按协调338更正。 |
| s3-fxe | 审查-neon.md | 回复.md | 非 Mac 清单与系统临时目录。两条建议见协调342/343。 |
| s3-overall | 审查-neon.md | — | S-01～06、P-01、XP-01～10 逐条登记。§4 对照 K271 系、K291、K306、K311、G315、Rmix 和 19/22 已有行。§5 为测试分层，§6 的八处文档差异见 Hdocs。 |
| s3-sl35 | 审查-neon-r1.md、审查-neon.md | 回复.md | 掉线、端口、夹具收尾。两片都有真实进程证明，协调322更正早期对 Slice-5 的误记。 |
| s3plan | — | 回复.md | 仅存回复。协调234/236 记录六项前置修订及后续收口。第二系统选择按237、345。 |

协调 391 记录 i17 末次复审。原七条和两项门槛修复已合入。两项新增意见逐行交 F04，见下表。

协调 1～389 已逐段核对，现存 330 个编号，缺 98～99、125～179、238～239，共 59 个。320 说明电脑重启及重建口径。1～124 主要是早期接线、审查和阶段验收。180～235 涵盖反复返工、矩阵、现场 #1～#6 及定稿。236～319 为平台、跨世界与执行机。320～345 为重建、复审及全局返工。346～389 为近期 issue、现场和合流。只给数量或意见序号的摘要（如 61、115、122、185、190、226 的 F11～F22）无法还原的部分不补造根因，也不按报出的数字再累加。协议约定、写窗分配、正常能力限制和合入通知作为佐证。误报记录共四条。04:41 的进程归属按338校正。08:12 跟踪三个 Git 文件在前两次合入出现。17:13 和17:31 关联 SQLite 及已知 Git 组。协调360是 Git 第三轮。

## 真实使用

本表保留原现场和诊断行号，修复状态及 B/D 回归测试已随 Stage-3F 更新至 F12 收口截面 `4eecf60`（`U17` 已由 `del3` 于 `a96712c` 改写，另标待闭源桌面/原现场验证的 `U07f`、`U07g`）。

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| U01 | 2026-12-04 | 真实使用 · #1 | macOS 26.3 首装在发布目录时报没有权限，实例没有当前版本。 | 平台与安装 | 改名前先封顶层目录，发布与续装封存的顺序不适配该系统。 `packages/system-integrations/native/macos/updater/Sources/RawDeskUpdater/main.swift:328` | 高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（`U01` B 已 `enforced`，F09 `4ad2bf5`）；D：`packages/system-integrations/test/install/install.slice.test.ts`（F 待原现场） | 第1次（未见同根复现） |
| U02 | 2026-12-04 | 真实使用 · #2 | 开源包首装、换版打包时找不到桌面组件。 | 平台与安装 | 打包与签名计划假定两个仓库在一起，缺桌面仍读 Electron 清单。 `scripts/package-macos.mjs:17` | 高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（`U02` B 已 `enforced`，F09 `4ad2bf5`）；D：`packages/system-integrations/test/install/install.slice.test.ts`（F 待原现场） | 第1次（未见同根复现） |
| U03 | 2026-12-04 | 真实使用 · #3 | 新世界首写 1043 ms，首轮五读又等约 525 ms。 | 性能与资源 | 每个冷线程在模块装入时编译多组校验器，首写和首读承担启动成本。 `scripts/gen-contracts.mjs:62` | 一般 | 已修并进主线 | `scripts/test-3f-performance.mjs`（`U03` 快测 B 已 `enforced`，F11 `f280e38`）；D：`apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts`（F 待原机实测） | 第1次（未见同根复现） |
| U04a | 2026-12-04 | 真实使用 · #4 | 一次组织变更给老板看三千字内部字段。 | 读写投影与控制入口 | 组织差异序列化给人读，摘要、明细和种类的出口未分清。 `packages/command-runtime/src/organization-commands.ts:118` | 一般 | 已修并进主线 | `apps/engine/test/organization/organization.test.ts` #4（B 已 `enforced`）；`cbab3fa` 统一通知摘要；D：`apps/engine/test/reads/views.slice.test.ts`（F08 `4eecf60`） | 第1次（未见同根复现） |
| U04b | 2026-12-04 | 真实使用 · #4 | 老板自己建世界后，RAW 却显示在等老板办事。 | 读写投影与控制入口 | 自产组织通知计作老板待办，来源与是否要人行动混在一起。 `packages/command-runtime/src/inbox-commands.ts:55` | 一般 | 已修并进主线 | `apps/engine/test/organization/organization.test.ts` #1（B 已 `enforced`）；`cbab3fa` 收敛组织为 `resolved`；D：`apps/engine/test/reads/views.slice.test.ts`（F08 `4eecf60`） | 第1次（未见同根复现） |
| U05 | 2026-12-04 | 真实使用 · #5 | 老板收件箱算不出事情已等多久。 | 读写投影与控制入口 | 条目查询原先没有创建时间，把持久时间投影给读侧才可排序。 `packages/sqlite-store/migrations/world.sql`（`573bb36` del2 由 `012-inbox-time.sql:22` 合并） | 一般 | 已修并进主线 | `packages/sqlite-store/test/inbox/inbox-time.test.ts`（B 已 `enforced`，`573bb36` 改当前格式后通过）；D：`apps/engine/test/reads/views.slice.test.ts`（`4eecf60`） | 第1次（未见同根复现） |
| U06a | 2026-12-04 | 真实使用 · #6 | 慢机五次首装都被全套研发测试挡住。 | 平台与安装 | 更新器把整仓测试放在用户安装路径。现有 Swift 用例核兼容命令参数，缺覆盖整个安装调用序列的固定断言。 `packages/system-integrations/native/macos/updater/Sources/RawDeskUpdater/main.swift:378` | 高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（`U06a` B 已 `enforced`，F09 `4ad2bf5` 覆 `stagePackage` 全序列）；D：`packages/system-integrations/test/install/install.slice.test.ts` | 第1次（未见同根复现） |
| U06b | 2026-12-04 | 真实使用 · #6 | 同一机器偶发回收或信箱用例墙钟超时。 | 测试与门槛 | 回收与收信共用重夹具，轮询和固定时限无法分辨慢机与真实卡死。 `apps/supervisor/test/hosts/recycle-proof.mjs:8` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-10/field.test.ts`（`U06b` B 已 `enforced`，F10 `f3d75da`）；D：`apps/supervisor/test/stage-2/task-wire/mailbox-recycle.slice.test.ts`、`apps/supervisor/test/stage-3/slice-3f-10/delivery-timing.slice.test.ts` | 第1次（未见同根复现） |
| U06c | 2026-12-04 | 真实使用 · #6 | 首装中断后再用同一实例无法继续。 | 平台与安装 | 入口把有钥匙程序视作装完，恢复路径只补登记。 `packages/system-integrations/native/macos/key-agent/install.sh:6` | 高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（`U06c` B 已 `enforced`，F09 `4ad2bf5`）；D：`packages/system-integrations/test/install/install.slice.test.ts` | 第1次（未见同根复现） |
| U07a | 2026-12-05 | 真实使用 · #7 | 给 RAW 的第一封信一直排队，老板无从指定或查看本机 Agent。 | 岗位任命与登录 | 登记记录与实例启动档案分别持有启动材料，选择、发现与读口脱节。 `apps/engine/src/execution/account-config.ts:96` | 高 | 已修并进主线 | `apps/engine/test/agents/discovered-agents.test.ts`（B 已 `enforced`，`43412ff` F04 / `9508d0d` del1 通过）；D：`apps/supervisor/test/agents/discovery.slice.test.ts`、`apps/engine/test/agents/discovery-and-login.slice.test.ts` | 第1次（未见同根复现） |
| U07b | 2026-12-05 | 真实使用 · #7 | 开发窗口无法做本人确认，审批和授权入口都不可用。 | 平台与安装 | 模块只随签名桌面包交付，开发 Electron 原生模块缺装配。 `scripts/build-owner-proof.mjs:39` | 中高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（`U07b` B 已 `enforced`，F09 `4ad2bf5`）；D：`packages/system-integrations/test/owner-signing/owner-proof-dev.slice.test.ts` | 第1次（未见同根复现） |
| U08 | 2026-12-05 | 真实使用 · #8 | 桌面无法保存或恢复岗位头像。 | 读写投影与控制入口 | 岗位设定缺持久化图片引用与版本读取，属新增产品能力。 `packages/artifact-store/src/role-avatars.ts:73` | 一般 | 已修并进主线 | `apps/engine/test/organization/avatars.test.ts`（B 已 `enforced`）；D：`apps/engine/test/reads/views.slice.test.ts`（F08 `4eecf60` 停启原字节读回） | 第1次（未见同根复现） |
| U09 | 2026-12-05 | 真实使用 · #9 | 窗口重开后列不出群或读取成员版本，老板无法改成员。 | 读写投影与控制入口 | 成员版本只随建群命令返回，缺可重开的查询投影。 `packages/search-views/src/conversation-groups.ts:16` | 中高 | 已修并进主线 | `apps/engine/test/organization/groups.test.ts`（B 已 `enforced`）；D：`apps/engine/test/reads/views.slice.test.ts`（F08 `4eecf60` 停启按公开版本改成员） | 第1次（未见同根复现） |
| U07c | 2026-12-06 | 真实使用 · #7 跟进、协调346、i16 回复 | 岗位的同一句正式发言在界面出现两次。 | 读写投影与控制入口 | 回复、主动发信和活动都可含相同文本，投影原来缺来源。 `apps/engine/src/execution/round-activity.ts:427` | 一般 | 已修并进主线 | `apps/engine/test/reads/round-updates.test.ts`（B 已 `enforced`）及 `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`（F08 `4eecf60` 去重与 `unavailable`）；D：`apps/engine/test/reads/views.slice.test.ts`、`apps/supervisor/test/slice-i16/{claude,codex,agy}.slice.test.ts` | 第1次（未见同根复现） |
| U07d | 2026-12-06 | 真实使用 · #7 评论3、i10 附注及回复 | 用刚读到的版本改通知仍报写冲突。 | 消息与事务 | 通知命令命中的版本行与读出的设置行不一致。 `packages/command-runtime/src/inbox-commands.ts:315` | 中高 | 已修并进主线 | `apps/engine/test/owner/system-messages.test.ts`（B 已 `enforced`）；D：`apps/engine/test/reads/views.slice.test.ts`（F08 `4eecf60` 停启版本不变） | 第1次（未见同根复现） |
| U07f | 2026-12-06 | 真实使用 · 桌面 #7 跟进、协调353/379 | 开发桌面把对端身份不符显示成难懂的内部文案。 | 读写投影与控制入口 | 桌面错误翻译缺映射，本机补丁与开源引擎错误码的交界可查。闭源合入未核实。 开源错误契约 `packages/contracts/schema/base.json:284`，闭源文案未入本树。F08（`4eecf60`）已接公开边界；只读核查 `~/rawdesk` `main a3e4b1d`（`apps/desktop` 末次提交 `6af0c97`）及 `~/rawdesk-oss` `origin/desktop-base-ui`（`d7c1922`）均无 `PEER_IDENTITY_MISMATCH` 文案映射与锁定回证（仅本机未推 `local/desktop-test` `3f4bd4c`） | 一般 | 不确定 | `apps/supervisor/test/pairing/peer-identity-mismatch.test.ts`（开源公开边界 B 每次必跑，F08 `4eecf60`；闭源桌面 `externalProductPending` 待验） | 第1次（未见同根复现） |
| U07g | 2026-12-06 | 真实使用 · 桌面 #7 跟进、协调353/379 | 开发桌面打包前缺少生成的界面设计变量。 | 平台与安装 | 桌面打包没有先生成其样式输入，本机补丁已绕过。闭源正式合入未核实。 本仓组装边界 `scripts/package-macos.mjs:17`，变量生成在产品仓。F09（`4ad2bf5`）已拆 `scripts/desktop-style-inputs.mjs` 并接公开边界；只读核查 `~/rawdesk` `main a3e4b1d`（`6af0c97`）无 `tokens` 脚本，`d7c1922` 含 `tokens` 但均缺锁定提交、用例及通过结果 | 中高 | 不确定 | `packages/system-integrations/test/install/packaging-and-install.test.ts`（开源公开边界 B 每次必跑，F09 `4ad2bf5`；闭源桌面 `externalProductPending` 待验） | 第1次（未见同根复现） |
| U10 | 2026-12-06 | 真实使用 · #10、#7 评论1、协调346 | 系统提醒一直挂在老板待办，处理动作与提醒性质不匹配。 | 读写投影与控制入口 | 一次性通知、持续提醒和 Agent 的卡用同一个入口。按老板后定口径分流，条件恢复撤提醒。 `packages/domains/owner-inbox/src/system-messages.ts:72` | 一般 | 已修并进主线 | `apps/engine/test/owner/system-messages.test.ts`（F03 r2 `595139e` 改指 `projects legacy rows...`，B 已 `enforced`；F08 `4eecf60` `Gi10` 校验）；D：`apps/engine/test/reads/views.slice.test.ts` | 第1次（未见同根复现） |
| U11 | 2026-12-06 | 真实使用 · #11 | 岗位已经能开轮，旧的缺 Agent 提醒仍说无法开工。 | 岗位任命与登录 | 解析成功没有按同一岗位及范围撤销原项。 `apps/engine/src/execution/prepare-round.ts:108` | 一般 | 已修并进主线 | `apps/engine/test/agents/appointments.test.ts`（`U11` F04 `43412ff` 独立 B 断言，已 `enforced`）；D：`apps/engine/test/agents/discovery-and-login.slice.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| U12 | 2026-12-06 | 真实使用 · #12 | 输入已交厂商，界面仍显示排队直至模型动手。 | 厂商协议 | 原来用后续活动推断送达，驱动须按各协议对原输入认领回执。 `apps/driver-host/src/vendor-adapter.ts:119` | 一般 | 已修并进主线 | `apps/driver-host/test/sessions/vendor-receipts-and-speech.test.ts`（`U12` F08 `4eecf60` 三家回执 B 已 `enforced`）；D：`apps/supervisor/test/slice-i16/{claude,codex,agy}.slice.test.ts` | 第1次（未见同根复现） |
| U13 | 2026-12-06 | 真实使用 · #13 | 设了上限不能再清回不限。 | 读写投影与控制入口 | 单项预算操作原先只有设数值一条路径，缺同权限的清除动作。 `packages/domains/budget/src/limits.ts:299` | 中高 | 已修并进主线 | `packages/command-runtime/test/owner/settings.test.ts`（B 已 `enforced`）；D：`packages/system-integrations/test/owner-signing/review.slice.test.ts`、`packages/system-integrations/test/owner-signing/budget.slice.test.ts` | 第1次（未见同根复现） |
| U14 | 2026-12-06 | 真实使用 · #14 | 空闲常驻 Agent 接到老板的话需 0.21–0.42 秒。 | 性能与资源 | 交接各段原无同一消息的时间证据。提交、宿主检查点和树身份核对均有开销。 `apps/engine/src/execution/open-round.ts:83` | 一般 | 已修并进主线 | `scripts/test-3f-performance.mjs`（`U14` 快测 B 已 `enforced`，F11 `f280e38`）；D：`apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts`（厂商确收留 F 阶段） | 第1次（未见同根复现） |
| U15 | 2026-12-06 | 真实使用 · #15 | 模型动手或轮结束后，岗位页最多晚 1.5 秒才更新。 | 读写投影与控制入口 | 只订阅信箱行，活动与在岗提交未唤醒同一订阅。 `apps/engine/src/runtime/final-collection.ts:44` | 一般 | 已修并进主线 | `apps/engine/test/reads/subscription.test.ts`（B 已 `enforced`）及 `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`（`4eecf60` `activity.subscribe` 唤醒）；D：`apps/engine/test/reads/views.slice.test.ts` | 第1次（未见同根复现） |
| U16 | 2026-12-06 | 真实使用 · #16 | 长回答要等整段生成才出现。 | 厂商协议 | 驱动只上报正式段落，宿主和读侧缺按轮的临时草稿通道。 `packages/driver-claude/src/sdk.ts:151` | 一般 | 已修并进主线 | `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`（`U16` F08 `4eecf60` B 已 `enforced`）；D：`apps/engine/test/reads/views.slice.test.ts`、`apps/supervisor/test/slice-i16/{claude,codex,agy}.slice.test.ts` | 第1次（未见同根复现） |
| U17 | 2026-12-06 | 真实使用 · #17 | 给岗位选 Agent 仍需先登记账号和配置目录。 | 岗位任命与登录 | 旧任命以账号引用为主体。1eada77 中 016 已从旧绑定投影岗位 Agent 及登录去向。 `packages/domains/occupancy/src/accounts.ts:91` 已核合入 1eada77。`del3`（`a96712c`）已删 A1 回补，按 `{accounts, localAgents}` 改写 | 中高 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts`（`U17` `enforced`，`del3` `a96712c` 已改写为新格式）、`apps/engine/test/agents/discovery-and-login.slice.test.ts` | 第1次（未见同根复现） |
| U18 | 2026-12-06 | 真实使用 · iorg 现场、ichain 现场3、协调347 | RAW 建「Skill实验室」试三次都报目标字段错，误以为无权限。 | 读写投影与控制入口 | MCP 拿互斥分支第一条错误，岗位工具还展示只有老板可走的建世界分支。说明缺最小建业务参数。 `apps/engine/src/mcp/tool-schema.ts:157` | 中高 | 已修并进主线 | `apps/engine/test/organization/mcp-organization.test.ts`（B 已 `enforced`）及 `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`（`4eecf60` `node+selection` 提示）；D：`apps/supervisor/test/delivery/world-chain.slice.test.ts`、`apps/engine/test/reads/views.slice.test.ts` | 第1次（未见同根复现） |
| U19a | 2026-12-06 | 真实使用 · ichain 现场1、协调348 | PM 有黄点，打开岗位页却没有派单正文。 | 消息与事务 | 正文随原信存进 owner/ceo，只查 owner/pm 会漏读。派单原来强制挑会话。 `packages/command-runtime/src/assignment-commands.ts:214` | 一般 | 已修并进主线 | `apps/engine/test/assignments/dispatch-body.test.ts`（`U19a` F07 `6fd7476` B 已 `enforced`）；D：`apps/supervisor/test/delivery/world-chain.slice.test.ts`、`apps/supervisor/test/slice-3f-07/paired-chain.slice.test.ts` | 第1次（未见同根复现） |
| U19b | 2026-12-06 | 真实使用 · ichain 现场1、作者回复 | 同一单已经入库并点名 PM，却长期 queued、没人领。 | 岗位任命与登录 | 原单以世界为工作范围，旧解析器在此查业务岗任命失败，缺开轮和消费回执。 `apps/engine/src/execution/role-agent.ts:24` | 高 | 已修并进主线 | `apps/engine/test/agents/appointments.test.ts`（`U19b` F04 `43412ff` 独立 B 已 `enforced`）；D：`apps/supervisor/test/delivery/world-chain.slice.test.ts`、`apps/engine/test/agents/discovery-and-login.slice.test.ts` | 开轮类入口只在工作范围查任命 · 第1次 |
| U20 | 2026-12-06 | 真实使用 · ichain 现场2、协调348 | 新业务的岗位、新建岗位和临时 Worker 都动不了。 | 岗位任命与登录 | 旧手写档案只命中预设岗位，创建事务未继承创建者任命。 `packages/command-runtime/src/organization-commands.ts:44` | 高 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts`（B 已 `enforced`，`43412ff`/`9508d0d` 通过）；D：`apps/supervisor/test/delivery/world-chain.slice.test.ts` | 建岗没有继承创建者任命 · 第2次 |
| U21 | 2026-12-06 | 真实使用 · 桌面 #18 | 轮末回复自动投给对方岗位并混入下一轮输入，给老板的汇报送错人，Leader 与临时 Worker 来回叫醒。 | 消息与事务 | 终态汇报未与显式传话分开；同世界多人直传未自动定专属会话及全唤。`i18`（`08800c4`，原动作与最后复现 `184d375`）将轮末回复改落 `owner/<岗位>` 汇报、传话由引擎按收件人定会话并仅显式传话按规则唤醒。 `apps/engine/src/execution/ingest.ts`、`apps/engine/src/execution/round-activity.ts`、`packages/domains/conversations/src/members.ts` | 高 | 已修并进主线 | `apps/engine/test/mailbox/relay.test.ts`（`#18 keeps the Leader...`，B 已 `enforced` 并入 `commonTests`）；D：`apps/supervisor/test/delivery/world-chain.slice.test.ts` | 第1次（未见同根复现） |
| U22 | 2026-12-06 | 真实使用 · 桌面 #19 | CEO 修改 PM 提示词与模型配置后存为 open 并在岗位对话出卡要求查看；组织变更以卡片混入对话。 | 读写投影与控制入口 | `recordChange` 将非老板组织变更存为 open 且 `inConversation` 未按 `agentCard` 过滤。`i19`（`cbab3fa`，最后复现 `08800c4`）统一置 `resolved` 具名系统通知与可恢复修订，对话与 `inbox.read` 只显 Agent 卡。 `packages/command-runtime/src/organization-commands.ts`、`packages/command-runtime/src/inbox-commands.ts`、`apps/engine/src/runtime/world-views.ts` | 高 | 已修并进主线 | `apps/engine/test/organization/organization-notice.test.ts`（`#19 keeps CEO and owner edits...`，B 已 `enforced`）；D：`apps/engine/test/reads/views.slice.test.ts`、`apps/supervisor/test/delivery/world-chain.slice.test.ts` | 第1次（未见同根复现） |

## 审查拦下

### 早期记录（发现日未载）

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| K005 | 未载 | 审查拦下 · 协调5 | 客户端没有公开入口读取当前组织。 | 读写投影与控制入口 | 读取只在建组织的命令上下文可用。 `apps/engine/src/server.ts:293` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K006 | 未载 | 审查拦下 · 协调6 | 岗位标识与预设和信箱约定不一致。 | 消息与事务 | 预设键直接成为岗位号。 `packages/domains/organization/src/preset.ts:63` | 中高 | 已修并进主线 | `packages/domains/organization/test/task-3/preset.test.ts` | 第1次（未见同根复现） |
| K007 | 未载 | 审查拦下 · 协调7 | 新增参与者未反映在会话成员与成员版本。 | 消息与事务 | 来信扩充成员时同步记录成员版本。 `packages/domains/conversations/src/members.ts:6` | 中高 | 已修并进主线 | `packages/domains/conversations/test/mailbox/mailbox.test.ts` | 第1次（未见同根复现） |
| K012 | 未载 | 审查拦下 · 协调12 | 打开轮次只知道 SDK 版本，定位不到实际 CLI。 | 读写投影与控制入口 | 厂商初始化上报的实际程序版本单独入轮次证据。 `packages/driver-claude/src/capabilities.ts:52` | 一般 | 已修并进主线 | `packages/driver-claude/test/control/control.test.ts` | 第1次（未见同根复现） |
| K018 | 未载 | 审查拦下 · 协调18 | 未开过轮的 Worker 看不到收回所需的在岗代次。 | 读写投影与控制入口 | 查询未带已经存在的代次。 `apps/engine/src/execution/placement.ts:93` | 中高 | 已修并进主线 | `apps/engine/test/mailbox/public-visibility.slice.test.ts` | 第1次（未见同根复现） |
| K025 | 未载 | 审查拦下 · 协调13、25 | 子项、换模型时按主循环读用量会漏记。 | 厂商协议 | 终态没有优先采用厂商按模型给的累计数。 `packages/driver-claude/src/events.ts:71`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K027 | 未载 | 审查拦下 · 协调27 | 重开聊天后不能按轮看动作、沿原文纠偏或找回插话回执。 | 读写投影与控制入口 | 原快照只列消息，不关联轮内行动与来源。老板后在协调102/104指出同一缺口。 `packages/sqlite-store/src/role-activity-read.ts:223` | 中高 | 已修并进主线 | `apps/engine/test/reads/round-history.test.ts` | 第1次（未见同根复现） |
| K031 | 未载 | 审查拦下 · 协调31、70① | 代理真正采用的未确认字节数不在身份报告里。 | 读写投影与控制入口 | 身份报告在挑战时读取代理实际未确认字节。 `apps/tree-proxy/src/control.rs:273` | 一般 | 已修并进主线 | `apps/tree-proxy/src/control.rs` | 第1次（未见同根复现） |
| K032 | 未载 | 审查拦下 · 协调32 | 两处实现树代理的身份挑战，协议变化需改两遍。 | 模块耦合 | 启动时另写控制端点的收发，审查要求共用挑战函数。 `apps/supervisor/src/start-tree.ts:37`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K033 | 未载 | 审查拦下 · 协调33 | 逐项授权逐项冻结却被一条标量版本比较一起拒绝。 | 授权与身份 | 标量与逐项授权混用。 `packages/domains/privacy/src/injection.ts:36` | 中高 | 已修并进主线 | `packages/domains/privacy/test/injection/injection.test.ts` | 第1次（未见同根复现） |
| K034 | 未载 | 审查拦下 · 协调34 | 撤回未发送的预算许可有两份账本写法。 | 模块耦合 | 撤回与驱动拒绝归到同一许可释放函数。 `packages/domains/budget/src/reserve.ts:266`、`apps/engine/src/execution/intervene.ts:76` | 中高 | 已修并进主线 | `packages/command-runtime/test/budget/accounts.test.ts` | 第1次（未见同根复现） |
| K035 | 未载 | 审查拦下 · 协调35 | 查一封信或一次打断需要扫描历史数据。 | 性能与资源 | 缺少从命令号到原信的读取路径。 `apps/engine/src/runtime/final-collection.ts:22` | 一般 | 已修并进主线 | `packages/sqlite-store/test/fix-mailread/mail-read.test.ts` | 第1次（未见同根复现） |
| K036 | 未载 | 审查拦下 · 协调36 | 驱动宿主若直接读取分模型用量差，就需越过公开层依赖预算领域。 | 模块耦合 | 纯值算法的原位置造成逆向依赖，后移到契约公开出口。 `packages/domains/budget/src/settle.ts:16` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K037 | 未载 | 审查拦下 · 协调37 | 工作树领域直接依赖组织与派单的内部表。 | 模块耦合 | 树领域只读本域的工作树行，组织及派单由调用侧核验。 `packages/domains/workspaces/src/trees.ts:18` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K039 | 未载 | 审查拦下 · 协调39 | 插话批次与原轮各报终态时会提前结束原轮。 | 厂商协议 | 原宿主的流翻译和控制回执分开维护同一检查点。 `packages/driver-claude/src/control.ts:75`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K040 | 未载 | 审查拦下 · 协调40 | 候选守护无法启动时冷启动无路回上一健康版。 | 等待与恢复 | 固定启动器曾只跟随 current 指针。 `apps/supervisor/native/launcher.c:220`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K042 | 未载 | 审查拦下 · 协调42 | 引擎和守护各自拼库路径。 | 模块耦合 | 两端均从平台布局取库路径。 `apps/engine/src/server.ts:251`、`apps/supervisor/src/runtime/select.ts:121` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K044 | 未载 | 审查拦下 · 协调44 | 同一原生模块在编译和打包两处安装。 | 模块耦合 | 签名材料和本人模块的组装步骤重复。 `scripts/package-macos.mjs:17`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K045 | 未载 | 审查拦下 · 协调45 | 自签程序换版本有取不到原本人控制密钥的风险。 | 授权与身份 | 当时正式行为仍待验证，只能定位到安装登记与签名身份的边界。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/Services.swift:76`（历史疑点，原实验结论未随摘要保存）（原文缺失，定位到当前职责）（F07 复核：历史原件与自签换版持钥实执回执缺失） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K048a | 未载 | 审查拦下 · 协调48、70② | 重启后原来待送的信要等另一条新命令才动。 | 等待与恢复 | 懒启写者没有按持久唤醒意图恢复。 `apps/engine/src/server.ts:243`（早期原文缺失；F05 `ea29b4d` 已按持久唤醒与开轮行实现并证明重开恢复，`round-admission.ts`） | 高 | 已修并进主线 | `apps/engine/test/rounds/open-recovery.test.ts` | 第1次（未见同根复现） |
| K048b | 未载 | 审查拦下 · 协调48、70②③ | 原树按旧进程 PID 认客户端，换代后接不回。 | 授权与身份 | 连接者身份未区分进程生存期和写者交接。 `apps/tree-proxy/src/control.rs:46`（原文缺失，定位到当前职责）（F07 复核：控制端代次字段可见，缺历史同 PID 切换原请求与实得） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K049 | 未载 | 审查拦下 · 协调49 | 只有尾段时归档方无法辨别是否已封段。 | 读写投影与控制入口 | 已封区间与缺口从同一个加锁快照取得。 `apps/tree-proxy/src/spool.rs:824` | 一般 | 已修并进主线 | `apps/tree-proxy/src/spool.rs` | 第1次（未见同根复现） |
| K053 | 未载 | 审查拦下 · 协调53 | 守护已决定退版，迟到的旧激活仍能提交。 | 版本与契约兼容 | 持久选择与退回决定没有在写者排序点交接。 `apps/supervisor/src/runtime/rollback.ts:141`（原文缺失，定位到当前职责）。F06 已只读核对 `rollback.ts:141` 与 `handoff-cuts.test.ts`（早期触发原文仍缺，且跨版本交接层正交 `del3` 删除） | 很高 | 不确定 | 无 | 第1次（未见同根复现） |
| K055 | 未载 | 审查拦下 · 协调55 | 纠正、消息和派单来源号会混淆。 | 读写投影与控制入口 | 读侧仅按一个通用原因号猜对象。 `packages/contracts/schema/base.json:388`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K056 | 未载 | 审查拦下 · 协调56 | 许可已消费、报告待核对时老板和岗位都无法再前进。 | 等待与恢复 | 原轮没有按原号核对或显式放弃的入口。 `apps/engine/src/execution/reconnect-actions.ts:37`（早期原文缺失；F05 `ea29b4d` 已在 `round-admission.ts`/`reconnect-actions.ts` 实现原号核对与显式放弃出口） | 高 | 已修并进主线 | `apps/engine/test/rounds/open-recovery.test.ts`、`apps/engine/test/remote/peer-open.test.ts`、`apps/engine/test/rounds/host-exit.test.ts` | 第1次（未见同根复现） |
| K057 | 未载 | 审查拦下 · 协调57 | 读信、写线程收发、暂停判定在入口各写一套。 | 模块耦合 | 入口编排重复已有模块逻辑。 `apps/engine/src/server.ts:83`（早期原文缺失；F01 `e8a1140` 已拆开 `server.ts`/`world-runtime.ts`/`mail-routes.ts`/`round-admission.ts`/`round-preparation.ts`） | 架构警报 | 已修并进主线 | `apps/engine/test/runtime/world-runtime.slice.test.ts`、`apps/engine/test/remote/round-recovery.test.ts` | 第1次（未见同根复现） |
| K062 | 未载 | 审查拦下 · 协调62 | 宿主退出导致原 CLI 一起被收，无法在原树接回。 | 厂商协议 | 当时树代理绑定宿主的生存期。 `apps/tree-proxy/src/main.rs:236`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K066 | 未载 | 审查拦下 · 协调66 | 轮末回复会反复唤醒双方。 | 消息与事务 | 最终答复错误地产生待唤醒。协调68定为仅补读，显式来信才唤醒。 `apps/engine/src/execution/ingest.ts:140` | 高 | 已修并进主线 | `apps/engine/test/mailbox/terminal-reply.test.ts` | 第1次（未见同根复现） |
| K069 | 未载 | 审查拦下 · 协调69 | 单聊里待补读的轮末回复被显示为已排队。 | 读写投影与控制入口 | 成员数被用作正在投递的判断。 `packages/domains/conversations/src/delivery.ts:15` | 一般 | 已修并进主线 | `apps/engine/test/mailbox/terminal-reply.test.ts` | 第1次（未见同根复现） |
| K070 | 未载 | 审查拦下 · 协调70 | 验收定位不到树实际开的文件句柄软限。 | 读写投影与控制入口 | 代理从系统读取并核对文件描述符软限，在身份挑战中回报实际值。 `apps/tree-proxy/src/platform.rs:137`、`apps/tree-proxy/src/control.rs:272` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K072 | 未载 | 审查拦下 · 协调72 | 工具进行期间不能把老板插话交给原轮。 | 等待与恢复 | 任意挂起工具都使控制处理提前返回。 `apps/engine/src/execution/round-control.ts:139` | 高 | 已修并进主线 | `apps/engine/test/rounds/interrupt.test.ts` | 第1次（未见同根复现） |
| K077 | 未载 | 审查拦下 · 协调77 | 符合契约的控制端号被引擎拒绝。 | 版本与契约兼容 | 共享区按 UUID 固定长度编排，持钥程序产生较长的号。 `apps/engine/src/runtime/owner-control.ts:37` | 中高 | 已修并进主线 | `apps/engine/test/owner/owner-registration.slice.test.ts` | 第1次（未见同根复现） |
| K078 | 未载 | 审查拦下 · 协调78 | 开发桌面和原生模块有时选中不同实例。 | 平台与安装 | 两端各按 HOME 或显式实例根寻址，见90、91。 `packages/system-integrations/native/macos/owner/owner-proof.mm:27` | 中高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner-proof-dev.slice.test.ts` | 第1次（未见同根复现） |
| K079 | 未载 | 审查拦下 · 协调79 | 兼容探针给写者发送旧形状的激活证据。 | 版本与契约兼容 | 激活门面变化没有更新混跑探针。 `fixtures/upgrades/probe-writer.mjs:1` | 中高 | 已修并进主线 | 原 `scripts/test-compat.mjs` 已随 del2（`573bb36`「发布前不分新旧版本」）删除 | 第1次（未见同根复现） |
| K080 | 未载 | 审查拦下 · 协调62、73、80（其中厂商收束是实测能力边界） | 强杀宿主接回后不能续答原批准，清理旧树还可能漏子进程。 | 授权与身份 | 真实 CLI 在重新初始化时已关闭原调用，应按未确认收束。证实自己持有原树后回收。 `packages/driver-claude/src/reattach.ts:38`（原文缺失，定位到当前职责）（F07 复核：缺当时强杀及原 CLI 批准独立记录） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K082a | 未载 | 审查拦下 · 协调82 | 受管合并卡缺实际覆盖证据。 | 读写投影与控制入口 | 原来只有推送被登记为受管路径。 `packages/system-integrations/src/git/managed-tools.ts:109`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K082b | 未载 | 审查拦下 · 协调82 | 实例套接字刚出现，首命令却报宿主离线。 | 等待与恢复 | 监听可用早于写者交接完成。 `apps/supervisor/src/start.ts:195`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K082c | 未载 | 审查拦下 · 协调82 | 受管 gh 交给原调用的是回执对象，命令输出丢失。 | 厂商协议 | 包装器把 RawDesk 回执替换了原生输出。 `packages/system-integrations/src/git/managed-tools.ts:640`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K082d | 未载 | 审查拦下 · 协调82 | 读审批卡频繁启动外部查询。 | 性能与资源 | 查看一次就重新读取观察结果。 `apps/engine/src/execution/approval-commands.ts:76`（原文缺失，定位到当前职责）。F11 核对 `observeInvocation` 在同 `pinBase` 复用 10s 观测，缺原现场重复查询次数证据 | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K083 | 未载 | 审查拦下 · 协调83 | 桌面把原生模块版本不兼容统报为无权。 | 读写投影与控制入口 | 闭源桌面覆盖了原命令错误。当前仓只能核对原生错误边界。 `packages/system-integrations/src/darwin/owner-port.ts:8`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K085 | 未载 | 审查拦下 · 协调85 | 守护环境的默认可执行路径不足以构建更新。 | 平台与安装 | 更新器依赖启动者提供工具路径，而服务启动环境不同。 `packages/system-integrations/native/macos/updater/Sources/RawDeskUpdater/main.swift:409`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K086 | 未载 | 审查拦下 · 协调86 | GitHub 不可用却显示本机后台离线。 | 读写投影与控制入口 | 外部服务错误在审批边界被重写。 `apps/engine/src/execution/approval-commands.ts:106`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K088 | 未载 | 审查拦下 · 协调88 | 正式实例源码路径含空格时原生模块编译失败。 | 平台与安装 | node-gyp 参数未保持路径边界。 `scripts/package-macos.mjs:71` | 高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner-proof-spaces.mjs` | 第1次（未见同根复现） |
| K089a | 未载 | 审查拦下 · 协调89 | 候选构建失败后重复构建或老板不知道卡在哪。 | 等待与恢复 | 没有按更新号持久化失败终态。 `apps/supervisor/src/runtime/launcher.ts:87`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K089b | 未载 | 审查拦下 · 协调89 | 合到功能分支也可能触发自更新。 | 消息与事务 | 受管合并未与默认分支身份绑定。 `packages/system-integrations/src/git/merge.ts:106`（原文缺失，定位到当前职责）（F07 复核：缺历史分支触发自更新证据） | 很高 | 不确定 | 无 | 第1次（未见同根复现） |
| K090 | 未载 | 审查拦下 · 协调90 | 首装后守护不会自动启动。 | 平台与安装 | 启动器落位、注册与服务环境没有接入首装。 `packages/system-integrations/native/macos/key-agent/install.sh:169`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K091a | 未载 | 审查拦下 · 协调91 | 开发实例停止时可能半停或遗留宿主。 | 等待与恢复 | 停止与在途启动、树库存回收顺序不完整。 `apps/supervisor/src/dev-instance.ts:84`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K091b | 未载 | 审查拦下 · 协调91 | 首装可能未检查目标就开始修改，维护也漏建辅助程序。 | 授权与身份 | 预检、登记和维护没有同一实例入口顺序。 `packages/system-integrations/native/macos/key-agent/install.sh:94`（原文缺失，定位到当前职责）（F07 复核：缺历史首装与重跑记录） | 很高 | 不确定 | 无 | 第1次（未见同根复现） |
| K091c | 未载 | 审查拦下 · 协调91 | 悬空链接或缺 bin 时服务安装失败。 | 平台与安装 | 启动工具类型、目录准备和链接处理缺项。 `apps/supervisor/src/launchd.ts:70`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K092 | 未载 | 审查拦下 · 协调92 | 宿主变慢时公开打断也被堵住，老板读不到原树回执。 | 等待与恢复 | 控制经相同数据管道，独立控制与持久回执未接上。 `apps/engine/src/execution/round-control.ts:92`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K093 | 未载 | 审查拦下 · 协调93 | 打断会令 Claude 整个退出且没有轮末回报。 | 厂商协议 | 进程组信号取代了原调用的厂商控制帧。 `apps/tree-proxy/src/control.rs:290`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K094 | 未载 | 审查拦下 · 协调94 | 开发实例选中文目录时 Swift 首装失败。 | 平台与安装 | 工具链临时目录跟随自选实例根。 `packages/system-integrations/native/macos/key-agent/install.sh:22`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K095 | 未载 | 审查拦下 · 协调95 | 宿主写管道时一直占着连接槽，资源统计还重复采样。 | 性能与资源 | 写操作和连接锁的生存期耦合。 `apps/tree-proxy/src/control.rs:133`（原文缺失，定位到当前职责）。F11 核对 `control.rs` 分片未完成不占 stdin 锁、执行 action 仍持连接槽读锁，缺正常负载阻塞实测证据 | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K096a | 未载 | 审查拦下 · 协调96 | PID 被复用后实例永久停不掉。 | 等待与恢复 | 把历史进程号当成当前仍持有的进程身份。 `apps/supervisor/src/dev-instance.ts:37`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K096b | 未载 | 审查拦下 · 协调96 | 停止服务时仍能启动代理，进程在实例退出后留下。 | 等待与恢复 | 先盘点再等待正在启动的服务退出。 `apps/supervisor/src/dev-instance.ts:381`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K103 | 未载 | 审查拦下 · 协调103 | 旧处理器接纳上层新增范围参数却仍按旧业务写入。 | 版本与契约兼容 | 发信、派单等路径未识别或拒绝新增语义。 `packages/command-runtime/src/assignment-commands.ts:50` | 很高 | 已修并进主线 | `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts` | 第1次（未见同根复现） |
| K106a | 未载 | 审查拦下 · 协调106 | 同世界岗位被禁止查非直属岗位的活动、原始记录。 | 授权与身份 | 新增查看者层级限制与产品可见性冲突。 `packages/sqlite-store/src/role-activity-read.ts:75` | 中高 | 已修并进主线 | `apps/engine/test/reads/round-history.test.ts` | 第1次（未见同根复现） |
| K106b | 未载 | 审查拦下 · 协调106 | 没有发生的行动显示成厂商未提供。 | 读写投影与控制入口 | 投影没有区分事件缺席与能力未知。 `apps/engine/src/execution/round-activity.ts:114` | 一般 | 已修并进主线 | `apps/engine/test/reads/round-history.test.ts` | 第1次（未见同根复现） |
| K108 | 未载 | 审查拦下 · 协调108 | 安装 Skill 的证明只放外部脚本，默认合入没有运行。 | 测试与门槛 | 无仓内测试节点。 `apps/engine/test/organization/skills.test.ts:141` | 一般 | 已修并进主线 | `apps/engine/test/organization/skills.test.ts` | 证明只交外部脚本 · 第1次 |
| K109 | 未载 | 审查拦下 · 协调109 | 分享已不存在的安装目录返回错误类型不对。 | 读写投影与控制入口 | 把外部文件缺失当作内部编号不存在。 当前安装端口见 `apps/engine/test/organization/skills.test.ts:1`，摘要未记修点 | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K110 | 未载 | 审查拦下 · 协调110 | 业务没设定时提示缺岗位设定。 | 读写投影与控制入口 | 闭源展示复用岗位空状态。 闭源显示组件。本开源树没有原行 | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K111 | 未载 | 审查拦下 · 协调111 | 首次写空关系也显示为有变更。 | 读写投影与控制入口 | 空差异的通知文案未区分初始与修改。 `packages/command-runtime/src/organization-commands.ts:118`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K112 | 未载 | 审查拦下 · 协调112 | 宿主被要求回报自己拿不到的子代理号。 | 厂商协议 | 把引擎分配的 ID 与厂商父任务号混用。 `apps/engine/src/execution/subagent-reports.ts:294` | 中高 | 已修并进主线 | `apps/engine/test/rounds/subagent-reports.test.ts` | 第1次（未见同根复现） |
| K113 | 未载 | 审查拦下 · 协调113 | 子项无父字段既像直接属于轮，又像厂商没报。 | 读写投影与控制入口 | 报告缺少可表达缺失依据的来源。 `apps/engine/src/execution/subagent-reports.ts:294`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K121 | 未载 | 审查拦下 · 协调121 | 跨包依赖规则的负例可能空过。 | 测试与门槛 | 断言针对未解析的模块而非真实工作区解析结果。 `scripts/dependency-boundaries.test.mjs:9` | 一般 | 已修并进主线 | `scripts/dependency-boundaries.test.mjs` | 第1次（未见同根复现） |
| K124 | 未载 | 审查拦下 · 协调124 | 系统消息在桌面被画成名叫 approvals 或 runtime 的岗位。 | 读写投影与控制入口 | 桌面把系统发信人当普通岗位，本仓仅保留来源字段。 `packages/contracts/schema/base.json:422`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |

### 12 月 4 日

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| K180a | 2026-12-04 | 审查拦下 · 协调180 | released 尝试可跳过同一会话的恢复核对。 | 授权与身份 | 按尝试状态推断身份，未核原会话。 `apps/engine/src/execution/account-recovery.ts:330` | 很高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K180b | 2026-12-04 | 审查拦下 · 协调180 | 结束或待交接的尝试没有恢复去向。 | 等待与恢复 | 交接终态和登录恢复各自决定岗位可否重新开轮。 `apps/engine/src/execution/account-recovery.ts:211` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K180c | 2026-12-04 | 审查拦下 · 协调180 | 重连补送账号状态缺少树的原会话认证。 | 授权与身份 | 滞留回报未经原树证据关联。 `apps/engine/src/execution/account-recovery.ts:122` | 很高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K180d | 2026-12-04 | 审查拦下 · 协调180 | 较弱/未知观测覆盖可用余额或正在生效的 429。 | 岗位任命与登录 | 没有按来源和时间合并官方状态。 `packages/domains/occupancy/src/account-status.ts:27` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 同一登录观测覆盖较新额度 · 第1次 |
| K180e | 2026-12-04 | 审查拦下 · 协调180 | 登录失效探测结果被丢掉。 | 岗位任命与登录 | 恢复接收条件只看正常在途而排除失败轮。 `apps/engine/src/execution/account-recovery.ts:179` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K181 | 2026-12-04 | 审查拦下 · 协调181 | 盲评查询会露出被隐藏子项的请求号。 | 授权与身份 | 主活动过滤未同时应用到请求视图。 `packages/sqlite-store/src/role-activity-read.ts:54` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K182 | 2026-12-04 | 审查拦下 · 协调182 | 重放旧 429 会复活旧窗口、倒退时间或解开未到期冷却。 | 岗位任命与登录 | 合并条件未单调对待重复/同毫秒观测。 `packages/domains/occupancy/src/account-status.ts:22` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 同一登录观测覆盖较新额度 · 第2次 |
| K183 | 2026-12-04 | 审查拦下 · 协调183 | 兼容测试能留下模拟代理进程。 | 测试与门槛 | 测试结束没有按身份回收后台进程。 `scripts/test-compat.mjs:168` | 一般 | 已修并进主线 | 原 `scripts/test-compat.mjs` 已随 del2（`573bb36`）删除；回收验证保留于 `apps/supervisor/test/stage-2/task-wire/teardown-proof.mjs` | 夹具结束未按本次进程树回收 · 第1次 |
| K185 | 2026-12-04 | 审查拦下 · 协调185 | 群聊未被点名者也会被叫醒。 | 消息与事务 | 轮界把群成员资格当作唤醒条件。 `packages/domains/conversations/src/members.ts:59` | 高 | 已修并进主线 | `apps/engine/test/mailbox/group-mail.test.ts` | 第1次（未见同根复现） |
| K185b | 2026-12-04 | 审查拦下 · 协调185 | 驱动能力变动需要在守护端改按厂商名分派的代码。 | 模块耦合 | 守护另写厂商条件，驱动声明没有贯穿调用者。协调190再次要求撤掉。 `apps/supervisor/src/driver-declaration.ts:35` | 架构警报 | 已修并进主线 | `apps/driver-host/test/stage-3/fxa/declaration.test.ts` | 厂商选择写在宿主而非驱动声明 · 第1次 |
| K187a | 2026-12-04 | 审查拦下 · 协调187 | 已被取代的轮界还出现在当前状态里。 | 读写投影与控制入口 | 只读列表未过滤失效记录。 `apps/engine/src/execution/version-schedule.ts:64` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 第1次（未见同根复现） |
| K187b | 2026-12-04 | 审查拦下 · 协调187 | 暂时没有 Agent 观察记录即被判退出。 | 等待与恢复 | 把证据缺失当作原进程已退出。 `apps/supervisor/src/runtime/session-version.ts:165` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 第1次（未见同根复现） |
| K188a | 2026-12-04 | 审查拦下 · 协调188 | 同一岗位在两组时不能为这次派单选组。 | 读写投影与控制入口 | 派单与轮冻结输入无法带组引用。 `packages/command-runtime/src/assignment-commands.ts:213` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K188b | 2026-12-04 | 审查拦下 · 协调188 | 正式 Codex/agy 启动没有可信容量读数。 | 性能与资源 | 宿主预留缺实测初始值和按版本持久化的观测。 `apps/supervisor/src/host-capacity.ts:38` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K189 | 2026-12-04 | 审查拦下 · 协调189 | 打断活轮导致写者死锁。 | 等待与恢复 | 控制处理在同一串行写线程里又等写者。 `apps/engine/src/execution/round-control.ts:92` | 高 | 已修并进主线 | `apps/engine/test/rounds/interrupt.test.ts` | 第1次（未见同根复现） |
| K190a | 2026-12-04 | 审查拦下 · 协调190 | 普通信不带工作组也被拒绝。 | 消息与事务 | 把派单的组选择规则用到所有发信。 `packages/command-runtime/src/assignment-commands.ts:213` | 中高 | 已修并进主线 | `apps/engine/test/mailbox/group-mail.test.ts` | 第1次（未见同根复现） |
| K190b | 2026-12-04 | 审查拦下 · 协调190 | 清单外工具回调也可能等待批准。 | 授权与身份 | 把已知回调类型当作老板清单命中。 `apps/engine/src/execution/approval-commands.ts:112` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K190c | 2026-12-04 | 审查拦下 · 协调190 | 不能采样时干扰开轮。 | 性能与资源 | 把未测容量当作错误终态。 `apps/supervisor/src/host-capacity.ts:130` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K195a | 2026-12-04 | 审查拦下 · 协调195 | Codex/agy 打断后开轮信永久待核。 | 等待与恢复 | 开轮输入仅在 completed 补消费，真实打断返回 interrupted/cancelled。 `apps/driver-host/src/vendor-adapter.ts:119` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-wakeups.slice.test.ts` | 第1次（未见同根复现） |
| K195b | 2026-12-04 | 审查拦下 · 协调195 | 模拟厂商让上述打断故障通过。 | 测试与门槛 | 夹具把实际 interrupted/cancelled 写成 completed。 `apps/supervisor/test/support/wire-vendor.cjs:161` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-wakeups.slice.test.ts` | 第1次（未见同根复现） |
| K195c | 2026-12-04 | 审查拦下 · 协调195 | 任一同世界的树在启停，其他岗位都被误停 60 秒。 | 等待与恢复 | 守护把个别树尚未核实当成世界整体不可用。 `apps/supervisor/src/wake-host.ts:36` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K195d | 2026-12-04 | 审查拦下 · 协调195 | 进程已退、守护重启、常驻子进程或开轮失败后岗位等不到释放。 | 等待与恢复 | 只有原宿主能生成释放文件，证据提供者消失后判定仍 blocked。 `apps/engine/src/execution/prepare-round.ts:83` | 高 | 已修并进主线 | `apps/engine/test/rounds/wait-boundary.test.ts` | 第1次（未见同根复现） |
| K195e | 2026-12-04 | 审查拦下 · 协调195 | 子项审批已经结清但后台占用永不结束。 | 等待与恢复 | 生产回执分支没调用关闭原子项权限/重排调度。 `apps/engine/src/execution/subagent-reports.ts:155` | 高 | 已修并进主线 | `apps/engine/test/rounds/subagent-reports.test.ts` | 第1次（未见同根复现） |
| K195f | 2026-12-04 | 审查拦下 · 协调195 | 来源轮询在任命缺失或被撤时仍可能沿旧档取凭据。 | 授权与身份 | 来源取凭据的回退没严格限定显式或合法遗留状态，也未只认自有字段。 `apps/engine/src/execution/schedule.ts:206` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K195g | 2026-12-04 | 审查拦下 · 协调195 | 事件来源停用再启用后要等待下次轮询。 | 等待与恢复 | 内存中的待查键没含登记版本。 `apps/engine/src/execution/schedule.ts:187` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K195h | 2026-12-04 | 审查拦下 · 协调195 | 来源轮询的授权和未授权两支未入定向联测。 | 测试与门槛 | 证明没有走真实凭据注入和缺授权返回。 `apps/engine/src/execution/schedule.ts:205` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K197a | 2026-12-04 | 审查拦下 · 协调197 | 重复答复的去重断言能在处理前通过。 | 测试与门槛 | 未等处理水位越过本次答复。 `apps/cli/test/wakeups/wakeups.slice.test.ts:159` | 一般 | 已修并进主线 | `apps/cli/test/wakeups/wakeups.slice.test.ts` | 第1次（未见同根复现） |
| K197b | 2026-12-04 | 审查拦下 · 协调197 | 已到期发生项可能空等 60 秒。 | 等待与恢复 | 一次扫描内用了两个时间，下一次唤醒又没含待派发生项。 `apps/engine/src/execution/schedule.ts:180` | 高 | 已修并进主线 | `apps/engine/test/wakeups/recurrence.test.ts` | 第1次（未见同根复现） |
| K197c | 2026-12-04 | 审查拦下 · 协调197 | 日程公开证明没有走活跃岗位实际使用的 CLI 入口。 | 测试与门槛 | 夹具用测试调用绕过岗位会话。 `apps/cli/test/wakeups/wakeups.slice.test.ts:151` | 中高 | 已修并进主线 | `apps/cli/test/wakeups/wakeups.slice.test.ts` | 第1次（未见同根复现） |
| K197d | 2026-12-04 | 审查拦下 · 协调197 | 来源用例拆场时引擎仍在使用已关闭的分派器。 | 测试与门槛 | 关闭顺序没等引擎退出，早期异常还会跳过临时根清理。 `apps/cli/test/wakeups/wakeups.slice.test.ts:269` | 一般 | 已修并进主线 | `apps/cli/test/wakeups/wakeups.slice.test.ts` | 第1次（未见同根复现） |
| K199a | 2026-12-04 | 审查拦下 · 协调199 | 热复用 Claude 的下一轮配额回报可能归错会话。 | 厂商协议 | 原轮身份登记晚于首个厂商事件。 `apps/driver-host/src/claude-host.ts:249` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| K199b | 2026-12-04 | 审查拦下 · 协调199 | 守护看不到真实默认登录，树退出后该登录也无法复查。 | 岗位任命与登录 | 冷探测用宿主裁剪环境且依赖已退的原树。 `apps/supervisor/src/account-probe.ts:17` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| K199c | 2026-12-04 | 审查拦下 · 协调199 | 首轮即停派后有效官方身份和余额不入账。 | 岗位任命与登录 | 只接纳仍处于正常运行的采样。 `apps/engine/src/execution/account-recovery.ts:122` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K199d | 2026-12-04 | 审查拦下 · 协调199 | 同一登记重放无故升版。 | 消息与事务 | 处理器在缺证据的请求里自行补证据。 `packages/command-runtime/src/account-commands.ts:19` | 中高 | 已修并进主线 | `apps/engine/test/agents/accounts.test.ts` | 第1次（未见同根复现） |
| K199e | 2026-12-04 | 审查拦下 · 协调199 | 恢复状态读口未正确校验岗位归属与可见性。 | 授权与身份 | blockers、待唤醒号绕过既有视图判定。 `apps/engine/src/execution/account-recovery.ts:426` | 中高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K199f | 2026-12-04 | 审查拦下 · 协调199 | credits 重复、过期余额或默认模型容量被错显。 | 读写投影与控制入口 | 不同厂商采样未按观测事实归一。 `apps/engine/src/execution/account-recovery.ts:179` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K199g | 2026-12-04 | 审查拦下 · 协调199 | 登录恢复的五条开轮、采样和重试交界没有端到端断言。 | 测试与门槛 | 局部夹具没有走原树退出、首轮失败等公开路径。 `apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts:5` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| K199h | 2026-12-04 | 审查拦下 · 协调199 | Codex 已核实身份、agy 已给官方用量，停派仍可能没有恢复依据。 | 岗位任命与登录 | 只读探测的已认证证据与无开轮的额度证据漏接恢复路径。 `apps/engine/src/execution/account-recovery.ts:332` | 高 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K200 | 2026-12-04 | 审查拦下 · 协调200 | 健康 agy 有待收信时仍显示正在复查。 | 读写投影与控制入口 | 要求不支持身份锚定的驱动也存在锚点。 `apps/engine/src/execution/account-recovery.ts:433` | 一般 | 已修并进主线 | `apps/engine/test/agents/account-recovery.test.ts` | 第1次（未见同根复现） |
| K201a | 2026-12-04 | 审查拦下 · 协调201 | 升级后引擎接回原树遇连接代次冲突。 | 版本与契约兼容 | 守护只读探测也推进 MCP 代次，宽松代理桩没模拟此行为。 `apps/tree-proxy/src/mcp.rs:378` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-versions.slice.test.ts` | 第1次（未见同根复现） |
| K201b | 2026-12-04 | 审查拦下 · 协调201 | 轮界预热接班错误地拒绝原轮或未携带接班输入。 | 版本与契约兼容 | 把可变设置当作原会话不可变身份。 `apps/driver-host/src/vendor-session.ts:257` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-version-bindings.slice.test.ts` | 第1次（未见同根复现） |
| K201c | 2026-12-04 | 审查拦下 · 协调201 | 恢复时凭据全拒或已撤销凭据仍可能进入预热。 | 授权与身份 | 拿已 idle 的旧尝试当活动授权，未按冻结版本核实当前授权。 `apps/engine/src/execution/boundary-credentials.ts:63` | 很高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-version-bindings.slice.test.ts` | 第1次（未见同根复现） |
| K201d | 2026-12-04 | 审查拦下 · 协调201 | 候选宿主未登记或失败后不释放槽位。 | 等待与恢复 | 启动分配与 wake-host 生命周期不相配。 `apps/supervisor/src/wake-host.ts:32` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K201e | 2026-12-04 | 审查拦下 · 协调201 | 只有待等待记录就能登记空闲换版意图。 | 等待与恢复 | 没有核实实际可释放轮界。 `apps/engine/src/execution/version-schedule.ts:77` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 第1次（未见同根复现） |
| K201f | 2026-12-04 | 审查拦下 · 协调201 | 读换版状态时可能显示盲评隐藏的排队输入或审批。 | 授权与身份 | 换版投影没有沿用原稿/回执的读权。 `apps/engine/src/execution/version-schedule.ts:17` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K201g | 2026-12-04 | 审查拦下 · 协调201 | 宿主分派没有跟随所选版本根。 | 平台与安装 | 分派过程未完整传递候选的程序来源。 `apps/supervisor/src/host-dispatch.ts:86` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K201h | 2026-12-04 | 审查拦下 · 协调201 | 同一更新中的其他事实可能被开轮分支误用。 | 消息与事务 | 开轮读取事实时缺少事实种类筛选。 `apps/engine/src/execution/round-boundary.ts:70` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K201i | 2026-12-04 | 审查拦下 · 协调201 | agy 单停可能对不上目标，停子项取证键范围也不够。 | 厂商协议 | 厂商控制选择与原子项及宿主证据没有精确关联。 `packages/driver-agy/src/acp.ts:136` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K201j | 2026-12-04 | 审查拦下 · 协调201 | 换版夹具接受生产树代理会拒绝的连接代次。 | 测试与门槛 | 模拟控制端没有真实代理的代次校验，不能证明换版后可以开轮。 `apps/supervisor/test/mailbox/mailbox-proof.ts:326` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-versions.slice.test.ts` | 第1次（未见同根复现） |
| K202a | 2026-12-04 | 审查拦下 · 协调202 | 替换 carry 预热树时会要求恢复一个零轮会话。 | 版本与契约兼容 | 沿用了还无厂商会话证据的预热身份。 `apps/engine/src/execution/prepare-round.ts:149` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-versions.slice.test.ts` | 第1次（未见同根复现） |
| K202b | 2026-12-04 | 审查拦下 · 协调202 | 旧摘要升级叠加替换时首轮缺版本投影。 | 读写投影与控制入口 | 新树复用旧版本信息的条件过窄。 `apps/engine/src/execution/version-schedule.ts:106` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203a | 2026-12-04 | 审查拦下 · 协调203 | 计划回收时杀掉原 CLI，下一轮不能正常继续。 | 版本与契约兼容 | 同引擎换宿主走了换引擎的交接路径。 `apps/supervisor/src/host-recycle.ts:39` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-recycle.slice.test.ts` | 第1次（未见同根复现） |
| K203b | 2026-12-04 | 审查拦下 · 协调203 | 排空目标可在接受迁移期间被继续分配，超过实测容量。 | 性能与资源 | 迁移中的计数未纳入分配。 `apps/supervisor/src/host-pool.ts:347` | 高 | 已修并进主线 | `apps/supervisor/test/capacity/allocation.test.ts` | 第1次（未见同根复现） |
| K203c | 2026-12-04 | 审查拦下 · 协调203 | 用 env node 启动的 CLI 无法探版本，容量回退错误。 | 平台与安装 | 探测子进程缺最小工具路径。 `apps/supervisor/src/host-capacity.ts:23` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203d | 2026-12-04 | 审查拦下 · 协调203 | 跨树恢复时丢掉 Codex 原用量基准。 | 消息与事务 | 原检查点里的累计表没有按线程继承。 `apps/driver-host/src/vendor-session.ts:56` | 很高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-version-bindings.slice.test.ts` | 第1次（未见同根复现） |
| K203e | 2026-12-04 | 审查拦下 · 协调203 | 重连失败会留下端点或 publishing 标记。 | 等待与恢复 | 候选恢复失败的资源收尾不完整。 `apps/driver-host/src/claude-host.ts:105` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203f | 2026-12-04 | 审查拦下 · 协调203 | 共享宿主断开时转发监听可能被保留。 | 等待与恢复 | 接手/断线的订阅解绑与转发不完整。 `apps/driver-host/src/shared-host.ts:24` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203g | 2026-12-04 | 审查拦下 · 协调203 | 宿主重接和跨宿主采样曾只在仓外有证明。 | 测试与门槛 | 实际生产交界没有仓内固定回归。 `apps/supervisor/src/host-capacity.ts:141` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203h | 2026-12-04 | 审查拦下 · 协调203 | SDK 容量数据发布失败会留下空文件。 | 测试与门槛 | 写失败和发布不是一次完整结果。 `apps/driver-host/test/capacity/sdk-capacity.ts:346` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K203i | 2026-12-04 | 审查拦下 · 协调203 | Claude 驱动版本有多处定义，升级时可能不一致。 | 模块耦合 | 宿主和驱动各持一份版本。 `packages/driver-claude/src/sdk.ts:16` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K204a | 2026-12-04 | 审查拦下 · 协调204 | Claude 连接代次已升到 2 后，回收必然找不到检查点。 | 版本与契约兼容 | 接手按初始代次 1 取检查点，下一轮还漏恢复标识。 `apps/driver-host/src/claude-host.ts:39` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox-recycle.slice.test.ts` | 第1次（未见同根复现） |
| K204b | 2026-12-04 | 审查拦下 · 协调204 | 交接后旧宿主滞留报告能把会话锁回旧持有者。 | 授权与身份 | 按静态宿主相等而非经见证的厂商会话核验。 `apps/engine/src/execution/subagent-reports.ts:74` | 很高 | 已修并进主线 | `apps/engine/test/rounds/recycle-reports.test.ts` | 第1次（未见同根复现） |
| K205 | 2026-12-04 | 审查拦下 · 协调205 | 计划回收后不能停止原子项。 | 厂商协议 | 仍以原宿主标识与接手宿主精确相等为条件。 `apps/engine/src/execution/subagent-reports.ts:74` | 中高 | 已修并进主线 | `apps/engine/test/rounds/recycle-reports.test.ts` | 接班后仍找原宿主做单停 · 第1次 |
| K209a | 2026-12-04 | 审查拦下 · 协调209 | 修复读侧后，单停能力实测仍发给旧宿主。 | 厂商协议 | 下一层读取测量时又取旧会话，桩未核对当前开轮者。 `apps/engine/src/execution/work-commands.ts:203` | 中高 | 已修并进主线 | `apps/engine/test/rounds/recycle-reports.test.ts` | 接班后仍找原宿主做单停 · 第2次 |
| K209b | 2026-12-04 | 审查拦下 · 协调209 | 接手后的 Claude 收不到停止子项指令。 | 厂商协议 | 重接适配器漏导出 stopTask。 `packages/driver-claude/src/reattach.ts:104` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K211a | 2026-12-04 | 审查拦下 · 协调211 | 超线后反复把全部会话迁到同一个接手宿主。 | 性能与资源 | 无容量表时未根据第二次观测拆分宿主。 `apps/supervisor/src/host-pool.ts:309` | 高 | 已修并进主线 | `apps/supervisor/test/capacity/allocation.test.ts` | 第1次（未见同根复现） |
| K211b | 2026-12-04 | 审查拦下 · 协调211 | 压力夹具等不到采样完成。 | 等待与恢复 | 记录宿主与发完负载信号之间有竞态。 `apps/supervisor/test/stage-2/task-wire/pressure-preload.cjs:49` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K211c | 2026-12-04 | 审查拦下 · 协调211 | 测试清理时仍有启动和迁移在途。 | 测试与门槛 | 先删目录再回收所有后代。 `apps/supervisor/test/stage-2/pressure-matrix.ts:54` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/teardown-proof.mjs` | 夹具结束未按本次进程树回收 · 第3次 |
| K211d | 2026-12-04 | 审查拦下 · 协调211 | 某棵热树失败后，同组负载仍继续等。 | 测试与门槛 | 采样夹具没有将子任务失败传给该组的完成条件。 `apps/supervisor/test/stage-2/pressure-matrix.ts:220` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K211e | 2026-12-04 | 审查拦下 · 协调211 | 采样启动标志可能被并发读到半份。 | 测试与门槛 | 启动压力样本未原子发布。 `apps/supervisor/test/stage-2/pressure-matrix.ts:236` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K211f | 2026-12-04 | 审查拦下 · 协调211 | 单停子项的证明没有核验最终状态已落库。 | 测试与门槛 | 夹具只看控制调用返回，没有核对原子项的持久终态。 `apps/engine/test/rounds/recycle-reports.test.ts:86` | 中高 | 已修并进主线 | `apps/engine/test/rounds/recycle-reports.test.ts` | 第1次（未见同根复现） |

### 12 月 5 日

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| K224 | 2026-12-05 | 审查拦下 · 协调224 | 续装前仍持实例锁，进更新器后会受阻。 | 等待与恢复 | 续装跨程序交接锁的顺序错误。 `packages/system-integrations/native/macos/key-agent/install.sh:6` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K226a | 2026-12-05 | 审查拦下 · 协调226 | 守护退出连带终止共享会话。 | 版本与契约兼容 | 宿主与树的退出语义绑在一起。 `apps/supervisor/src/host-recycle.ts:39` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K226b | 2026-12-05 | 审查拦下 · 协调226 | 共享宿主迁移丢失在途请求。 | 消息与事务 | 迁移前未保存原会话请求队列。 `apps/driver-host/src/shared-host.ts:64` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K226c | 2026-12-05 | 审查拦下 · 协调226 | 子项审批被提前作废，写线程也会停。 | 等待与恢复 | 父轮结束和后台子项的受理期未分开。 `apps/engine/src/execution/provider-requests.ts:153` | 高 | 已修并进主线 | `apps/engine/test/rounds/provider-requests.test.ts` | 第1次（未见同根复现） |
| K226d | 2026-12-05 | 审查拦下 · 协调226 | 未登记本人硬件时老板看不到本来可读的老板事项。 | 授权与身份 | 读权错误依赖签名资格。 `apps/engine/src/runtime/readers.ts:91` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K226e | 2026-12-05 | 审查拦下 · 协调226 | Codex 表单无法走生产回复路径。 | 厂商协议 | 宿主表单回复入口与秘密字段凭据解析未接通。 `apps/engine/src/execution/form-command.ts:18` | 中高 | 已修并进主线 | `apps/engine/test/rounds/provider-requests.test.ts` | 第1次（未见同根复现） |
| K226f | 2026-12-05 | 审查拦下 · 协调226 | Codex 已给用量，账上仍写未知。 | 厂商协议 | 适配器遗漏可核实的计费事件。 `packages/driver-codex/src/events.ts:155` | 一般 | 已修并进主线 | `packages/driver-codex/test/protocol/codex.test.ts` | 第1次（未见同根复现） |
| K226g | 2026-12-05 | 审查拦下 · 协调226 | 子线程的 Codex 请求被吞。 | 厂商协议 | 处理器只接受父线程身份。 `packages/driver-codex/src/app-server.ts:37` | 中高 | 已修并进主线 | `packages/driver-codex/test/protocol/codex.test.ts` | 第1次（未见同根复现） |
| K226h | 2026-12-05 | 审查拦下 · 协调226 | 新叫的 Worker 不识别已登记的运行 Agent。 | 岗位任命与登录 | 建岗与 H-39 选择未走同一绑定来源。 `packages/command-runtime/src/organization-commands.ts:44` | 高 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 建岗没有继承创建者任命 · 第1次 |
| K226i | 2026-12-05 | 审查拦下 · 协调226 | 容量和能力查询在生产入口都没有接线。 | 模块耦合 | 声明、运行库存和查询各自构造。 `apps/supervisor/src/host-capacity.ts:38` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K226j | 2026-12-05 | 审查拦下 · 协调226 | 只打断一个任务却广播到整棵树。 | 授权与身份 | 目标选择没有按原子项和持有者缩小。 `apps/engine/src/execution/work-commands.ts:200` | 很高 | 已修并进主线 | `apps/engine/test/rounds/recycle-reports.test.ts` | 第1次（未见同根复现） |
| K228 | 2026-12-05 | 审查拦下 · 协调228 | 已关闭的 Codex 请求仍被当作活请求。 | 厂商协议 | 按 prior 存在判断可续用，未验 closed。 `packages/driver-codex/src/app-server.ts:238` | 高 | 已修并进主线 | `packages/driver-codex/test/protocol/codex.test.ts` | 第1次（未见同根复现） |
| K229 | 2026-12-05 | 审查拦下 · 协调229 | 单包运行三处测试找不到预设。 | 测试与门槛 | 相对仓根 cwd 寻址。 `apps/engine/test/stage-2/task-i3/company-start.test.ts:30` | 一般 | 已修并进主线 | `apps/engine/test/stage-2/task-i3/world-start.test.ts` | 第1次（未见同根复现） |
| K230 | 2026-12-05 | 审查拦下 · 协调230 | 压力清理错误覆盖真实失败。 | 测试与门槛 | 收尾诊断替换主错误。 `apps/supervisor/test/stage-2/pressure-matrix.ts:492` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K234a | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 受保护的应用数据和私密目录未列入工作区拒绝目标。 | 授权与身份 | 初稿漏设既定隐私刹车的边界。 `packages/system-integrations/src/files/guard.ts:116` | 很高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-13/git-protected-target.slice.test.ts` | 第1次（未见同根复现） |
| K234b | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 持钥服务和无世界库执行机的撤权路线未定齐。 | 授权与身份 | 早期方案把设备配对与世界写事务绑定。 `packages/system-integrations/src/native-owner/service.ts:41` | 很高 | 已修并进主线 | `apps/cli/test/owner/owner-service.test.ts` | 第1次（未见同根复现） |
| K234c | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 七个仍带单机守卫的执行入口在计划中被标成只读复用。 | 模块耦合 | 任务没有负责把这些入口接通跨机边界。 `docs/blueprint/stages/Stage-3.md:372` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K234d | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 第二系统无法按初稿确定可构建的进程和依赖路径。 | 平台与安装 | 初稿未盘清 POSIX 专用调用及原生依赖的锁定责任。 `docs/blueprint/stages/Stage-3.md:124` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K234e | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 该阶段交货方案提前依赖后续批注能力。 | 版本与契约兼容 | 阶段边界与公开契约范围错位。 `docs/blueprint/stages/Stage-3.md:59` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K234f | 2026-12-05 | 审查拦下 · 协调234/236，Stage-3 蓝图审查 | 浏览身份授权的方案会混入后续专用浏览器模块。 | 授权与身份 | 初稿没划清已有逐项授权和未来能力的边界。 `packages/command-runtime/src/owner-authorize.ts:332` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| K240a | 2026-12-05 | 审查拦下 · 协调240 | devices 新变体不能接受原操作载荷。 | 版本与契约兼容 | 扩展时替换了旧分支。 `packages/contracts/schema/devices.json:8` | 中高 | 已修并进主线 | `packages/contracts/test/platform/platform.test.ts` | 第1次（未见同根复现） |
| K240b | 2026-12-05 | 审查拦下 · 协调240 | 首装缺可切换的版本指针且 Windows 服务形态不对。 | 平台与安装 | 平台安装契约没有覆盖登录任务。 `packages/contracts/src/base.ts:136` | 高 | 已修并进主线 | `packages/contracts/test/platform/platform.test.ts` | 第1次（未见同根复现） |
| K240c | 2026-12-05 | 审查拦下 · 协调240 | 接收端无法验出附件共多少字节及是否为只读副本。 | 读写投影与控制入口 | 跨机读取契约漏了核对所需证据。 `packages/contracts/schema/work.json:311` | 中高 | 已修并进主线 | `packages/contracts/test/devices/peer-mail.test.ts` | 第1次（未见同根复现） |
| K240d | 2026-12-05 | 审查拦下 · 协调240 | 协议版本与连续水位缺少可验证边界。 | 消息与事务 | 确认位置没有强制对应连续收到的前缀。 `packages/contracts/schema/devices.json:195` | 很高 | 已修并进主线 | `packages/contracts/test/devices/peer-mail.test.ts` | 第1次（未见同根复现） |
| K243 | 2026-12-05 | 审查拦下 · 协调243 | Windows 新树的分段、IPC、库存接回仍依赖 POSIX。 | 平台与安装 | 平台差异散在多个初始化和持久化入口。 `apps/tree-proxy/src/spool.rs:303` | 中高 | 已修并进主线 | `apps/supervisor/test/hosts/tree-identity.test.ts` | 第1次（未见同根复现） |
| K244a | 2026-12-05 | 审查拦下 · 协调244 | 块传输实现不能直接装到冻结的端口上。 | 版本与契约兼容 | 公开端口与实际传输器不同形。 `packages/artifact-store/src/chunks.ts:125` | 中高 | 已修并进主线 | `packages/artifact-store/test/chunks/chunks.test.ts` | 第1次（未见同根复现） |
| K244b | 2026-12-05 | 审查拦下 · 协调244 | Windows 分块持久化总抛错。 | 平台与安装 | 目录同步写死 Unix。 `packages/artifact-store/src/chunks.ts:42` | 中高 | 已修并进主线 | `packages/artifact-store/test/chunks/chunks.test.ts` | 第1次（未见同根复现） |
| K244c | 2026-12-05 | 审查拦下 · 协调244 | 块未收齐，完成上传仍能报告成功。 | 消息与事务 | 结束分支没有核对实收的完整结果。 `packages/artifact-store/src/chunks.ts:233` | 很高 | 已修并进主线 | `packages/artifact-store/test/chunks/chunks.test.ts` | 第1次（未见同根复现） |
| K246a | 2026-12-05 | 审查拦下 · 协调246 | 持钥程序可在非预期实例根工作。 | 授权与身份 | 实例根校验缺失。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/Shared/Instance.swift:1` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K246b | 2026-12-05 | 审查拦下 · 协调246 | 未授权的配对请求可能先在输入校验返回而漏审计。 | 授权与身份 | 身份核验和输入处理顺序不一致。 `apps/engine/src/runtime/device-routes.ts:82` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K246c | 2026-12-05 | 审查拦下 · 协调246 | 执行机控制端交接未绑定新身份。 | 授权与身份 | 本机持钥登记与无库端的控制归属不同步。 `packages/system-integrations/src/native-owner/registration.ts:30` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K246d | 2026-12-05 | 审查拦下 · 协调246 | Windows 信任日志截断必败。 | 平台与安装 | 截断/同步过程假定 Unix 文件句柄语义。 `apps/supervisor/src/device-trust-log.ts:19` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K247a | 2026-12-05 | 审查拦下 · 协调247 | 非接单岗位能替别人交货。 | 授权与身份 | 跨世界交货未核原接单人。 `packages/command-runtime/src/peer-inbox.ts:81` | 很高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K247b | 2026-12-05 | 审查拦下 · 协调247 | 老板代交时原岗位收不到或被错唤醒。 | 消息与事务 | 按代交者而非原单确定去向。 `packages/command-runtime/src/assignment-commands.ts:285` | 很高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K247c | 2026-12-05 | 审查拦下 · 协调247 | 执行机持有的工作区被拒，原信的工作区可被改写。 | 消息与事务 | 验证者与工作区持有者的位置混用。 `packages/command-runtime/src/peer-inbox.ts:17` | 很高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K247d | 2026-12-05 | 审查拦下 · 协调247 | 交货版本核对到错误对象，SQL 异常裸露。 | 消息与事务 | 幂等与版本校验没有指向同一原单。 `packages/command-runtime/src/peer-inbox.ts:27` | 中高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K247e | 2026-12-05 | 审查拦下 · 协调247 | 空流查询确认位置时崩溃。 | 消息与事务 | 读取假定已经有首个水位。 `packages/command-runtime/src/peer-inbox.ts:166` | 高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K247f | 2026-12-05 | 审查拦下 · 协调247 | 第三个世界能被混入原来的两方派单。 | 授权与身份 | 收发双方的世界身份检查不完整。 `packages/command-runtime/src/peer-inbox.ts:62` | 很高 | 已修并进主线 | `packages/command-runtime/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K248a | 2026-12-05 | 审查拦下 · 协调248 | 文件写入要求父目录身份，列表却读不出身份。 | 读写投影与控制入口 | 读写契约的前提各自定义。 `packages/contracts/schema/devices.json:135` | 中高 | 已修并进主线 | `packages/contracts/test/workspaces/workspaces.test.ts` | 第1次（未见同根复现） |
| K248b | 2026-12-05 | 审查拦下 · 协调248 | 岗位 CLI 的远端调用缺原会话身份。 | 授权与身份 | RPC 契约没携带阶段既有的会话令牌引用。 `packages/contracts/schema/harness.json:538` | 很高 | 已修并进主线 | `packages/contracts/test/execution/remote-execution.test.ts` | 第1次（未见同根复现） |
| K248c | 2026-12-05 | 审查拦下 · 协调248 | 丢应答时不能只取原回执，外部操作有重复风险。 | 消息与事务 | 会话协议缺只查原回执的帧。 `packages/contracts/schema/devices.json:54` | 极高 | 已修并进主线 | `packages/contracts/test/execution/remote-execution.test.ts` | 第1次（未见同根复现） |
| K248d | 2026-12-05 | 审查拦下 · 协调248 | 收段水位可以跨过相邻缺口。 | 消息与事务 | 相邻区间的连续性核验不完整。 `packages/contracts/schema/devices.json:424` | 很高 | 已修并进主线 | `packages/contracts/test/execution/remote-execution.test.ts` | 第1次（未见同根复现） |
| K249a | 2026-12-05 | 审查拦下 · 协调249 | Windows 出包展开链接，包体积暴涨。 | 平台与安装 | 打包时把链接当成递归复制的目录。 `scripts/package-target.mjs:146` | 高 | 已修并进主线 | `apps/supervisor/test/install/windows-package.test.ts` | 第1次（未见同根复现） |
| K249b | 2026-12-05 | 审查拦下 · 协调249 | Windows 清理只读构建目录报 EPERM。 | 平台与安装 | 用 Unix 删除语义处理只读产物。 `scripts/package-target.mjs:42` | 中高 | 已修并进主线 | `apps/supervisor/test/install/windows-package.test.ts` | 第1次（未见同根复现） |
| K249c | 2026-12-05 | 审查拦下 · 协调249 | 已首装版本不能再给第二台机签首装包。 | 平台与安装 | 签发只接第一次构建材料，没有读取已有版本清单。 `apps/supervisor/src/runtime/first-install.ts:150` | 高 | 已修并进主线 | `apps/supervisor/test/install/first-install.test.ts` | 第1次（未见同根复现） |
| K250a | 2026-12-05 | 审查拦下 · 协调250 | Windows 启动器不能正确使用逐字路径。 | 平台与安装 | 子进程路径规范化破坏系统路径形式。 `apps/supervisor/native/launcher.rs:87` | 中高 | 已修并进主线 | `apps/supervisor/test/hosts/tree-identity.test.ts` | 第1次（未见同根复现） |
| K250b | 2026-12-05 | 审查拦下 · 协调250 | 原生树的子进程不能可靠归到同一 Job。 | 平台与安装 | 嵌套 Job 和子进程所有权处理错误。 `apps/tree-proxy/src/process_windows.rs:14` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K250c | 2026-12-05 | 审查拦下 · 协调250 | 命名管道繁忙、重连或短读时不能正确收束。 | 平台与安装 | Windows 管道的创建和重连状态不同于文件。 `apps/tree-proxy/src/platform_windows.rs:144` | 高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K250d | 2026-12-05 | 审查拦下 · 协调250 | Linux 开机时刻与进程身份可能算错。 | 平台与安装 | /proc 的 btime 解析与启动刻度未正确组合。 `packages/process-platform/native/linux/identity.rs:24` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K250e | 2026-12-05 | 审查拦下 · 协调250 | IPv6、多持有者的监听端口读错。 | 平台与安装 | ss 输出被当作单一形态解析。 `packages/process-platform/src/ports.ts:6` | 一般 | 已修并进主线 | `apps/supervisor/test/hosts/tree-identity.test.ts` | 第1次（未见同根复现） |
| K257 | 2026-12-05 | 审查拦下 · 协调257 | 无库执行机与世界实例的寻址和可信状态分支没有接通。 | 授权与身份 | 旧本机白名单、信任水位与执行机模式分散在不同入口。 `apps/supervisor/src/pairing.ts:59` | 中高 | 已修并进主线 | `apps/supervisor/test/pairing/channel.test.ts` | 第1次（未见同根复现） |
| K258 | 2026-12-05 | 审查拦下 · 协调258 | 旧建/删工作树入口能漏掉受保护目录检查。 | 授权与身份 | 校验只接在新方法，原有副作用入口未收口。 `packages/system-integrations/src/git/worktree.ts:124` | 很高 | 已修并进主线 | `packages/system-integrations/test/worktrees/worktree-holder.test.ts` | 第1次（未见同根复现） |
| K259 | 2026-12-05 | 审查拦下 · 协调259 | 按新契约派远程岗却被旧校验器提前拒绝。 | 模块耦合 | 派岗的外层注册与实际处理器使用不同契约。 `apps/engine/src/execution/placement.ts:25` | 架构警报 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K260 | 2026-12-05 | 审查拦下 · 协调260 | 已设计的浏览身份授权在旧入口被拒。 | 授权与身份 | 读写只认识业务凭据一种类型。 `packages/command-runtime/src/owner-authorize.ts:332` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| K261a | 2026-12-05 | 审查拦下 · 协调261 | Windows 受管 Git/gh 不能按目标程序格式启动。 | 平台与安装 | 包装器查找与环境沿用 POSIX。 `packages/system-integrations/src/git/resolve.ts:55` | 中高 | 已修并进主线 | `packages/system-integrations/test/managed-tools/git-managed-tools.test.ts` | 第1次（未见同根复现） |
| K261b | 2026-12-05 | 审查拦下 · 协调261 | Windows 子进程和开发实例停止链不能正常工作。 | 平台与安装 | 子进程缺必需系统环境，停止路径仍使用旧平台做法。 `apps/supervisor/src/dev-instance.ts:84` | 高 | 已修并进主线 | 无 | 启动子进程时裁掉 Windows 必需环境 · 第1次 |
| K263a | 2026-12-05 | 审查拦下 · 协调263 | 首次配对未建连接时返回无效快照。 | 读写投影与控制入口 | 把缺连接代次当成正式观测，见返工 57a7eed。 `apps/engine/src/runtime/device-routes.ts:19` | 一般 | 已修并进主线 | `apps/supervisor/test/pairing/world-writer.test.ts` | 第1次（未见同根复现） |
| K263b | 2026-12-05 | 审查拦下 · 协调263 | 迟到的探测或 pong 可复活已断开/撤权代次。 | 授权与身份 | 发布观测前未再核对当前可信代次。 `apps/supervisor/src/pairing.ts:98` | 很高 | 已修并进主线 | `apps/supervisor/test/pairing/channel.test.ts` | 第1次（未见同根复现） |
| K263c | 2026-12-05 | 审查拦下 · 协调263 | 执行机可被当成调用者所在世界来寻址。 | 授权与身份 | 端点模式未参与目的地身份比较。 `apps/supervisor/src/pairing.ts:36` | 很高 | 已修并进主线 | `apps/supervisor/test/pairing/channel.test.ts` | 第1次（未见同根复现） |
| K263d | 2026-12-05 | 审查拦下 · 协调263 | 服务端操作到期或失败时收不到原请求错误。 | 等待与恢复 | RPC 终态没有把 deadline、内部错误与原号绑定。 `packages/device-transport/src/lan.ts:63` | 高 | 已修并进主线 | `apps/supervisor/test/pairing/channel.test.ts` | 第1次（未见同根复现） |
| K263e | 2026-12-05 | 审查拦下 · 协调263 | 本机查询可能使用落后的世界写者观测。 | 读写投影与控制入口 | 没有区分当前活链路与持久观测水位。 `apps/supervisor/src/pairing.ts:53` | 一般 | 已修并进主线 | `apps/supervisor/test/pairing/channel.test.ts` | 第1次（未见同根复现） |
| K263f | 2026-12-05 | 审查拦下 · 协调263 | 非 Mac 接口发现以及关闭中握手不能正常收尾。 | 平台与安装 | 组播绑定与 attachVm 取消漏平台/生命周期条件。 `apps/supervisor/src/pairing-discovery.ts:28` | 中高 | 已修并进主线 | `apps/supervisor/test/pairing/discovery.test.ts`、`apps/supervisor/test/pairing/mode.test.ts` | 第1次（未见同根复现） |
| K264a | 2026-12-05 | 审查拦下 · 协调264 | 单次聊天拒绝也吞掉后续开轮机会。 | 等待与恢复 | 拒绝路径将队列按整轮处理。 `apps/engine/src/execution/peer-grants.ts:23` | 高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| K264b | 2026-12-05 | 审查拦下 · 协调264 | 世界级远程轮能带入某业务预热时的凭据。 | 授权与身份 | 按进程重用时混淆原业务授权。 `apps/engine/src/execution/peer-grants.ts:15` | 很高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| K264c | 2026-12-05 | 审查拦下 · 协调264 | 同名不同版本的凭据互相覆盖。 | 授权与身份 | 冻结/注入时未按各项的完整身份取值。 `apps/engine/src/execution/peer-grants.ts:14` | 很高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| K265a | 2026-12-05 | 审查拦下 · 协调265 | Windows 目录打开失败，受保护写操作无法开始。 | 平台与安装 | 按 Unix 打开并同步目录。 `packages/system-integrations/src/files/directory-entry.ts:30` | 中高 | 已修并进主线 | `packages/system-integrations/test/files/file-exchange.test.ts` | 第1次（未见同根复现） |
| K265b | 2026-12-05 | 审查拦下 · 协调265 | 与外部编辑同时发布时 current 指错版本。 | 消息与事务 | 交换后的实物与核对快照不一致。 `packages/system-integrations/src/files/conditional.ts:236` | 很高 | 已修并进主线 | `packages/system-integrations/test/files/file-exchange.test.ts` | 第1次（未见同根复现） |
| K265c | 2026-12-05 | 审查拦下 · 协调265 | 校验还没完成，写入已锁成永远未知。 | 等待与恢复 | 过早认领外部副作用。 `packages/system-integrations/src/files/conditional.ts:403` | 高 | 已修并进主线 | `packages/system-integrations/test/files/file-exchange.test.ts` | 第1次（未见同根复现） |
| K265d | 2026-12-05 | 审查拦下 · 协调265 | 三个旧文件入口仍绕过受保护路径核验。 | 授权与身份 | 路径检查分散在不同操作中。 `packages/system-integrations/src/files/guard.ts:167` | 很高 | 已修并进主线 | `packages/system-integrations/test/files/guard.test.ts` | 第1次（未见同根复现） |
| K265e | 2026-12-05 | 审查拦下 · 协调265 | 读取指定的旧文件版本被当作非法。 | 消息与事务 | 读取例程只接受最新版本形状。 `packages/domains/workspaces/src/files.ts:19` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K265f | 2026-12-05 | 审查拦下 · 协调265 | macOS 已发布的内容未取得要求的落盘证据。 | 平台与安装 | 文件同步漏平台的完全刷新。 `packages/system-integrations/src/files/conditional.ts:50` | 很高 | 已修并进主线 | `packages/system-integrations/test/files/file-exchange.test.ts` | 第1次（未见同根复现） |
| K266a | 2026-12-05 | 审查拦下 · 协调266 | 本机登录探测可能采到复用 PID 的无关后代。 | 授权与身份 | 未按代理树真实启动身份取后代。 `apps/supervisor/src/account-probe.ts:62` | 很高 | 已修并进主线 | `apps/supervisor/test/agents/account-probe.test.ts` | 第1次（未见同根复现） |
| K266b | 2026-12-05 | 审查拦下 · 协调266 | Windows 替换已有基线报 EPERM。 | 平台与安装 | 快照改名未走平台替换。 `packages/sqlite-store/src/backup/snapshot.ts:156` | 中高 | 已修并进主线 | `packages/sqlite-store/test/backups/baseline-rename.test.ts` | 第1次（未见同根复现） |
| K266c | 2026-12-05 | 审查拦下 · 协调266 | Git 工作树目录的刷新还沿用 Unix 专属做法。 | 平台与安装 | 直接对目录刷盘没有交给平台辅助。 `packages/system-integrations/src/git/worktree.ts:55` | 中高 | 已修并进主线 | `packages/system-integrations/test/worktrees/worktree-environment.test.ts` | 第1次（未见同根复现） |
| K267a | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 远程岗位可能按错币种、阈值或错计原 Worker。 | 消息与事务 | 远程预算预留未沿用原工作范围的账，见返工 0ca7d9c。 `apps/engine/src/execution/prepare-round.ts:70` | 很高 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K267b | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 开局限额为零也不能正确关联第一封信。 | 读写投影与控制入口 | 停派提醒和原来信关联不完整。 `apps/engine/src/execution/prepare-round.ts:70` | 一般 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K267c | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 换岗后未使用已验证的 H-39 登记版本。 | 岗位任命与登录 | 新会话冻结错了任命配置版本。 `apps/engine/src/execution/prepare-round.ts:65` | 高 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K267d | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 迟到查询可能撤销已消费许可或二次消费。 | 消息与事务 | 发送与核对未区分已消费状态。 `apps/engine/src/execution/prepare-round.ts:319` | 极高 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K267e | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 本地宿主离线导致远端到期日程也不推进。 | 等待与恢复 | 远程唤醒错误依赖本机就绪。 `apps/engine/src/execution/prepare-round.ts:284` | 高 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K267f | 2026-12-05 | 审查拦下 · 协调267、修复 0ca7d9c（按定向回归复原子项） | 远端拒绝后的原信或本机显式目录不能正确恢复。 | 消息与事务 | 调度对退役意图和原工作目录选择不完整。 `apps/engine/src/execution/wake.ts:45` | 高 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K271a | 2026-12-05 | 审查拦下 · 协调271 | 已交换内容后核对抛错，客户端误当尚未写。 | 消息与事务 | 外部发布与结果核对的异常没有统一记为未知。 `packages/system-integrations/src/files/conditional.ts:236` | 很高 | 已修并进主线 | `packages/system-integrations/test/files/publication.test.ts` | 第1次（未见同根复现） |
| K271b | 2026-12-05 | 审查拦下 · 协调271 | 清理工作线程的异常盖掉初始错误。 | 读写投影与控制入口 | close 在 finally 再次抛出。 `packages/system-integrations/src/files/directory-entry.ts:20` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K271c | 2026-12-05 | 审查拦下 · 协调271 | 悬空软链得到裸 ENOENT 而非受保护路径错误。 | 平台与安装 | open 分支没有按目录项核实。 `packages/system-integrations/src/files/guard.ts:137` | 中高 | 已修并进主线 | `packages/system-integrations/test/files/guard.test.ts` | 第1次（未见同根复现） |
| K273 | 2026-12-05 | 审查拦下 · 协调273 | 跨世界来信/交货让原文收集卡在固定缺口。 | 等待与恢复 | 收集器要求每一项有本地原文，实际有纯远端来源。 `apps/engine/src/memory/consume-final.ts:236` | 高 | 已修并进主线 | `apps/engine/test/memory/peer-collection.test.ts` | 归档一律要求本地收件来源 · 第1次 |
| K274 | 2026-12-05 | 审查拦下 · 协调274 | 合法持有机工作区操作在入口或事务守卫被拒。 | 模块耦合 | 寻址到持有机与世界写者两个维度被混成同一实例。 `apps/engine/src/execution/peer-workspaces.ts:97` | 架构警报 | 已修并进主线 | `apps/engine/test/remote/peer-workspaces.test.ts` | 第1次（未见同根复现） |
| K275a | 2026-12-05 | 审查拦下 · 协调275 | 远程开轮会在写事务内等对端。 | 等待与恢复 | 受理与对端消费未分成两个有回执的阶段。 `apps/engine/src/execution/prepare-round.ts:271` | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-17/admission.test.ts` | 在世界写队列等待跨机往返 · 第1次 |
| K275b | 2026-12-05 | 审查拦下 · 协调275 | 一次开轮的许可可能被主机和树消费两次。 | 消息与事务 | 远端接单和原树首字节没有唯一消费点。 `apps/engine/src/execution/peer-round-actions.ts:122` | 极高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-17/admission.test.ts` | 第1次（未见同根复现） |
| K275c | 2026-12-05 | 审查拦下 · 协调275 | 远程接单时拿不到原开轮冻结的执行上下文。 | 岗位任命与登录 | 主机建立意图与执行机实际接轮之间缺乏对应原轮的交接材料。 `apps/engine/src/execution/prepare-round.ts:326` | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-17/admission.test.ts` | 第1次（未见同根复现） |
| K277a | 2026-12-05 | 审查拦下 · 协调277 | 端口预览只证明了辅助函数。 | 测试与门槛 | 正式接线没有实际调用样本。 `apps/supervisor/src/pairing.ts:60` | 中高 | 已修并进主线 | `apps/supervisor/test/pairing/preview-routing.test.ts` | 第1次（未见同根复现） |
| K277b | 2026-12-05 | 审查拦下 · 协调277 | 预览写通道在断开后仍一直等。 | 等待与恢复 | 等待未接取消出口。 `packages/device-transport/src/port-preview.ts:150` | 高 | 已修并进主线 | `packages/device-transport/test/preview/port-preview.test.ts` | 第1次（未见同根复现） |
| K277c | 2026-12-05 | 审查拦下 · 协调277 | 相同目标的回环重定向被误杀。 | 消息与事务 | 端口和实例目标比较口径不一致。 `packages/device-transport/src/port-preview.ts:144` | 中高 | 已修并进主线 | `packages/device-transport/test/preview/port-preview.test.ts` | 第1次（未见同根复现） |
| K278a | 2026-12-05 | 审查拦下 · 协调278 | 对端写者换代后原信永远投不出。 | 等待与恢复 | 队列固定使用旧写者代次。 `apps/engine/src/execution/peer-mail.ts:25` | 高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K278b | 2026-12-05 | 审查拦下 · 协调278 | 没有本地收件人的信再次卡住原文收集。 | 等待与恢复 | 同一收集入口仍假定存在本地收件岗。 `apps/engine/src/runtime/final-collection.ts:77` | 高 | 已修并进主线 | `apps/engine/test/memory/peer-collection.test.ts` | 归档一律要求本地收件来源 · 第2次 |
| K278c | 2026-12-05 | 审查拦下 · 协调278 | 跨世界信的回执泄露尚未揭晓的盲评信。 | 授权与身份 | 回执查询绕过原会话读侧遮蔽。 `apps/engine/src/execution/peer-mail-read.ts:43` | 很高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K278d | 2026-12-05 | 审查拦下 · 协调278 | 发给无库执行机时出现裸异常。 | 读写投影与控制入口 | 错误没有在收发端统一转换。 `apps/supervisor/src/peer-mail.ts:30` | 一般 | 已修并进主线 | `apps/supervisor/test/delivery/peer-mail.test.ts` | 第1次（未见同根复现） |
| K278e | 2026-12-05 | 审查拦下 · 协调278 | 正式跨世界投递的关键代码未被测试执行。 | 测试与门槛 | 仅对单边领域处理器取证。 `apps/engine/src/execution/peer-mail.ts:72` | 中高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail.test.ts` | 第1次（未见同根复现） |
| K283a | 2026-12-05 | 审查拦下 · 协调283 | 本人服务的证明只在外部脚本，五种老板操作缺定向覆盖。 | 测试与门槛 | 证明未进入仓内受理与签名入口。 `packages/system-integrations/test/owner-signing/owner.test.ts:240` | 一般 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner.test.ts` | 证明只交外部脚本 · 第2次 |
| K283b | 2026-12-05 | 审查拦下 · 协调283 | 旧式审批被新持钥程序拒签。 | 版本与契约兼容 | 只接受新增的审批形状。 `packages/system-integrations/src/native-owner/review.ts:8` | 中高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner.test.ts` | 第1次（未见同根复现） |
| K283c | 2026-12-05 | 审查拦下 · 协调283 | Windows 本人确认窗口看不全决定内容。 | 平台与安装 | 原生窗口显示和换行缺失。 `packages/system-integrations/native/owner/binding.cc:162` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K283d | 2026-12-05 | 审查拦下 · 协调283 | 取消投递的输入错误裸抛。 | 读写投影与控制入口 | 撤信分支未套用标准失败。 `packages/command-runtime/src/peer-outbox.ts:186` | 中高 | 已修并进主线 | `apps/engine/test/mailbox/peer-cancellation.test.ts` | 第1次（未见同根复现） |
| K283e | 2026-12-05 | 审查拦下 · 协调283 | 按会话查到别的信的状态。 | 读写投影与控制入口 | 投递状态取了不属于此会话的键。 `apps/engine/src/execution/peer-mail-read.ts:43` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K283f | 2026-12-05 | 审查拦下 · 协调283 | 撤信契约测试虽绿但未运行撤信实现。 | 测试与门槛 | 测试只校验值形状。 `apps/engine/test/mailbox/peer-cancellation.test.ts:196` | 一般 | 已修并进主线 | `apps/engine/test/mailbox/peer-cancellation.test.ts` | 第1次（未见同根复现） |
| K285 | 2026-12-05 | 审查拦下 · 协调285 | 同一投递状态在两处实现，合入时语义冲突。 | 模块耦合 | 取消与读取各自定义状态投影。 `apps/engine/src/execution/peer-mail-read.ts:43` | 架构警报 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K288a | 2026-12-05 | 审查拦下 · 协调288 | 远程 Claude 或 JS 程序入口不能开始工作。 | 厂商协议 | 启动器缺官方入口形式与脚本解释器的分派。 `apps/supervisor/src/peer-host.ts:41` | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-17/admission.test.ts` | 第1次（未见同根复现） |
| K288b | 2026-12-05 | 审查拦下 · 协调288 | 远程轮被登记为有本机控制句柄。 | 授权与身份 | 主机按本地树装配远程会话。 `apps/engine/src/execution/peer-round-actions.ts:43` | 很高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K288c | 2026-12-05 | 审查拦下 · 协调288 | 远端回执丢失后老板事项残留。 | 读写投影与控制入口 | 恢复确认没有结清原来的事项。 `apps/engine/src/execution/peer-placement.ts:87` | 一般 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts` | 第1次（未见同根复现） |
| K288d | 2026-12-05 | 审查拦下 · 协调288 | 远端开轮三段核心实现没有被执行。 | 测试与门槛 | 夹具未经过生产调度和接单链。 `apps/supervisor/src/peer-executor.ts:68` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-17/admission.test.ts` | 第1次（未见同根复现） |
| K291 | 2026-12-05 | 审查拦下 · 协调291 | 旧严格读取及 Rust revision 往返尚无仓内证明。 | 测试与门槛 | 只验证了新版接受缺省字段。 `packages/contracts/test/workspaces/workspace-revision.test.ts:57` | 一般 | 已修并进主线 | `packages/contracts/test/workspaces/workspace-revision.test.ts` | 第1次（未见同根复现） |
| K292 | 2026-12-05 | 审查拦下 · 协调292 | 会话 RPC 可能与写事务互等，换代后用旧写者发生冲突。 | 等待与恢复 | 跨机调用在写队列内等待，对原请求的查询未按活跃代次寻址。 `apps/supervisor/src/peer-rpc.ts:133` | 高 | 已修并进主线 | `apps/supervisor/test/hosts/peer-rpc.test.ts` | 在世界写队列等待跨机往返 · 第2次 |
| K295a | 2026-12-05 | 审查拦下 · 协调295 | 中间持有机能代替最终持有机转发工作区操作。 | 授权与身份 | 未核直接配对目标。 `apps/engine/src/execution/peer-workspaces.ts:59` | 很高 | 已修并进主线 | `apps/engine/test/remote/peer-workspaces.test.ts` | 第1次（未见同根复现） |
| K295b | 2026-12-05 | 审查拦下 · 协调295 | Git 移交太早锁成 unknown，失败留残。 | 等待与恢复 | 外部检查未完就认领并占用移交状态。 `packages/system-integrations/src/git/transfer.ts:243` | 高 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.test.ts` | 第1次（未见同根复现） |
| K295c | 2026-12-05 | 审查拦下 · 协调295 | 本机 clone 仓也被拒绝移交。 | 消息与事务 | 本地仓来源识别过窄。 `packages/system-integrations/src/git/transfer.ts:102` | 中高 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.test.ts` | 第1次（未见同根复现） |
| K295d | 2026-12-05 | 审查拦下 · 协调295 | 确定的移交失败显示为离线或结果未知。 | 读写投影与控制入口 | 错误分类没有按外部动作是否开始。 `apps/supervisor/src/workspace-transport.ts:34` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| K295e | 2026-12-05 | 审查拦下 · 协调295 | 工作区路由零执行也可交付。 | 测试与门槛 | 夹具绕过实际跨机方法与持有机。 `apps/supervisor/src/workspace-files.ts:340` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-workspaces.test.ts` | 第1次（未见同根复现） |
| K296a | 2026-12-05 | 审查拦下 · 协调296 | 确定拒收的请求变未知，待定标记泄漏。 | 等待与恢复 | 传输错误和业务拒收混用，未清未发送记录。 `apps/supervisor/src/peer-rpc.ts:133` | 高 | 已修并进主线 | `apps/supervisor/test/hosts/executor-rpc.test.ts` | 第1次（未见同根复现） |
| K296b | 2026-12-05 | 审查拦下 · 协调296 | 发后断连被误报没发送，可能再次执行动作。 | 消息与事务 | 没有区分送出前断开与丢应答。 `apps/supervisor/src/peer-rpc.ts:64` | 极高 | 已修并进主线 | `apps/supervisor/test/hosts/peer-rpc.test.ts` | 第1次（未见同根复现） |
| K296c | 2026-12-05 | 审查拦下 · 协调296 | 执行机的岗位 CLI 不能调用合法标准查询。 | 厂商协议 | 远端查询分派遗漏公开方法。 `apps/cli/src/tool.ts:111` | 中高 | 已修并进主线 | `apps/engine/test/reads/session-query.test.ts` | 第1次（未见同根复现） |
| K296d | 2026-12-05 | 审查拦下 · 协调296 | 恢复时用旧启动号，注册入口持续冲突。 | 等待与恢复 | 会话绑定没有关联新的执行连接。 `apps/supervisor/src/peer-executor.ts:68` | 高 | 已修并进主线 | `apps/supervisor/test/hosts/executor-rpc.test.ts` | 第1次（未见同根复现） |
| K296e | 2026-12-05 | 审查拦下 · 协调296 | 远程岗位 CLI 能进入本应只由老板调用的命令。 | 授权与身份 | 把来自运行环境的调用身份视作可信。 `apps/cli/src/tool.ts:96` | 很高 | 已修并进主线 | `apps/engine/test/reads/session-query.test.ts` | 第1次（未见同根复现） |
| K296f | 2026-12-05 | 审查拦下 · 协调296 | 排空时会把明确没发出的调用标成未知。 | 读写投影与控制入口 | 排空状态和已送达证据混在一起。 `apps/supervisor/src/peer-rpc.ts:64` | 一般 | 已修并进主线 | `apps/supervisor/test/hosts/executor-rpc.test.ts` | 第1次（未见同根复现） |
| K297a | 2026-12-05 | 审查拦下 · 协调297 | 轮次令牌吊销后，已开始的附件上传永久不动。 | 等待与恢复 | 后续块依赖已不存在的原会话。 `apps/engine/src/execution/peer-artifacts.ts:593` | 高 | 已修并进主线 | `apps/engine/test/attachments/upload.test.ts` | 第1次（未见同根复现） |
| K297b | 2026-12-05 | 审查拦下 · 协调297 | 传 1 GiB 时每块都同步保存进度，开销平方增长。 | 性能与资源 | 重复写整份进度而非按增量确认。 `apps/engine/src/execution/peer-artifacts.ts:426` | 一般 | 已修并进主线 | `apps/engine/test/attachments/upload.test.ts` | 第1次（未见同根复现） |
| K297c | 2026-12-05 | 审查拦下 · 协调297 | 重连换代不能续传，撤配对也不能立即停传。 | 授权与身份 | 上传泵未随连接代次和信任状态收束。 `apps/supervisor/src/peer-artifacts.ts:100` | 很高 | 已修并进主线 | `apps/engine/test/attachments/upload.test.ts` | 第1次（未见同根复现） |
| K297d | 2026-12-05 | 审查拦下 · 协调297 | 附件读端没有核对目标实例。 | 授权与身份 | 只用资源号取件。 `apps/supervisor/src/peer-artifacts.ts:41` | 很高 | 已修并进主线 | `apps/engine/test/attachments/attachments.test.ts` | 第1次（未见同根复现） |
| K298a | 2026-12-05 | 审查拦下 · 协调298 | 连续第二次干净 Git 移交必报冲突。 | 消息与事务 | 第一次交接后未使用新的干净基准。 `packages/system-integrations/src/git/transfer.ts:351` | 高 | 已修并进主线 | `apps/supervisor/test/workspaces/git-clean-update.slice.test.ts`（keeps only the latest delivery state across repeated clean workspace transfers） | 第1次（未见同根复现） |
| K298b | 2026-12-05 | 审查拦下 · 协调298 | 检查受保护目录时递归遍历可令进程崩溃或长停顿。 | 性能与资源 | 同步深遍历位于校验路径。 `packages/system-integrations/src/git/transfer.ts:156` | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-13/git-protected-target.slice.test.ts` | 第1次（未见同根复现） |
| K300a | 2026-12-05 | 审查拦下 · 协调300 | 远端 MCP 已确认的水位校验或持久化缺失。 | 消息与事务 | 主机确认没有绑定实际连续落盘区段。 `apps/engine/src/execution/peer-archive.ts:9` | 很高 | 已修并进主线 | `apps/engine/test/memory/remote-segment-archive.test.ts` | 第1次（未见同根复现） |
| K300b | 2026-12-05 | 审查拦下 · 协调300 | 旧远程控制句柄仍可用于补打断。 | 授权与身份 | 回收与当前连接及原轮身份没有一起更新。 `apps/engine/src/execution/peer-round-actions.ts:69` | 很高 | 已修并进主线 | `apps/engine/test/rounds/cancel.test.ts` | 第1次（未见同根复现） |
| K300c | 2026-12-05 | 审查拦下 · 协调300 | 主机重启后无法主动放弃永久失联的轮。 | 等待与恢复 | 放弃处理依赖已丢失的内存连接。 `apps/engine/src/execution/reconnect-actions.ts:37` | 高 | 已修并进主线 | `apps/engine/test/rounds/abandon.test.ts` | 第1次（未见同根复现） |
| K300d | 2026-12-05 | 审查拦下 · 协调300 | 取消信号用错，监听泄漏且退出竞态。 | 等待与恢复 | 生命周期与各次远程请求不一致。 `apps/supervisor/src/peer-round-route.ts:26` | 高 | 已修并进主线 | `apps/engine/test/rounds/cancel.test.ts` | 第1次（未见同根复现） |
| K300e | 2026-12-05 | 审查拦下 · 协调300 | 断线补送可能越过坏段或发布错误水位。 | 消息与事务 | 缺 CRC 核对并错算已确认边界。 `apps/supervisor/src/peer-streams.ts:145` | 很高 | 已修并进主线 | `apps/supervisor/test/hosts/stream-disk.test.ts` | 第1次（未见同根复现） |
| K300f | 2026-12-05 | 审查拦下 · 协调300 | 远程重放核心路径没有测试执行。 | 测试与门槛 | 局部证明未进生产重连与写者。 `apps/engine/src/execution/peer-archive.ts:9` | 中高 | 已修并进主线 | `apps/engine/test/remote/remote-replay.slice.test.ts` | 第1次（未见同根复现） |
| K301 | 2026-12-05 | 审查拦下 · 协调301 | 跨世界交货 Slice 收口时无实进程证明。 | 测试与门槛 | 只有 Task 用例。协调322核实 Slice-5 已有，缺的是 Slice-3。 `apps/supervisor/test/delivery/mail.slice.test.ts:87` | 中高 | 已修并进主线 | `apps/supervisor/test/delivery/mail.slice.test.ts` | 第1次（未见同根复现） |
| K306a | 2026-12-05 | 审查拦下 · 协调306 | 远程归档切片先删目录再等关闭完成。 | 测试与门槛 | finally 没等异步 close。 `apps/engine/test/memory/remote-archive.slice.test.ts:77` | 一般 | 已修并进主线 | `apps/engine/test/memory/remote-archive.slice.test.ts` | 第1次（未见同根复现） |
| K306b | 2026-12-05 | 审查拦下 · 协调306 | 断线重放的每个场景重复编译且只认 Mac。 | 测试与门槛 | 原生夹具构建和测试场景耦合。 `apps/engine/test/remote/remote-replay.slice.test.ts:121` | 一般 | 已修并进主线 | `apps/engine/test/remote/remote-replay.slice.test.ts` | 第1次（未见同根复现） |
| K307a | 2026-12-05 | 审查拦下 · 协调307 | 旧代理排空还占住远程套接字。 | 等待与恢复 | 关闭路径遗漏远程控制监听者。 `apps/tree-proxy/src/mcp.rs:72` | 高 | 已修并进主线 | `apps/supervisor/test/hosts/executor-rpc.test.ts` | 第1次（未见同根复现） |
| K307b | 2026-12-05 | 审查拦下 · 协调307 | Windows 收口仍会取错 PATH 大小写。 | 平台与安装 | 按 Unix 区分大小写清理环境。 `packages/system-integrations/src/git/managed-tools.ts:118` | 中高 | 已修并进主线 | `packages/system-integrations/test/managed-tools/git-managed-tools.test.ts` | 第1次（未见同根复现） |
| K311a | 2026-12-05 | 审查拦下 · 协调311 | 本机岗位的工作区命令可能先写脏操作再被拒。 | 授权与身份 | 正式 CLI/MCP 入口没有接已有工作区权限核验。 `apps/engine/src/mcp/server.ts:47` | 很高 | 已修并进主线 | `apps/engine/test/remote/peer-workspace-authority.test.ts` | 第1次（未见同根复现） |
| K311b | 2026-12-05 | 审查拦下 · 协调311 | 缺本机身份记录时 CLI 抛裸文件错误。 | 读写投影与控制入口 | 读本地身份没有转换成公开错误。 `apps/cli/src/tool.ts:54` | 一般 | 已修并进主线 | `apps/cli/test/tools/local.test.ts` | 第1次（未见同根复现） |
| K311c | 2026-12-05 | 审查拦下 · 协调311 | 会话 RPC 用例只给 350 ms 等待。 | 测试与门槛 | 以短墙钟等待活动信号，负载易误报。 `apps/supervisor/test/hosts/executor-rpc.test.ts:250` | 一般 | 已修并进主线 | `apps/supervisor/test/hosts/executor-rpc.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-01 | 2026-12-05 | 审查拦下 · s3-19 0049 §1 | 原工具已断开时审批读卡抛错，批准失败还漏记审计。 | 授权与身份 | 对端观察和写事务之间身份可变化，处理器漏接结构化失败。 `apps/engine/src/execution/approval-commands.ts:79` | 很高 | 已修并进主线 | `apps/engine/test/approvals/remote-approval.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-02 | 2026-12-05 | 审查拦下 · s3-19 0049 §2 | 审批卡可能绑定到并非原来的调用。 | 授权与身份 | 两处对请求种类的判断互反，未统一核验协议形状与原调用身份。 `apps/engine/src/execution/peer-approval.ts:60` | 极高 | 已修并进主线 | `apps/engine/test/approvals/remote-approval.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-03 | 2026-12-05 | 审查拦下 · s3-19 0049 §3 | 执行端外部服务不可用被显示成动作结果未知。 | 读写投影与控制入口 | 批准途中的只读观察异常在跨机边界丢掉语义。 `apps/supervisor/src/peer-decisions.ts:138` | 一般 | 已修并进主线 | `apps/supervisor/test/approvals/remote-merge.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-04 | 2026-12-05 | 审查拦下 · s3-19 0049 §4 | 已确定未放行的非 Git 工具一直停在未知。 | 等待与恢复 | 消费后、放行前关闭的回收分支漏记未执行。 `apps/supervisor/src/host-tools.ts:97` | 高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-permission-release.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-05 | 2026-12-05 | 审查拦下 · s3-19 0049 §5 | 等待跨机工具观察时整条世界写队列被占住。 | 等待与恢复 | 把远程 I/O 放进串行写命令排队区。 `apps/engine/src/execution/approval-commands.ts:299` | 高 | 已修并进主线 | `apps/engine/test/runtime/writer-queue.test.ts` | 在世界写队列等待跨机往返 · 第3次 |
| R-s3-19-0049-06 | 2026-12-05 | 审查拦下 · s3-19 0049 §6 | 断线及未知回执未推送，断线还扫描历史开轮。 | 读写投影与控制入口 | 关卡提交缺提交后广播，查询缺排除已关闭轮。 `apps/engine/src/execution/reconnect-actions.ts:166` | 一般 | 已修并进主线 | `apps/supervisor/test/approvals/remote-permission-receipt.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-07 | 2026-12-05 | 审查拦下 · s3-19 0049 §7 | 用原来源号核对成功后又报输入错误。 | 消息与事务 | 确认记录更新证据时未关联原身份。 `apps/engine/src/execution/peer-approval.ts:147` | 中高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-merge.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-08 | 2026-12-05 | 审查拦下 · s3-19 0049 §8 | 拒放和绑定前的权限请求没有答回厂商。 | 厂商协议 | 关闭标记未覆盖已排入微任务的请求。 `apps/driver-host/src/vendor-session.ts:197` | 高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-native-permission.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-09 | 2026-12-05 | 审查拦下 · s3-19 0049 §9 | 远端只读核对继承多余的工作环境，退树后还有残留。 | 授权与身份 | 受管命令与观察子进程没有分别构造环境，退役清理不全。 `apps/supervisor/src/peer-decisions.ts:131` | 很高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-merge.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-10 | 2026-12-05 | 审查拦下 · s3-19 0049 §10 | 断线审批测试绕过生产处理器，多段核心路径零执行。 | 测试与门槛 | 夹具直接收束请求，没有把正式断线事件送给写者。 `packages/driver-codex/src/app-server.ts:261` | 中高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-native-permission.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-19-0049-11 | 2026-12-05 | 审查拦下 · s3-19 0049 §11 | 每个远程审批场景重复编译 Mac 原生夹具。 | 测试与门槛 | 构建与个案生命周期绑在一起。 `apps/supervisor/test/approvals/remote-approval-fixture.ts:193` | 一般 | 已修并进主线 | `apps/supervisor/test/approvals/remote-approval.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-21-0049-01 | 2026-12-05 | 审查拦下 · s3-21 0049 §1 | 仓库有远端时取不回尚未推送的交货，大小写差异也会拒绝合法 PR。 | 消息与事务 | 远端取件失败没回到已有 bundle，仓名对比如实值而非规范值。 `apps/supervisor/src/peer-delivery.ts:153` | 很高 | 已修并进主线 | `apps/supervisor/test/workspaces/delivery-return.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-21-0049-02 | 2026-12-05 | 审查拦下 · s3-21 0049 §2 | 本机交货单号不存在却提示无权。 | 读写投影与控制入口 | 接单实收分支抢在原有输入校验之前处理。 `apps/engine/src/execution/peer-delivery.ts:44` | 一般 | 已修并进主线 | `apps/engine/test/assignments/delivery.test.ts` | 第1次（未见同根复现） |
| R-s3-21-0049-03 | 2026-12-05 | 审查拦下 · s3-21 0049 §3 | 世界级远程岗位不能向业务派单交货。 | 授权与身份 | 要求委托范围与原单范围逐字段相等。 `apps/engine/src/execution/peer-delivery.ts:52` | 中高 | 已修并进主线 | `apps/engine/test/assignments/delivery.test.ts` | 第1次（未见同根复现） |
| R-s3-21-0049-04 | 2026-12-05 | 审查拦下 · s3-21 0049 §4 | 「另一世界未扣钱」的断言无效，IPC 与远端取件未进实际分支。 | 测试与门槛 | 比较样本没有另一世界账，绕过生产实收入口。 `apps/engine/test/remote/abandoned-remote.test.ts:16` | 中高 | 已修并进主线 | `apps/engine/test/remote/abandoned-remote.test.ts`、`apps/supervisor/test/workspaces/delivery-return.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-21-0049-06 | 2026-12-05 | 审查拦下 · s3-21 0049 §6 | 执行机复制交货遇跨平台替换或短读时可能交回不完整内容。 | 平台与安装 | 快照发布、分块读取与 Git 子进程环境未采用对应平台语义。 `apps/supervisor/src/peer-delivery.ts:104` | 很高 | 已修并进主线 | `apps/supervisor/test/workspaces/delivery-return.slice.test.ts` | 第1次（未见同根复现） |

### 12 月 6 日 · 跨任务与 Stage-3

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| H362 | 2026-12-06 | 审查拦下 · 协调324/355/362/363/368/372/377/382/384/386/389 | 同一条派单修复三次合入都撞到其他已交付功能。 | 模块耦合 | 入口、开轮和大夹具要在同一文件登记多个业务，按 issue 分线会反复写同一物理位置。三次冲突已解，结构问题仍在。 `apps/engine/src/main.ts:82`。F01（`e8a1140`）已拆开 `server.ts` / `world-runtime.ts` / `mail-routes.ts` / `round-admission.ts` / `round-preparation.ts` / `pending-recovery.ts`，F02（`2fa6f7f`）切断 `organization→harness` 反向引用 | 架构警报 | 已修并进主线 | `apps/engine/test/remote/round-recovery.test.ts`、`apps/engine/test/runtime/world-runtime.slice.test.ts`、`packages/contracts/test/loading/dependencies.test.ts` | 第1次（未见同根复现） |
| Hdocs | 2026-12-06 | 审查拦下 · 整体审查§6、协调330、提交 fda0c35 | 架构定稿与阶段已交付的八处接口语义脱节。 | 模块耦合 | 服务托管、端口、撤信、工作区版本、远程开轮、远程请求、文件交货、证据联读未随实现同步。后由调度方同期修订。 `docs/architecture/stages/Stage-3.md:20` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-s3-19-01 | 2026-12-06 | 审查拦下 · s3-19  §1 | 同块第二个 agy 权限答复能早于请求登记。 | 厂商协议 | 关闭权限时同步应答，打乱同一调用的事件顺序。 `apps/driver-host/src/vendor-session.ts:137` | 中高 | 已修并进主线 | `apps/driver-host/test/permissions/permission-order.test.ts` | 第1次（未见同根复现） |
| R-s3-19-02 | 2026-12-06 | 审查拦下 · s3-19  §2 | 对端工具方法接受非字符串值。 | 版本与契约兼容 | 校验先强转再比较。 `packages/system-integrations/src/git/managed-tools.ts:83` | 中高 | 已修并进主线 | `packages/system-integrations/test/managed-tools/managed-method.test.ts` | 第1次（未见同根复现） |
| R-s3-19-03 | 2026-12-06 | 审查拦下 · s3-19  §3 | 远程审批切片 23.8 秒超过当段 20 秒目标。 | 测试与门槛 | 一文件串行构造六次完整场景。 `apps/supervisor/test/approvals/remote-approval.slice.test.ts:4` | 一般 | 已修并进主线 | `apps/supervisor/test/approvals/remote-permission-release.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-22-01 | 2026-12-06 | 审查拦下 · s3-22  §1 | 清单锁寻找版本根的规则在 Unix 和 Windows 不一致。 | 平台与安装 | 平台分支对候选根与工作树辅助的优先级不一致。 `apps/supervisor/src/inventory.ts:106` | 中高 | 已修并进主线 | `apps/supervisor/test/hosts/inventory.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-22-02 | 2026-12-06 | 审查拦下 · s3-22  §2 | 等信原因能从另一个世界的信任关系取值。 | 授权与身份 | 用设备身份查信任但未核对世界。 `apps/engine/src/execution/remote-evidence.ts:139` | 中高 | 已修并进主线 | `apps/engine/test/remote/remote-evidence.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-01 | 2026-12-06 | 审查拦下 · s3-22 r1 §1 | 无岗位收件人的跨世界通知消失，按岗也读不到。 | 读写投影与控制入口 | 事件投影形状与契约不符，按收件岗过滤丢失角色。 `apps/engine/src/execution/remote-evidence.ts:121` | 很高 | 已修并进主线 | `apps/engine/test/remote/remote-evidence.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-02 | 2026-12-06 | 审查拦下 · s3-22 r1 §2 | 远程证据可能提前露出盲评活动，又不显示缺浏览身份的事实。 | 授权与身份 | 新读侧遗漏原有可见性和授权证据。 `apps/engine/src/execution/remote-evidence.ts:52` | 很高 | 已修并进主线 | `apps/engine/test/remote/remote-evidence.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-03 | 2026-12-06 | 审查拦下 · s3-22 r1 §3 | 混跑证明没覆盖旧凭据跨代、014 锚点与旧写者。 | 测试与门槛 | 兼容入口没有执行 Stage-3 样本。 `apps/engine/test/stage-3/task-22/mixed-version.test.ts:45` | 中高 | 已修并进主线 | `apps/engine/test/stage-3/task-22/mixed-version.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-04 | 2026-12-06 | 审查拦下 · s3-22 r1 §4 | 正式阶段实验可被遗留环境悄悄缩成小样本。 | 测试与门槛 | F 入口继承了外部的规模变量。 `scripts/test-stage-3.mjs:64` | 中高 | 已修并进主线 | `apps/supervisor/test/performance/stage-selection.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-05 | 2026-12-06 | 审查拦下 · s3-22 r1 §5 | 测控制延迟时混入强制刷盘和空转，读数失真。 | 测试与门槛 | 测试主动频繁封段，将自己制造的写入计入控制区间。 `apps/supervisor/test/acceptance/trees.stage.test.ts:76` | 一般 | 已修并进主线 | `apps/supervisor/test/acceptance/trees.stage.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-06 | 2026-12-06 | 审查拦下 · s3-22 r1 §6 | 容量组没有控制读数，Windows 还可能找不到树代理。 | 测试与门槛 | 验收漏采控制指标，没有把版本根交给平台锁。 `apps/supervisor/test/acceptance/trees.stage.test.ts:140` | 中高 | 已修并进主线 | `apps/supervisor/test/acceptance/trees.stage.test.ts` | 第1次（未见同根复现） |
| R-s3-22-r1-07 | 2026-12-06 | 审查拦下 · s3-22 r1 §7 | 远程费用缺在途预留额，子进程环境和监听收尾也有缺项。 | 读写投影与控制入口 | 远程读侧只取实收部分。采集夹具缺操作系统基础环境。 `apps/engine/src/execution/remote-evidence.ts:102` | 一般 | 已修并进主线 | `apps/engine/test/remote/remote-evidence.test.ts` | 第1次（未见同根复现） |
| R-s3-fxa-r2-01 | 2026-12-06 | 审查拦下 · s3-fxa r2 §1 | 建连前误将所有未发信改成永久失败，重配对后也发不出。 | 消息与事务 | 把握手身份错误按已发信的永久拒收结算。 `apps/engine/src/execution/peer-mail.ts:234` | 高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail-cancellation.test.ts` | 第1次（未见同根复现） |
| R-s3-fxa-r2-02 | 2026-12-06 | 审查拦下 · s3-fxa r2 §2 | 迟到原信遇相同命令号冲突时无限堵塞同组。 | 等待与恢复 | 把单信冲突和链路换代当成同一可重试错误。 `apps/engine/src/execution/peer-mail.ts:239` | 高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail-cancellation.test.ts` | 原信永久错误按链路重试 · 第2次 |
| R-s3-fxa-r2-03 | 2026-12-06 | 审查拦下 · s3-fxa r2 §3 | 停子项取证后恰逢重连会假报没有发出。 | 读写投影与控制入口 | 发送时还用上一次测量的远程路由。 `apps/engine/src/execution/work-commands.ts:202` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-round.test.ts` | 第1次（未见同根复现） |
| R-s3-fxa-r2-04 | 2026-12-06 | 审查拦下 · s3-fxa r2 §4 | Windows 的子项测量夹具与产品只读文件条件不一致。 | 测试与门槛 | 样本没有明确设置只读条件，受托工作树路径缺断言。 `apps/supervisor/test/capacity/measurement.test.ts:36` | 一般 | 已修并进主线 | `apps/supervisor/test/capacity/measurement.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-01 | 2026-12-06 | 审查拦下 · s3-fxb  §1 | Windows 换行转换会让包来源对比误报。 | 测试与门槛 | 拿工作树换行后的源文件当固定输入。 `apps/supervisor/test/install/package.test.ts:105` | 一般 | 已修并进主线 | `apps/supervisor/test/install/package.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-02 | 2026-12-06 | 审查拦下 · s3-fxb  §2 | 首装冲突时诊断遗漏设备钥匙及其指纹项。 | 读写投影与控制入口 | 安装现状没有列出新增的设备身份。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyInstall/main.swift:24` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-s3-fxb-r1-02 | 2026-12-06 | 审查拦下 · s3-fxb r1 §2 | Mac 更换运行时后设备密钥无法由原身份继续使用。 | 平台与安装 | 设备密钥原由会换版的调用程序持有，安装维护未接固定持钥程序。 `packages/system-integrations/native/macos/device/identity.mm:46` | 高 | 已修并进主线 | `packages/system-integrations/test/devices/mac-device.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-03 | 2026-12-06 | 审查拦下 · s3-fxb r1 §3 | 锁屏或取消时后台守护反复启动并弹出本人确认。 | 等待与恢复 | 启动路径同步触发交互，服务常驻策略会再次启动。 `apps/supervisor/src/start.ts:91` | 高 | 已修并进主线 | `apps/supervisor/test/pairing/mac-pairing.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-04 | 2026-12-06 | 审查拦下 · s3-fxb r1 §4 | Mac 设备协议新增分支没有测试运行。 | 测试与门槛 | 只测模拟服务，跳过真实编译的持钥程序协议入口。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/Services.swift:200` | 中高 | 已修并进主线 | `packages/system-integrations/test/stage-3/fxb/device-protocol.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-05 | 2026-12-06 | 审查拦下 · s3-fxb r1 §5 | 第二次打包必报目标文件已存在，并可能留空文件。 | 平台与安装 | 目标插件发布没有处理原文件和失败清理。 `scripts/package-target.mjs:76` | 中高 | 已修并进主线 | `apps/supervisor/test/install/package.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-06 | 2026-12-06 | 审查拦下 · s3-fxb r1 §6 | 从源码目录直接使用本人模块时找错路径。 | 平台与安装 | 只计算一种编译后路径。 `packages/system-integrations/src/native-owner/helper.ts:10` | 中高 | 已修并进主线 | `apps/cli/test/owner/owner-service.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-07 | 2026-12-06 | 审查拦下 · s3-fxb r1 §7 | 目录同步能力在模块装入时固定。 | 平台与安装 | FS 能力没有按实际操作环境读取。 `packages/system-integrations/src/native-owner/device-identity.ts:12` | 一般 | 已修并进主线 | `packages/system-integrations/test/devices/device-identity.test.ts` | 第1次（未见同根复现） |
| R-s3-fxb-r1-08 | 2026-12-06 | 审查拦下 · s3-fxb r1 §8 | Mac 签包清单漏验原生本人模块。 | 平台与安装 | 原生组件列表未跟随新产物。 `packages/system-integrations/native/macos/updater/Sources/RawDeskUpdater/BuildSigning.swift:392` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/fxb/mac-signing.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxc-r1-01 | 2026-12-06 | 审查拦下 · s3-fxc r1 §1 | Windows 采样测试能在没有分段时取第一段并崩溃。 | 测试与门槛 | 异步采集未等到生产者实际发布完整分段。 `apps/tree-proxy/src/control.rs:698` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-s3-fxc-r1-02 | 2026-12-06 | 审查拦下 · s3-fxc r1 §2 | Windows 采集夹具用错 node.exe。 | 测试与门槛 | 可执行文件隐含依赖 PATH。 `apps/tree-proxy/src/control.rs:661` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-s3-fxc-r1-03 | 2026-12-06 | 审查拦下 · s3-fxc r1 §3 | 兼容探针在 Windows 复制悬空链接时报找不到目标。 | 平台与安装 | 复制沿用了错误的解引用语义。 `scripts/test-compat.mjs:89` | 中高 | 已修并进主线 | 原 `scripts/test-compat.mjs` 已随 del2（`573bb36`）删除；Windows 原生边界保留于 `packages/system-integrations/test/ports/port-cancellation.test.ts` | 第1次（未见同根复现） |
| R-s3-fxc-r1-04 | 2026-12-06 | 审查拦下 · s3-fxc r1 §4 | Windows 根相对路径会被当成绝对工作树。 | 平台与安装 | 路径核验未要求盘符或共享根。 `packages/system-integrations/src/git/worktree.ts:41` | 中高 | 已修并进主线 | `packages/system-integrations/test/worktrees/worktree-environment.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-01 | 2026-12-06 | 审查拦下 · s3-fxd  §1 | 未来声明工作区 v2 的读者会被误当成旧读者。 | 版本与契约兼容 | 协商只认版本精确等于 1。 `apps/supervisor/src/workspace-transport.ts:26` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/fxd/legacy-revision.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-02 | 2026-12-06 | 审查拦下 · s3-fxd  §2 | 历史 Mac 专用证明在 Windows 被当成应跑且可跑。 | 测试与门槛 | 阶段选择器及旧夹具缺平台条件。 `apps/supervisor/test/workspaces/workspace.test.ts:18` | 中高 | 已修并进主线 | `apps/supervisor/test/workspaces/workspace.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-01 | 2026-12-06 | 审查拦下 · s3-fxd r1 §1 | Windows 工作区测试删只读 Git 对象失败且未命中要验的拒绝。 | 测试与门槛 | 按 Unix 权限与硬链接语义构造夹具。 `apps/engine/test/remote/workspaces-authority.test.ts:129` | 中高 | 已修并进主线 | `apps/engine/test/remote/workspaces-authority.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-02 | 2026-12-06 | 审查拦下 · s3-fxd r1 §2 | Windows 切片的守护在测试刚启动时就退出。 | 测试与门槛 | 夹具没提供平台句柄容量。 `apps/supervisor/test/hosts/peer-session.slice.test.ts:81` | 中高 | 已修并进主线 | `apps/supervisor/test/hosts/peer-session.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-03 | 2026-12-06 | 审查拦下 · s3-fxd r1 §3 | Windows 会话换版夹具起不来。 | 测试与门槛 | 精简环境去掉 SystemRoot。 `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts:66` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 启动子进程时裁掉 Windows 必需环境 · 第3次 |
| R-s3-fxd-r1-04 | 2026-12-06 | 审查拦下 · s3-fxd r1 §4 | Windows 两组远程证明的 spawn 钩子遇非数组参数会抛错。 | 测试与门槛 | 把子进程的两种重载当成一种。 `apps/supervisor/test/hosts/remote-open.slice.test.ts:50` | 一般 | 已修并进主线 | `apps/supervisor/test/hosts/remote-open.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-05 | 2026-12-06 | 审查拦下 · s3-fxd r1 §5 | 信箱夹具等待启动失败的子进程可能悬挂。 | 测试与门槛 | 只监听退出，漏接创建进程的错误。 `apps/supervisor/test/mailbox/mailbox-proof.ts:114` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/mailbox.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-06 | 2026-12-06 | 审查拦下 · s3-fxd r1 §6 | 双机夹具的清理异常覆盖了最初的失败。 | 测试与门槛 | finally 无条件重抛。 `apps/supervisor/test/pairing/paired.slice.test.ts:112` | 一般 | 已修并进主线 | `apps/supervisor/test/pairing/paired.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-fxd-r1-07 | 2026-12-06 | 审查拦下 · s3-fxd r1 §7 | 写者流测试往共享临时目录遗留 IPC 文件。 | 测试与门槛 | 把系统临时目录本身作为实例根。 `apps/supervisor/test/stage-3/task-20/writer-streams.test.ts:19` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-20/writer-streams.test.ts` | 第1次（未见同根复现） |
| R-s3-fxe-01 | 2026-12-06 | 审查拦下 · s3-fxe  §1 | 非 Mac 的验收清单样本缺可移植摘要与可执行清单。 | 测试与门槛 | 旧测试继续生成只适合 Darwin 的契约样本。 `apps/engine/test/runtime/build-handoff.test.ts:113` | 一般 | 已修并进主线 | `apps/engine/test/runtime/build-handoff.test.ts` | 第1次（未见同根复现） |
| R-s3-fxe-02 | 2026-12-06 | 审查拦下 · s3-fxe  §2 | 六处历史用例在 Windows 没有临时目录，两处还没有用户目录。 | 测试与门槛 | 启动子进程时自行裁剪基础环境。 `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts:50` | 一般 | 已修并进主线 | `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts` | 启动子进程时裁掉 Windows 必需环境 · 第4次 |
| R-s3-overall-01 | 2026-12-06 | 审查拦下 · s3-overall  §1 | 远程轮不能原轮插话。 | 厂商协议 | 控制路由直接退到打断，没有使用远端原轮能力。 `apps/engine/src/execution/round-control.ts:135` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-round.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-02 | 2026-12-06 | 审查拦下 · s3-overall  §2 | 远端不能回答表单或停止子项，合法的 Codex 表单凭据被拒。 | 厂商协议 | 三个控制出口仍按本机宿主与本机权限类型分派。 `apps/engine/src/execution/form-command.ts:42` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-round.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-03 | 2026-12-06 | 审查拦下 · s3-overall  §3 | 跨世界已可能送达的信撤回后永久待核对。 | 等待与恢复 | 发信方没有按原信向接收方查证或保留撤销决定的握手。 `packages/command-runtime/src/peer-outbox.ts:149` | 高 | 已修并进主线 | `packages/command-runtime/test/mailbox/reconcile.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-04 | 2026-12-06 | 审查拦下 · s3-overall  §4 | 撤掉配对后在途远端审批还可能有效。 | 授权与身份 | 撤权事务没有同时关闭原轮在途批准。 `apps/engine/src/runtime/device-routes.ts:28` | 很高 | 已修并进主线 | `apps/engine/test/remote/peer-workspace-authority.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-05 | 2026-12-06 | 审查拦下 · s3-overall  §5 | 一封永久错误的信无休止重试并堵住其他方法。 | 等待与恢复 | 发送泵共用停发键，没有区分方法和永久错误。 `apps/engine/src/execution/peer-mail.ts:236` | 高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail-cancellation.test.ts` | 原信永久错误按链路重试 · 第1次 |
| R-s3-overall-06 | 2026-12-06 | 审查拦下 · s3-overall  §6 | 受托方打开原单总是看不到交货和工作树。 | 读写投影与控制入口 | 按受托视图硬编码空数组。 `apps/engine/src/execution/peer-mail-read.ts:128` | 一般 | 已修并进主线 | `apps/engine/test/remote/peer-assignment.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-07 | 2026-12-06 | 审查拦下 · s3-overall  §7 | 新增执行方式须在宿主修改厂商名分支。 | 模块耦合 | 启动脚本能力没有从驱动声明透传。 `apps/supervisor/src/peer-host.ts:86` | 架构警报 | 已修并进主线 | `apps/driver-host/test/stage-3/fxa/declaration.test.ts` | 厂商选择写在宿主而非驱动声明 · 第2次 |
| R-s3-overall-08 | 2026-12-06 | 审查拦下 · s3-overall  §8 | 非 Darwin 平台调用链接权限操作会失败。 | 平台与安装 | 未探测是否提供 lchmod。审查所称加载即崩经复核有误。 `apps/supervisor/src/runtime/first-install.ts:3` | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/fxb/first-install.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-09 | 2026-12-06 | 审查拦下 · s3-overall  §9 | 两台正式新实例缺可用设备身份，无法配对。 | 平台与安装 | Mac 装配遗漏，其他平台首装链缺签发。 `apps/supervisor/src/start.ts:91` | 高 | 已修并进主线 | `packages/system-integrations/test/devices/device-identity.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-10 | 2026-12-06 | 审查拦下 · s3-overall  §10 | Windows/Linux 的老板 CLI 无法配对或审批。 | 平台与安装 | 按 Mac 程序路径和目录刷盘语义调用。 `apps/cli/src/owner-service.ts:15` | 中高 | 已修并进主线 | `apps/cli/test/owner/owner-service.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-11 | 2026-12-06 | 审查拦下 · s3-overall  §11 | Windows/Linux 安装包缺本人确认模块。 | 平台与安装 | 包内未生成或取入对应目标的原生组件。 `packages/system-integrations/src/native-owner/helper.ts:32` | 高 | 已修并进主线 | `apps/supervisor/test/install/package.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-12 | 2026-12-06 | 审查拦下 · s3-overall  §12 | Windows 工作树即使干净也总被拒绝。 | 平台与安装 | Git 清单与宿主绝对路径使用不同分隔符。 `packages/system-integrations/src/git/worktree.ts:73` | 中高 | 已修并进主线 | `packages/system-integrations/test/worktrees/worktree-environment.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-13 | 2026-12-06 | 审查拦下 · s3-overall  §13 | Windows 树代理测试目标无法编译，压力程序也找不到。 | 平台与安装 | Unix 测试未分平台，构建产物后缀未按目标选择。 `apps/tree-proxy/src/control.rs:500` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-s3-overall-14 | 2026-12-06 | 审查拦下 · s3-overall  §14 | Windows 上的驱动声明子进程起不来。 | 平台与安装 | 子进程环境省略系统运行前提。 `apps/supervisor/src/driver-declaration.ts:30` | 中高 | 已修并进主线 | `apps/supervisor/test/capacity/windows-cli-probe.slice.test.ts` | 启动子进程时裁掉 Windows 必需环境 · 第2次 |
| R-s3-overall-15 | 2026-12-06 | 审查拦下 · s3-overall  §15 | Windows 受管工具解析错误或无法启动 cmd 包装器。 | 平台与安装 | PATH 大小写与启动器分派沿用 Unix 假设。 `apps/cli/src/main.ts:36` | 中高 | 已修并进主线 | `apps/supervisor/test/capacity/windows-cli-probe.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-16 | 2026-12-06 | 审查拦下 · s3-overall  §16 | Windows/Linux 取消端口枚举时请求仍在等待。 | 等待与恢复 | 原生枚举没有接入调用方取消信号。 `packages/system-integrations/src/ports/listeners.ts:38` | 中高 | 已修并进主线 | `packages/system-integrations/test/ports/port-cancellation.test.ts` | 第1次（未见同根复现） |
| R-s3-overall-17 | 2026-12-06 | 审查拦下 · s3-overall  §17 | Windows 上多个应验场景跳过或依赖 Mac 工具。 | 测试与门槛 | 跨平台场景的夹具和进程环境绑定了开发宿主。 `apps/engine/test/rounds/abandon.test.ts:66` | 中高 | 已修并进主线 | `apps/supervisor/test/hosts/peer-session.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-01 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §1 | 双端重连时夹具能在块通道建完前误切断。 | 测试与门槛 | 以控制通道初次上线代替双通道就绪。 `apps/supervisor/test/delivery/mail.slice.test.ts:57` | 一般 | 已修并进主线 | `apps/supervisor/test/delivery/mail.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-02 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §2 | 断网用例偶发在线送达。 | 测试与门槛 | 发起切断后未等双方观测离线即发送新信。 `apps/supervisor/test/delivery/mail.slice.test.ts:115` | 一般 | 已修并进主线 | `apps/supervisor/test/delivery/mail.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-03 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §3 | 夹具部分启动失败时会留下进程。 | 测试与门槛 | 启动中途抛错的子进程没有纳入清理。 `apps/supervisor/test/workspaces/instances.ts:127` | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/workspaces.slice.test.ts` | 夹具结束未按本次进程树回收 · 第4次 |
| R-s3-sl35-r1-04 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §4 | Windows 夹具继承的环境不完整，两个服务还串行启动。 | 测试与门槛 | 测试自造系统环境且未并行准备独立实例。 `apps/supervisor/test/workspaces/instances.ts:50` | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/workspaces.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-05 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §5 | 双端口标记有时命中另一地址族。 | 测试与门槛 | 用同一端口和隐式回环地址充当两个服务。 `apps/supervisor/test/workspaces/preview.slice.test.ts:32` | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/preview.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-06 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §6 | 两份写入都报冲突也可能通过。 | 测试与门槛 | 未核对平台可保证的胜者与冲突内容。 `apps/supervisor/test/workspaces/workspaces.slice.test.ts:51` | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/workspaces.slice.test.ts` | 第1次（未见同根复现） |
| R-s3-sl35-r1-07 | 2026-12-06 | 审查拦下 · s3-sl35 r1 §7 | 只读探针与 WAL 锁相遇时在回调里抛错。 | 测试与门槛 | 测试连接未设与目标工作负载相应的忙等待。 `apps/supervisor/test/delivery/mail.slice.test.ts:90` | 一般 | 已修并进主线 | `apps/supervisor/test/delivery/mail.slice.test.ts` | 第1次（未见同根复现） |
| Rmix | 2026-12-06 | 审查拦下 · 整体审查§4 Task-9 遗留② | 混有本地和外世界收件人的信，老板从非收件岗位查看时可能看不到远端状态。 | 读写投影与控制入口 | 跨世界读投影用单个岗位与收件方的比较限定显示，整体审查仅要求记录。 `apps/engine/src/execution/peer-mail-read.ts:49` | 一般 | 不确定 | 无 | 第1次（未见同根复现） |

### 12 月 6 日 · 桌面 issue 与 RAW 链路

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| R-i10-r1-01 | 2026-12-06 | 审查拦下 · i10 r1 §1 | 老板提问和岗间提问可能混进同一筛选。 | 测试与门槛 | 原证明只走正例，没有走两种发起者的实际过滤。 `packages/command-runtime/src/inbox-commands.ts:365` | 一般 | 已修并进主线 | `apps/engine/test/owner/system-messages.test.ts` | 第1次（未见同根复现） |
| R-i10-r1-02 | 2026-12-06 | 审查拦下 · i10 r1 §2 | 绑定或清预算时本应撤掉提醒，却把整笔写入打成版本冲突。 | 消息与事务 | 015 触发器和领域函数在同一事务更新同一条目的旧版本。 `packages/domains/owner-inbox/src/system-messages.ts:44` | 高 | 已修并进主线 | 原 `reminder-migration.test.ts` 已随 del2（`573bb36`）删除；触发器与同事务撤提醒分别由 `packages/sqlite-store/test/world-db/schema-ddl.test.ts` 与 `apps/engine/test/agents/appointments.test.ts`（`U11`）覆盖 | 第1次（未见同根复现） |
| R-i10-r1-03 | 2026-12-06 | 审查拦下 · i10 r1 §3 | 旧额度告警恢复后仍挂起。 | 读写投影与控制入口 | 迁移把旧四元组中的字段按新元组位置读。 `packages/sqlite-store/migrations/015-system-messages.sql:7` | 一般 | 已修并进主线 | 原 `reminder-migration.test.ts` 已随 del2（`573bb36`）删除；触发器与回退预算一致性由 `packages/sqlite-store/test/world-db/schema-ddl.test.ts` 覆盖 | 第1次（未见同根复现） |
| R-i10-r1-04 | 2026-12-06 | 审查拦下 · i10 r1 §4 | 首次观测到账号已恢复时旧提醒未撤。 | 读写投影与控制入口 | 恢复触发器只覆盖 UPDATE。 `packages/sqlite-store/migrations/015-system-messages.sql:78` | 一般 | 已修并进主线 | 原 `reminder-migration.test.ts` 已随 del2（`573bb36`）删除；通知与系统消息分流由 `apps/engine/test/owner/system-messages.test.ts` 覆盖 | 第1次（未见同根复现） |
| R-i10-r1-05 | 2026-12-06 | 审查拦下 · i10 r1 §5 | 查询能用的范围参数交给订阅就被拒。 | 读写投影与控制入口 | 列表与订阅各自定义了过滤形状。 `packages/contracts/schema/owner.json:525` | 一般 | 已修并进主线 | `apps/engine/test/owner/system-messages.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-01 | 2026-12-06 | 审查拦下 · i13 r1 §1 | Windows/Linux 取消本人登记与客户端的既有返回约定不一致。 | 版本与契约兼容 | 原生服务与调用说明各自解释取消。 `packages/system-integrations/src/native-owner/service.ts:74` | 中高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-02 | 2026-12-06 | 审查拦下 · i13 r1 §2 | 单项清预算的确认框丢失目标，所签目标与请求可能不符。 | 授权与身份 | 确认渲染和目标号校验未取同一份挑战。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/Services.swift:76` | 很高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-03 | 2026-12-06 | 审查拦下 · i13 r1 §3 | 三平台对同一批合法或畸形设置给出不同批准结果。 | 授权与身份 | 前值、请求目标与规则空字符串的校验分散在原生审核器。 `packages/system-integrations/src/native-owner/review.ts:24` | 很高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-04 | 2026-12-06 | 审查拦下 · i13 r1 §4 | 显式写 credential 与省略种类指同一凭据，保存却报前值冲突。 | 消息与事务 | 比较前没有按旧契约归一默认值。 `packages/command-runtime/src/owner-settings.ts:47` | 中高 | 已修并进主线 | `packages/command-runtime/test/owner/settings.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-05 | 2026-12-06 | 审查拦下 · i13 r1 §5 | 畸形控制端对象触发异常。 | 授权与身份 | 类型守卫访问未经验证的空值。 `packages/contracts/src/owner.ts:32` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-i13-r1-06 | 2026-12-06 | 审查拦下 · i13 r1 §6 | Windows/Linux 确认框未显示登记实例。 | 读写投影与控制入口 | 平台文案没有纳入实例标识。 `packages/system-integrations/native/owner/binding.cc:162` | 一般 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-07 | 2026-12-06 | 审查拦下 · i13 r1 §7 | 旧持钥程序失败被标成签注版本 0。 | 读写投影与控制入口 | 把不存在的签注当成有版本返回。 `packages/system-integrations/native/macos/owner/owner-proof.mm:185` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-i13-r1-08 | 2026-12-06 | 审查拦下 · i13 r1 §8 | 开发实例号展示成「dev-所选项目」。 | 读写投影与控制入口 | 通用 UUID 脱敏覆盖实例号。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/SettingsReview.swift:10` | 一般 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r1-09 | 2026-12-06 | 审查拦下 · i13 r1 §9 | 清上限和审核目标的关键分支没有被用例触发。 | 测试与门槛 | 只有批量成功样本，缺单项和拒绝分支。 `apps/cli/src/owner.ts:45` | 一般 | 已修并进主线 | `apps/cli/test/owner/save.test.ts` | 第1次（未见同根复现） |
| R-i13-r2-01 | 2026-12-06 | 审查拦下 · i13 r2 §1 | 旧调用方收不到原来的 cancelled 并可能崩溃。 | 版本与契约兼容 | 为统一平台把旧返回改为抛异常，还改了守护它的老测试。 `packages/system-integrations/src/darwin/owner-port.ts:3` | 中高 | 已修并进主线 | `packages/system-integrations/test/key-agent/confirmation.test.ts` | 第1次（未见同根复现） |
| R-i13-r2-02 | 2026-12-06 | 审查拦下 · i13 r2 §2 | 旧 macOS 已登记桌面无法再单项改预算。 | 版本与契约兼容 | 固定持钥程序误把原有 v1 单项挑战也要求为新版。 `packages/system-integrations/native/macos/key-agent/Sources/RawDeskKeyAgent/Services.swift:118` | 高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/credits.test.ts` | 第1次（未见同根复现） |
| R-i13-r2-03 | 2026-12-06 | 审查拦下 · i13 r2 §3 | 同一固定持钥程序会拒后续引擎追加的挑战顶层字段。 | 版本与契约兼容 | 把校验扩展字段位置与签名覆盖的语义字段混作封闭集合。 `packages/system-integrations/src/native-owner/settings-review.ts:124` | 中高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i13-r2-04 | 2026-12-06 | 审查拦下 · i13 r2 §4 | 生成的原生审核代码接近 Windows 编译器单字面量上限。 | 平台与安装 | 内嵌的审核脚本没有分块。 `packages/system-integrations/native/owner/embed-review.cjs:24` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| R-i13-r2-05 | 2026-12-06 | 审查拦下 · i13 r2 §5 | 两种改预算入口显示的同一世界名称不同。 | 读写投影与控制入口 | 单项和批量确认使用不同脱敏逻辑。 `packages/system-integrations/src/native-owner/settings-review.ts:139` | 一般 | 已修并进主线 | `packages/system-integrations/test/owner-signing/review.slice.test.ts` | 第1次（未见同根复现） |
| R-i14-r1-01 | 2026-12-06 | 审查拦下 · i14 r1 §1 | 中断首装再试，并发首读能令此后组织查询一直离线。 | 等待与恢复 | 读线程绕过首写完成信号，初始化失败后被继续复用。 `apps/engine/src/server.ts:152` | 高 | 已修并进主线 | `apps/engine/test/stage-3/slice-i14/first-install.slice.test.ts` | 第1次（未见同根复现） |
| R-i14-r1-02 | 2026-12-06 | 审查拦下 · i14 r1 §2 | 开计时后交接自身明显变慢。 | 性能与资源 | 热路径同步开关并写日志，测量进入被测区间。 `apps/engine/src/execution/open-round.ts:113` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts` | 第1次（未见同根复现） |
| R-i14-r1-03 | 2026-12-06 | 审查拦下 · i14 r1 §3 | 建世界时同一轮事件循环被校验器编译占用约 75 ms。 | 性能与资源 | 首屏所需几组校验器集中同步编译。 `apps/engine/src/server.ts:358` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts` | 第1次（未见同根复现） |
| R-i14-r1-04 | 2026-12-06 | 审查拦下 · i14 r1 §4 | 首装并发读取、失败追踪和说明有小边界遗漏。 | 读写投影与控制入口 | 延期读取与计时的生命周期没有完整对齐。 `apps/engine/src/server.ts:307` | 一般 | 已修并进主线 | `apps/engine/test/stage-3/slice-i14/first-install.slice.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-01 | 2026-12-06 | 审查拦下 · i16 r1 §1 | 只打开 Claude 流式显示就会破坏升级和退版后的续接。 | 版本与契约兼容 | 把展示开关加入既有启动证据参数列表，改变守护严格比较的摘要。 `packages/driver-claude/src/sdk.ts:167` | 高 | 已修并进主线 | `apps/supervisor/test/slice-i16/rollback.slice.test.ts` | Claude 非执行语义开关进入原摘要 · 第1次 |
| R-i16-r1-02 | 2026-12-06 | 审查拦下 · i16 r1 §2 | 订阅重连或热升级后会漏掉已提交的轮内变化。 | 读写投影与控制入口 | 内存 through 截断持久提交序号，两种水位未对齐。 `apps/engine/src/runtime/company-views.ts:125` | 很高 | 已修并进主线 | `apps/engine/test/reads/subscription.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-03 | 2026-12-06 | 审查拦下 · i16 r1 §3 | agy 已经流式说出的话在打断或报错时从历史中消失。 | 厂商协议 | 错误终态清掉缓冲段而没有先收束。 `apps/driver-host/src/vendor-adapter.ts:171` | 很高 | 已修并进主线 | `apps/driver-host/test/sessions/vendor-projection.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-04 | 2026-12-06 | 审查拦下 · i16 r1 §4 | 多段回复首字延迟且换段时闪空。 | 性能与资源 | 草稿合并窗口把新段和停顿后的首字也延后。 `apps/engine/src/runtime/round-updates.ts:117` | 一般 | 已修并进主线 | `apps/engine/test/reads/round-updates.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-05 | 2026-12-06 | 审查拦下 · i16 r1 §5 | 有短暂窗口可两次读出同一草稿。 | 读写投影与控制入口 | 清除推迟到检查点外层 finally 的微任务。 `apps/driver-host/src/checkpoint.ts:89` | 一般 | 已修并进主线 | `apps/driver-host/test/sessions/draft-outbox.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-06 | 2026-12-06 | 审查拦下 · i16 r1 §6 | 轮更新的可见性过滤漏掉工具进度的上下文。 | 授权与身份 | 读侧少传活动与正文给已有可见性函数。 `apps/engine/src/runtime/round-updates.ts:183` | 中高 | 已修并进主线 | `apps/engine/test/reads/subscription.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-07 | 2026-12-06 | 审查拦下 · i16 r1 §7 | 同一轮不同 Claude 消息的草稿可能拼起来。 | 厂商协议 | 段号仅使用厂商块序号。 `packages/driver-claude/src/events.ts:212` | 一般 | 已修并进主线 | `packages/driver-claude/test/control/control.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-08 | 2026-12-06 | 审查拦下 · i16 r1 §8 | 没有草稿变化的更新也报首字时间。 | 读写投影与控制入口 | 首字测量复用到普通轮变更。 `apps/engine/src/runtime/company-views.ts:128` | 一般 | 已修并进主线 | `apps/engine/test/reads/subscription.test.ts` | 第1次（未见同根复现） |
| R-i16-r1-09 | 2026-12-06 | 审查拦下 · i16 r1 §9 | 冷启动超时贴近实测时间，多个生产分支零执行。 | 测试与门槛 | 夹具使用固定启动限时并遗漏失败、跨段、旧版组合。 `apps/supervisor/test/hosts/stream.ts:25` | 一般 | 已修并进主线 | `apps/supervisor/test/slice-i16/rollback.slice.test.ts` | 第1次（未见同根复现） |
| R-i17-r1-01 | 2026-12-06 | 审查拦下 · i17 r1 §1 | 一次未实测的 Claude 启动选项又改变续接摘要，工具和审批效果无现场证据。 | 版本与契约兼容 | 将帮助里看到的参数写进启动和摘要。1eada77 已撤回。 `packages/driver-claude/src/sdk.ts:153`。首审定位 `f708ea5:packages/driver-claude/src/sdk.ts:154` 已核合入 1eada77。 | 高 | 已修并进主线 | `packages/driver-claude/test/sdk/sdk-launch.slice.test.ts` | Claude 非执行语义开关进入原摘要 · 第2次 |
| R-i17-r1-02 | 2026-12-06 | 审查拦下 · i17 r1 §2 | 重新登录/额度恢复后列表仍说未登录，旧提醒可能不撤。 | 岗位任命与登录 | 运行中的官方观察、冷探测和提醒更新没有统一刷新登录主体。 `apps/engine/src/execution/agent-commands.ts:19`。首审定位 `f708ea5:apps/engine/src/execution/agent-commands.ts:27` 已核合入 1eada77。 | 高 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts`、`apps/engine/test/agents/inheritance.test.ts` | 第1次（未见同根复现） |
| R-i17-r1-03 | 2026-12-06 | 审查拦下 · i17 r1 §3 | 执行机冷启动可能找不到私有目录，交互登录又可能唤不起浏览器。 | 平台与安装 | 发现路径之外未创建工作根，登录环境筛掉系统变量。 `apps/driver-host/src/vendor-session.ts:160`。首审定位 `f708ea5:apps/driver-host/src/vendor-session.ts:159` 已核合入 1eada77。 | 高 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts`、`packages/driver-claude/test/sdk/login-env.test.ts` | 第1次（未见同根复现） |
| R-i17-r1-04 | 2026-12-06 | 审查拦下 · i17 r1 §4 | 发布 Agent 档案时异常可中断服务，没有变化也唤醒调度。 | 岗位任命与登录 | 异步刷新没有收束异常或比对结果。 `apps/engine/src/execution/agent-commands.ts:19`。首审定位 `f708ea5:apps/engine/src/execution/agent-commands.ts:28` 已核合入 1eada77。 | 中高 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts` | 第1次（未见同根复现） |
| R-i17-r1-05 | 2026-12-06 | 审查拦下 · i17 r1 §5 | 不可用的 agy 仍成为可选档案，单改余额时列表不更新。 | 岗位任命与登录 | 发布条件与变更比较未覆盖主体及余额。 `apps/supervisor/src/agent-inventory.ts:31`。首审定位 `f708ea5:apps/supervisor/src/agent-inventory.ts:31` 已核合入 1eada77。 | 中高 | 已修并进主线 | `apps/supervisor/test/agents/discovery.test.ts` | 第1次（未见同根复现） |
| R-i17-r1-06 | 2026-12-06 | 审查拦下 · i17 r1 §6 | 大小写等价目录、登录别名和旧绑定再写导致查询不一致。 | 岗位任命与登录 | 目录比较、缓存冷读与 016 投影按不同身份去重。 `packages/driver-claude/src/sdk.ts:137`。首审定位 `f708ea5:packages/contracts/src/agent-profile.ts:12` 已核合入 1eada77。 | 中高 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts`、`apps/engine/test/agents/inheritance.test.ts`、`packages/driver-claude/test/sdk/sdk-launch.slice.test.ts` | Windows 同一登录目录按原字符串比较 · 第1次 |
| R-i17-r1-07 | 2026-12-06 | 审查拦下 · i17 r1 §7 | 显式登录、冷发现、远程选择及已锚定身份变化未走生产分支。 | 测试与门槛 | 仅以单一发现与登录样例作证明。 `apps/engine/src/execution/agent-commands.ts:88`。首审定位 `f708ea5:apps/engine/src/execution/agent-commands.ts:175` 已核合入 1eada77。 | 一般 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts`、`apps/engine/test/agents/inheritance.test.ts`、`apps/supervisor/test/agents/discovery.test.ts` | 第1次（未见同根复现） |
| R-i17-r2-01 | 2026-12-06 | 审查拦下 · i17 末审 §1、协调391 | 活轮上报较新可用状态后，登录徽标会暂时消失。 | 岗位任命与登录 | 列表把登录标志系在本次冷扫描是否被采纳。新的同主体官方读数覆盖扫描后，旧分支只返回空值。F04。 `184d375:apps/engine/src/execution/agent-commands.ts:161`。F04（`43412ff`）已统一 `agents.list` 保留官方同主体登录与较新额度来源 | 一般 | 已修并进主线 | `apps/engine/test/agents/login.test.ts` | 第1次（未见同根复现） |
| R-i17-r2-02 | 2026-12-06 | 审查拦下 · i17 末审 §2、协调391 | Windows 默认登录可能把大小写或尾斜杠不同的同一目录识别成两个登录。 | 岗位任命与登录 | 旧手写配置与本机查找目录直接按字符串比对。首审修过同类路径比较，此处仍走旧入口。F04。 `184d375:apps/engine/src/execution/account-config.ts:120`。F04（`43412ff`）修复自动发现/手写路径比较；`del1`（`9508d0d`）后续移除根 `execution.json` 旧分支及对应旧测试 | 中高 | 已修并进主线 | `apps/supervisor/test/agents/windows-install-inventory.test.ts`、`apps/supervisor/test/agents/profile-probe.test.ts` | Windows 同一登录目录按原字符串比较 · 第2次 |
| R-i7-r1-01 | 2026-12-06 | 审查拦下 · i7 r1 §1 | 关闭守护后查找仍在跑，无库执行机也扫描。 | 平台与安装 | 本机发现的启停没有绑到宿主模式与生命周期。 `apps/supervisor/src/main.ts:63` | 中高 | 已修并进主线 | `apps/supervisor/test/agents/executor-startup.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-02 | 2026-12-06 | 审查拦下 · i7 r1 §2 | 三平台查找用例在真实 Windows 不能通过。 | 平台与安装 | 夹具按运行测试的宿主拼路径，忽略目标系统。 `apps/supervisor/src/agent-discovery.ts:6` | 中高 | 已修并进主线 | `apps/supervisor/test/agents/discovery.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-03 | 2026-12-06 | 审查拦下 · i7 r1 §3 | 每个线程永久轮询配置，别的线程却可能没刷新。 | 性能与资源 | 250 ms 观察器未释放，发布与消费未共用变更通知。 `apps/engine/src/execution/account-config.ts:58` | 一般 | 已修并进主线 | `apps/engine/test/agents/profile-refresh.slice.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-04 | 2026-12-06 | 审查拦下 · i7 r1 §4 | 一次扫描失败使列表持续显示旧错误。 | 读写投影与控制入口 | 发现异常和上次成功结果缺少独立生命周期。 `apps/supervisor/src/agent-inventory.ts:23` | 一般 | 已修并进主线 | `apps/supervisor/test/agents/discovery.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-05 | 2026-12-06 | 审查拦下 · i7 r1 §5 | 厂商没有给新的额度窗口时，之前的窗口被清空。 | 岗位任命与登录 | 把空采样当成明确的清除。 `apps/supervisor/src/agent-discovery.ts:98` | 一般 | 已修并进主线 | `apps/supervisor/test/agents/discovery.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-06 | 2026-12-06 | 审查拦下 · i7 r1 §6 | 取消或断开时 Agent 查询给错反馈。 | 读写投影与控制入口 | 查询未贯穿取消信号与标准错误映射。 `apps/engine/src/execution/agent-commands.ts:29` | 一般 | 已修并进主线 | `apps/engine/test/agents/discovered-agents.test.ts` | 第1次（未见同根复现） |
| R-i7-r1-07 | 2026-12-06 | 审查拦下 · i7 r1 §7 | 绑定查询和实际派岗的重要分支在证明中未运行。 | 测试与门槛 | 只覆盖发现清单。 `apps/engine/test/agents/discovered-agents.test.ts:23` | 一般 | 已修并进主线 | `apps/engine/test/agents/discovered-agents.test.ts` | 第1次（未见同根复现） |
| R-i7o-r1-01 | 2026-12-06 | 审查拦下 · i7o r1 §1 | 空的开发实例根参数使原生模块崩溃。 | 平台与安装 | 把空路径直接交给原生字符串转换。 `packages/system-integrations/native/macos/owner/dev-owner.mm:7` | 中高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner-proof-dev.slice.test.ts` | 第1次（未见同根复现） |
| R-i7o-r1-02 | 2026-12-06 | 审查拦下 · i7o r1 §2 | 开发签名入口多传参数时静默丢失绑定。 | 授权与身份 | 参数计数接纳了非协议形状。 `packages/system-integrations/native/macos/owner/owner-proof.mm:268` | 很高 | 已修并进主线 | `packages/system-integrations/test/owner-signing/owner-proof-dev.slice.test.ts` | 第1次（未见同根复现） |
| R-i7o-r1-03 | 2026-12-06 | 审查拦下 · i7o r1 §3 | 开发首装继承了错误的实例和工具环境。 | 平台与安装 | 外层环境原样交给安装脚本。 `scripts/build-owner-proof.mjs:78` | 中高 | 已修并进主线 | `packages/system-integrations/test/install/installation.test.ts` | 第1次（未见同根复现） |
| R-i7o-r1-04 | 2026-12-06 | 审查拦下 · i7o r1 §4 | 从 fork 启动开发首装时强制用上游仓。 | 平台与安装 | 仓库名写死在启动脚本。 `scripts/build-owner-proof.mjs:40` | 中高 | 已修并进主线 | `packages/system-integrations/test/install/installation.test.ts` | 第1次（未见同根复现） |
| R-i9-r1-01 | 2026-12-06 | 审查拦下 · i9 r1 §1 | 动态岗位和自定义预设无法改头像，回退设置也受阻。 | 授权与身份 | 用默认岗位名写了额外权限规则。 `packages/command-runtime/src/organization-commands.ts:201` | 中高 | 已修并进主线 | `apps/engine/test/organization/avatars.test.ts` | 第1次（未见同根复现） |
| R-i9-r1-02 | 2026-12-06 | 审查拦下 · i9 r1 §2 | 坏头像报裸错误，回退可能引用未登记资产。 | 消息与事务 | 准备资产的异常和恢复时的资产核验不在变更流程内。 `packages/command-runtime/src/organization-commands.ts:209` | 中高 | 已修并进主线 | `apps/engine/test/organization/avatars.test.ts` | 第1次（未见同根复现） |
| R-i9-r1-03 | 2026-12-06 | 审查拦下 · i9 r1 §3 | 头像和基本资料无法一次保存。 | 版本与契约兼容 | 互斥 schema 把可以同时出现的字段拆成了二选一。 `packages/contracts/schema/organization.json:297` | 中高 | 已修并进主线 | `apps/engine/test/organization/avatars.test.ts` | 第1次（未见同根复现） |
| R-i9-r1-04 | 2026-12-06 | 审查拦下 · i9 r1 §4 | 零高度图片仍可通过类型核验。 | 读写投影与控制入口 | JPEG 尺寸只验证了一边。 `packages/artifact-store/src/role-avatars.ts:44` | 一般 | 已修并进主线 | `apps/engine/test/organization/avatars.test.ts` | 第1次（未见同根复现） |
| R-i9-r1-05 | 2026-12-06 | 审查拦下 · i9 r1 §5 | 未登记老板及局部揭晓群的时间可见性没有证明。 | 测试与门槛 | 成员读取的测试只走有权一侧。 `apps/engine/test/organization/groups.test.ts:10` | 一般 | 已修并进主线 | `apps/engine/test/organization/groups.test.ts` | 第1次（未见同根复现） |
| R-ichain-r1-01 | 2026-12-06 | 审查拦下 · ichain r1 §1 | 跨业务干完活后，不传范围看绑定误报 missing。 | 岗位任命与登录 | 无参查询把当前工作范围当岗位任命范围。 `apps/engine/src/execution/agent-commands.ts:60` | 一般 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 无参任命查询另写回查条件 · 第1次 |
| R-ichain-r1-02 | 2026-12-06 | 审查拦下 · ichain r1 §2 | 跨范围的等待、自循环、登录复查无法继续。 | 岗位任命与登录 | 恢复和日程各自在工作范围找已登记的岗位 Agent。 `apps/engine/src/execution/prepare-round.ts:93` | 高 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 开轮类入口只在工作范围查任命 · 第2次 |
| R-ichain-r1-03 | 2026-12-06 | 审查拦下 · ichain r1 §3 | 不填会话号却带版本的发送命令抛裸错。 | 消息与事务 | 版本检查早于专属会话解析与错误包装。 `apps/engine/src/server.ts:91` | 中高 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 第1次（未见同根复现） |
| R-ichain-r1-04 | 2026-12-06 | 审查拦下 · ichain r1 §4 | 跨业务派岗可能找不到旧式任命。 | 岗位任命与登录 | placement 单独解析手写选择，没有使用岗位归属回查。 `apps/engine/src/execution/placement.ts:58` | 中高 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 开轮类入口只在工作范围查任命 · 第2次（同轮另一入口） |
| R-ichain-r1-05 | 2026-12-06 | 审查拦下 · ichain r1 §5 | 退出夹具来不及登记事件便错过原代理退出。 | 测试与门槛 | 断言和进程生命周期存在竞态，随本次合入修复。 `apps/supervisor/test/stage-3/fxd/proxy-exit.slice.test.ts:26` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/fxd/proxy-exit.slice.test.ts` | 第1次（未见同根复现） |
| R-ichain-r2-01 | 2026-12-06 | 审查拦下 · ichain r2 §1、协调387/388（c1fa5ab→f9093e7） | 建岗字段改动牵连十二组校验器，首屏 234→381 ms。 | 模块耦合 | 组织契约反向引用上层 harness，每个闭包都载入 13 份 schema。 `packages/contracts/schema/organization.json:145` | 架构警报 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts` | 第1次（未见同根复现） |
| R-ichain-r2-02 | 2026-12-06 | 审查拦下 · ichain r2 §2 | RAW 在默认业务有旧档案时，列表与实际开轮仍选出不同 Agent。 | 岗位任命与登录 | 无参回查的判断条件与 roleAgent 不一致。 `apps/engine/src/execution/agent-commands.ts:63` | 一般 | 已修并进主线 | `apps/engine/test/agents/chain-appointments.test.ts` | 无参任命查询另写回查条件 · 第2次 |
| R-iorg-r1-01 | 2026-12-06 | 审查拦下 · iorg r1 §1 | 空对象被武断诊断为某一分支缺字段。 | 读写投影与控制入口 | 分支评分在没有判别值时仍按缺项数截断。 `apps/engine/src/mcp/tool-schema.ts:145` | 中高 | 已修并进主线 | `apps/engine/test/organization/validation.test.ts` | 第1次（未见同根复现） |
| R-iorg-r1-02 | 2026-12-06 | 审查拦下 · iorg r1 §2 | 应为对象却传入标量时，返回不相干字段提示。 | 读写投影与控制入口 | 诊断先走分支再判对象类型。 `apps/engine/src/mcp/tool-schema.ts:180` | 中高 | 已修并进主线 | `apps/engine/test/organization/validation.test.ts` | 第1次（未见同根复现） |
| R-iorg-r1-03 | 2026-12-06 | 审查拦下 · iorg r1 §3 | 建业务说明未交代业务号与新节点号应相同。 | 读写投影与控制入口 | 工具样例遗漏调用者必须满足的关系。 `apps/engine/src/mcp/tool-schema.ts:100` | 一般 | 已修并进主线 | `apps/engine/test/organization/mcp-organization.test.ts` | 第1次（未见同根复现） |

### 12 月 6 日 · Stage-3F 首日审查（i18、F03、F01、F10、F02、i19、F09、F06）

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| R-i18-r1-01 | 2026-12-06 | 审查拦下 · i18 r1 §1 | 多收件人非群直接传话不唤醒任何收件人且 `groupId` 漏校验。 | 消息与事务 | `requestsWake` 只放行成员数<=2 或单收件人且 `server` 未按实际唤醒名单校验。`packages/domains/conversations/src/members.ts:61`、`apps/engine/src/runtime/mail-routes.ts:68` 已核合入 `08800c4`。 | 高 | 已修并进主线 | `apps/engine/test/mailbox/relay.test.ts` | 第1次（未见同根复现） |
| R-i18-r1-02 | 2026-12-06 | 审查拦下 · i18 r1 §2 | 轮视图将 `inbox.reply` / `returnForRework` 等显式发信误标为本轮最终汇报且新分支零覆盖。 | 读写投影与控制入口 | `readRoundActivity` 把 `sentLetter` 窄限 `method=conversation.send`。 `apps/engine/src/execution/round-activity.ts:384` 已核合入 `08800c4`。 | 中高 | 已修并进主线 | `apps/engine/test/mailbox/relay.test.ts`、`apps/supervisor/test/delivery/world-chain.slice.test.ts` | 第1次（未见同根复现） |
| R-i18-r1-03 | 2026-12-06 | 审查拦下 · i18 r1 §3 | 交接材料沿 `supplements` 扩展修订时漏跳过迁入 `finalEvidence` 的本轮回复。 | 读写投影与控制入口 | `handoff-material.ts:383` 仍只检查旧域 `execution.mailSource`。已核合入 `08800c4`。 | 一般 | 已修并进主线 | `apps/engine/test/handoff/handoff-material.test.ts` | 第1次（未见同根复现） |
| R-i18-r1-04 | 2026-12-06 | 审查拦下 · i18 r1 §4 | `devices.json` 与 `round.json` 契约说明残留单收件人与回复投回会话旧描述。 | 版本与契约兼容 | schema 文案未随 #18 语义同步刷新。 `packages/contracts/schema/devices.json:49`、`round.json:54` 已核合入 `08800c4`。 | 一般 | 已修并进主线 | 无（`pnpm gen:contracts --check` 已核） | 第1次（未见同根复现） |
| R-3f-03-r1-01 | 2026-12-06 | 审查拦下 · F03 r1 §1.1 | `U10.json` 登记用例只测 `inbox.ask`，未写系统提醒、测不到分流。 | 测试与门槛 | 选取前置问句用例未覆 `system.messages` 分流。 `fixtures/field-regressions/U10.json:10` 已核合入 `595139e`。 | 中高 | 已修并进主线 | `apps/engine/test/owner/system-messages.test.ts` | 第1次（未见同根复现） |
| R-3f-03-r1-02 | 2026-12-06 | 审查拦下 · F03 r1 §1.2 | `U11` 原指旧用例缺邻岗邻范围不误撤提示，回复用例数未随新增同步。 | 测试与门槛 | F03 改写边界补入 `b.coverage` 提示并交 F04 独立 B 用例闭环。 `fixtures/field-regressions/U11.json:11` 已核合入 `595139e`。 | 一般 | 已修并进主线 | `apps/engine/test/agents/appointments.test.ts` | 第1次（未见同根复现） |
| R-3f-03-r1-03 | 2026-12-06 | 审查拦下 · F03 r1 §2.1 | 在共享机双进程流水线把墙钟分段预算做成无条件硬抛错会误杀核心包任务。 | 测试与门槛 | `runB` 将墙钟分段超限直接阻断合入。 `scripts/test.mjs:145` 改为 `console.warn` 告警、只保留快测 15 秒独占硬判，已核合入 `595139e`。 | 高 | 已修并进主线 | `scripts/test/field-regressions/field.test.ts` | 第1次（未见同根复现） |
| R-3f-03-r1-04 | 2026-12-06 | 审查拦下 · F03 r1 §2.2 | `selectProjects` 漏将 F11 `test-3f-performance.mjs` 纳入 `gateScripts`，将重演全仓扇出。 | 测试与门槛 | `gateScripts` 缺少冻结的 `performanceScript`。 `scripts/test-common.mjs:29` 已核合入 `595139e`。 | 中高 | 已修并进主线 | `scripts/test/field-regressions/field.test.ts` | 第1次（未见同根复现） |
| R-3f-03-r1-05 | 2026-12-06 | 审查拦下 · F03 r1 §2.3 | 跨平台 `spec.moduleId` 查找未归一斜杠且 `branchOwner` 未将大写 `I` 分支转小写。 | 平台与安装 | 未统一经相对 POSIX 路径索引与大小写归一。 `scripts/test.mjs:100`、`scripts/test-field-regressions.mjs:22` 已核合入 `595139e`。 | 一般 | 已修并进主线 | `scripts/test/field-regressions/field.test.ts`、`scripts/test/field-regressions/gate.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-03-r1-06 | 2026-12-06 | 审查拦下 · F03 r1 §2.4 | 快测自动临时 JSON 通过后未删且捕获异常重复拼接 `U03/U14 ` 前缀。 | 测试与门槛 | 缺自动路径与显式 `--output` 区分及单前缀判断。 `scripts/test-field-regressions.mjs:225,233` 已核合入 `595139e`。 | 一般 | 已修并进主线 | `scripts/test/field-regressions/gate.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-01-r1-01 | 2026-12-06 | 审查拦下 · F01 r1 §1.1 | 投递适配器恢复测试缺对 `devices.peerSendState === 'confirmed'` 的直接断言。 | 测试与门槛 | 只查 `intent(id)` 未直查发件状态落盘。 `apps/engine/test/remote/mail-recovery.test.ts:89` 已核合入 `e8a1140`。 | 一般 | 已修并进主线 | `apps/engine/test/remote/mail-recovery.test.ts` | 第1次（未见同根复现） |
| R-3f-01-r1-02 | 2026-12-06 | 审查拦下 · F01 r1 §2.1 | 冻结端口 `PendingRecovery` `unknown` 分支缺可选原因/证据，`lookup` 缺 `signal`。 | 等待与恢复 | F05/F07 消费端需要区分离线/未知与传递取消信号。 `apps/engine/src/execution/pending-recovery.ts:15` 已核合入 `e8a1140`。 | 一般 | 已修并进主线 | `apps/engine/test/remote/round-recovery.test.ts`、`mail-recovery.test.ts` | 第1次（未见同根复现） |
| R-3f-01-r1-03 | 2026-12-06 | 审查拦下 · F01 r1 §2.2 | `world-runtime.ts`、`mail-routes.ts` 末尾写线程函数使轻量 `server.ts` 静态拉入写线程闭包。 | 模块耦合 | 只在写线程调用的函数放在主线程/路由文件末尾。 `apps/engine/src/runtime/writer-commands.ts`、`writer-config.ts` 已核合入 `e8a1140`。 | 一般 | 已修并进主线 | `apps/engine/test/runtime/world-runtime.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-10-r1-01 | 2026-12-06 | 审查拦下 · F10 r1 §2.1 | `sampleDeliveryTiming` `timing` 分支直接返回、漏断言守护 `errors` 为空会吞异步错。 | 测试与门槛 | `mailbox-proof.ts:486` 提前 `return` 跳过错误集检查。 `apps/supervisor/test/mailbox/mailbox-proof.ts:506` 已核合入 `f3d75da`。 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-3f-10/delivery-timing.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-10-r1-02 | 2026-12-06 | 审查拦下 · F10 r1 §2.2 | `sampleDeliveryTiming` 写死当前源码树路径不利 `confirm` 独立对比候选与健康参照目录。 | 测试与门槛 | 未参数化 `artifactRoot` 动态加载产物目录与代理路径。 `apps/supervisor/test/mailbox/mailbox-proof.ts:33` 已核合入 `f3d75da`。 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-3f-10/delivery-timing.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-10-r1-03 | 2026-12-06 | 审查拦下 · F10 r1 §4.1 | `deliverySample` 缺单侧标记与重复/缺号/溢出/倒序抛错分支的直接覆盖。 | 测试与门槛 | `mailbox-platform.test.ts` 首轮只测了正常路径。 原测试只测测试辅助脚本的路径拼法和毫秒打点，2026-12-09 测试重构删掉，不再保护。 | 一般 | 已修并进主线 | 无（测的是测试工具，已删） | 第1次（未见同根复现） |
| R-3f-10-r1-04 | 2026-12-06 | 审查拦下 · F10 r1 §4.2 | Codex 样本 README 易让读者误以为仓库内 `vendor.cjs` 默认返回 `completed`。 | 测试与门槛 | 文档说明未区分默认打断返回与回归负例临时覆写。 `fixtures/provider-streams/codex/README.md:20` 已核合入 `f3d75da`。 | 一般 | 已修并进主线 | 无（文本核对） | 第1次（未见同根复现） |
| R-3f-02-r1-01 | 2026-12-06 | 审查拦下 · F02 r1 §4、协调410 | `evidence.test.ts` 漏覆盖 `loginObservationFor` 遇 `loginRequired` 拦截分支。 | 测试与门槛 | 冻结契约边界单测缺少该否定断言。由 F04 按协调 410 在 `packages/contracts/test/harness/login-evidence.test.ts:70` 顺手补齐并合入 `43412ff`。 | 一般 | 已修并进主线 | `packages/contracts/test/harness/login-evidence.test.ts` | 第1次（未见同根复现） |
| R-i19-r1-01 | 2026-12-06 | 审查拦下 · i19 r1 §2.1 | 对话及 `inbox.read` 套用老板待办收件人过滤，致岗位间问题/材料卡对可信老板不可见及 `ACCESS_DENIED`。 | 授权与身份 | 把「是不是 Agent 卡（`agentCard`）」与「是否进老板待办（`belongsInInbox`）」混为一层过滤。 `packages/command-runtime/src/inbox-commands.ts:365`、`apps/engine/src/runtime/world-views.ts:142` 已核合入 `cbab3fa`。 | 很高 | 已修并进主线 | `apps/engine/test/organization/organization-notice.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r1-01 | 2026-12-06 | 审查拦下 · F09 r1 §1 | `U06a` B/D 仅测单句自检而未覆 `build()` 完整首装序列，恢复 `0bb12f6` `pnpm test` 仍通过。 | 测试与门槛 | 未把 `build()` 的构建、打包、兼容序列抽为 `stagePackage` 并整段断言。 `RawDeskUpdater/main.swift:389` 已核合入 `4ad2bf5`。 | 高 | 已修并进主线 | `packages/system-integrations/native/macos/updater/Tests/RawDeskUpdaterTests/ArtifactDigestTests.swift`、`install.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r1-02 | 2026-12-06 | 审查拦下 · F09 r1 §2 | `U01`、`U06a`、`U06c` 在 B 门槛用 `it.runIf(...)` 平台跳过，导致 Windows/Linux 跑 B 必败及冷树缺 `xctest`。 | 测试与门槛 | `fixtures` 与 `test-field-regressions.mjs` 缺适用平台声明，`test.mjs` 缺 `fixture` 触发 `buildTestFixtures`。 `scripts/test-field-regressions.mjs:86`、`scripts/test.mjs:81` 已核合入 `4ad2bf5`。 | 高 | 已修并进主线 | `scripts/test/field-regressions/field.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r1-03 | 2026-12-06 | 审查拦下 · F09 r1 §3 | `RawDeskUpdater` macOS 首装续做分支先 `seal(builds[0])` 再验签且未用 `publishedEnvelope` 拒符号链接。 | 平台与安装 | 首装续装路径顺序与目标封装路径不一致。 `RawDeskUpdater/main.swift:550`（`resumeFirstMacVersion`）已核合入 `4ad2bf5`。 | 中高 | 已修并进主线 | `ArtifactDigestTests.swift`（`testResumeMacValidatesBeforeSealing`） | 第1次（未见同根复现） |
| R-3f-09-r1-04 | 2026-12-06 | 审查拦下 · F09 r1 §4 | `validateDesktopStyleInputs` 缺盘符相对拦截、用 `startsWith` 且 `package-macos.mjs` 顶层强拉 `@electron/fuses`。 | 平台与安装 | 跨平台路径检查不完整且纯边界函数与打包副作用耦在同一文件。 `scripts/desktop-style-inputs.mjs` 已核合入 `4ad2bf5`。 | 一般 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r1-05 | 2026-12-06 | 审查拦下 · F09 r1 §5 | `install.slice.test.ts` 向受控源码写 `RawDeskInstance.swift`、泄漏 `target/swift-updater` 且耗时 23.5s 贴近 24s 超时。 | 测试与门槛 | `packageMac` 直接操作仓库目录而非隔离临时目录。 `scripts/package-macos.mjs:45` 已核合入 `4ad2bf5`。 | 高 | 已修并进主线 | `packages/system-integrations/test/install/install.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r1-06 | 2026-12-06 | 审查拦下 · F09 r1 §6 | `U07b` 预期由被测实现自算，且 `macDesktopInputs`/越界拒绝/架构拒错三条新分支零执行。 | 测试与门槛 | 用例断言复用实现输出及边界分支缺测试覆盖。 `packages/system-integrations/test/install/packaging-and-install.test.ts:61` 已核合入 `4ad2bf5`。 | 中高 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r2-01 | 2026-12-06 | 审查拦下 · F09 r2 §1 | 将 `packageMac` 移入 `Toolchain` 隔离 `HOME` 后丢失 pnpm 存储/缓存与 `COREPACK_HOME`，导致常规 C/D 必败并联网。 | 测试与门槛 | 子进程清环境后未透传本地离线存储路径与 `COREPACK_ENABLE_NETWORK=0`。 `packages/system-integrations/test/install/install.slice.test.ts:32` 已核合入 `4ad2bf5`。 | 高 | 已修并进主线 | `packages/system-integrations/test/install/install.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-09-r2-02 | 2026-12-06 | 审查拦下 · F09 r2 §2 | `U01` B 用例未顺带调用 `testResumeMacValidatesBeforeSealing` 守护 macOS 续封顺序。 | 测试与门槛 | B 用例仅跑发布目录测试。 `packages/system-integrations/test/install/packaging-and-install.test.ts:33` 已核合入 `4ad2bf5`。 | 一般 | 已修并进主线 | `packages/system-integrations/test/install/packaging-and-install.test.ts` | 第1次（未见同根复现） |
| R-3f-06-r1-01 | 2026-12-06 | 审查拦下 · F06 r1 §2.1-2.3、协调413 | BLOCKED 漏盘点 `session-handoff.ts`、`session.ts`/`child-observations.ts` 与 `vendor-adapter.ts` `initialize()` 三处必经窄写窗。 | 版本与契约兼容 | 常驻第 2 轮复制检查点与 Codex/agy 初始化观测未透传 `resumeEvidence` 相关字段，经协调 413 一次放行。 `apps/driver-host/src/session.ts:223`、`vendor-adapter.ts:200`、`session-handoff.ts:15` 已核合入 `333d22a`。 | 高 | 已修并进主线 | `apps/supervisor/test/slice-3f-06/claude.slice.test.ts`、`apps/driver-host/test/stage-3/task-3f-06/agy.test.ts` | 第1次（未见同根复现） |
| R-3f-06-r2-01 | 2026-12-06 | 审查拦下 · F06 r2 §2.1 | Claude 在 `claudeOpened`（用 `init.model`）与 `prepareResume`（回退 `launch.model`）计算不同 `executionDigest`，模型别名时必拒接续并丢元数据。 | 版本与契约兼容 | 初始化与重连可观测集不一致却共同参与不可变摘要。 `packages/driver-claude/src/capabilities.ts:52,84` 统一按 `launch.model` 计算，已核合入 `333d22a`。 | 很高 | 已修并进主线 | `packages/driver-claude/test/stage-3/task-3f-06/semantics.test.ts`、`apps/supervisor/test/slice-3f-06/claude.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-06-r2-02 | 2026-12-06 | 审查拦下 · F06 r2 §2.2 | `claudeLaunchSemantics` 漏剔 `--append-system-prompt` 且对 `--k=v` 写法和开关顺序敏感。 | 版本与契约兼容 | 非执行开关和参数写法/排列进入不可变摘要，重复命中 `R-i16-r1-01`/`R-i17-r1-01` 同根。 `packages/driver-claude/src/capabilities.ts:26` 已核合入 `333d22a`。 | 高 | 已修并进主线 | `packages/driver-claude/test/stage-3/task-3f-06/semantics.test.ts` | Claude 非执行语义开关进入原摘要 · 第3次 |
| R-3f-06-r2-03 | 2026-12-06 | 审查拦下 · F06 r2 §2.3 | `agyResumeEvidence` 对 `configOptions` 使用 `localeCompare` 排序存在跨区域不确定性。 | 平台与安装 | 未按与 `canonicalJson` 一致的码位序排序。 `packages/driver-agy/src/capabilities.ts:63` 已核合入 `333d22a`。 | 一般 | 已修并进主线 | `packages/driver-agy/test/stage-3/task-3f-06/semantics.test.ts` | 第1次（未见同根复现） |
| R-3f-06-r2-04 | 2026-12-06 | 审查拦下 · F06 r2 §4.1-4.2 | `display` 切片未造旧摘要分歧、`version-resume` 非重连拒绝零执行及 agy 初始化/元数据断言待补。 | 测试与门槛 | 夹具双代旧摘要未实质分歧且新分支缺少直击单测。 `apps/supervisor/test/stage-3/task-3f-06/prepare.test.ts`、`slice-3f-06/mailbox-chain.ts`、`driver-host/test/stage-3/task-3f-06/agy.test.ts` 已核合入 `333d22a`。 | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-06/prepare.test.ts`、`apps/driver-host/test/stage-3/task-3f-06/agy.test.ts` | 第1次（未见同根复现） |

### 12 月 7 日 · Stage-3F 审查（F04、F11、F05、F07、del2、del1、F08）

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| R-3f-04-r1-01 | 2026-12-07 | 审查拦下 · F04 r1 §1 | Claude 限流/耗尽与 Codex 点继续被 `observeAccountStatus` 用历史 `priorQuota` 覆回停机态，致 Stage-2 切片失败并永久卡死。 | 岗位任命与登录 | `unknown` 探测与老板显式继续/冷却到期复用同一被动阈值覆写分支。 `packages/domains/occupancy/src/account-status.ts:78`、`apps/engine/src/execution/account-recovery.ts:561` 已核合入 `43412ff`。 | 极高 | 已修并进主线 | `apps/engine/test/agents/login.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-04-r1-02 | 2026-12-07 | 审查拦下 · F04 r1 §2 | `applyAccountBalance` 收到常规额度恢复且无 `credits` 的更新快照后不再清除陈旧 `credits`。 | 岗位任命与登录 | 直接展开保留 `...row` 而未跟踪余额清除时间戳与完整快照。 `apps/engine/src/execution/account-recovery.ts:347` 已核合入 `43412ff`。 | 高 | 已修并进主线 | `apps/engine/test/agents/login.test.ts`、`apps/supervisor/test/stage-2/task-wire/mailbox-accounts.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-04-r1-03 | 2026-12-07 | 审查拦下 · F04 r1 §3 | `worldAgentProfiles` 与 `agents.list` 把 `source: 'unavailable'` 残缺绑定计入有效放置与刷新归属。 | 岗位任命与登录 | 仅检查 `appointed.selection` / `appointment.binding` 非空而未核对 `source`。 `apps/engine/src/execution/agent-commands.ts:43,200` 已核合入 `43412ff`。 | 一般 | 已修并进主线 | `apps/engine/test/agents/login.test.ts` | 第1次（未见同根复现） |
| R-3f-04-r1-04 | 2026-12-07 | 审查拦下 · F04 r1 §4 | Windows 自动发现档案在某次扫描暂缺后重扫遇大小写或尾斜杠变体时会新建重复 `local-agent-*` 键。 | 岗位任命与登录 | `agent-inventory` 只查上轮 `localAgents` 未回查已存 `discovered` 档案，再次命中 `R-i17-r1-06`/`R-i17-r2-02` 同根。 `apps/supervisor/src/agent-inventory.ts:43` 已核合入 `43412ff`。 | 中高 | 已修并进主线 | `apps/supervisor/test/agents/windows-install-inventory.test.ts` | Windows 同一登录目录按原字符串比较 · 第3次 |
| R-3f-04-r1-05 | 2026-12-07 | 审查拦下 · F04 r1 §5 | `captureAccountSample` 对省略 `authenticated` 字段的旧探测样本口径与 `recheckAccountWake` 不一致。 | 岗位任命与登录 | `captureAccountSample` 未在核实同主体后回退 `observed.authenticated ?? true`。 `apps/engine/src/execution/account-recovery.ts:484` 已核合入 `43412ff`。 | 一般 | 已修并进主线 | `apps/engine/test/agents/login.test.ts` | 第1次（未见同根复现） |
| R-3f-04-r1-06 | 2026-12-07 | 审查拦下 · F04 r1 §6 | `probeHostAccount` 对 Stage-1 根手写档案仍硬比对 `String(account.version)` 而非 `accountConfigVersion`。 | 岗位任命与登录 | 与 `account-config.ts` 修订字段口径脱节。 `apps/supervisor/src/account-probe.ts:40` 已核合入 `43412ff`（相关根旧分支后交 `del1`/`del3` 收口）。 | 中高 | 已修并进主线 | `apps/supervisor/test/agents/profile-probe.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-01 | 2026-12-07 | 审查拦下 · F11 r2 §1.1 | `runPerformance` 与 `identify` 的本地证明留在 `/tmp`，未进入仓库 B 测试。 | 测试与门槛 | `performance.test.ts` 未直接执行测速调度主入口与产物识别逻辑。 `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts:84` 已核合入 `f280e38`。 | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-02 | 2026-12-07 | 审查拦下 · F11 r2 §2.1 | `identify()` 在 Windows 上未先归一相对路径分隔符，致入口文件重复哈希、排序失真及盘符尾斜杠 `ENOENT`。 | 平台与安装 | `files` 与 `entries` 在 `Set`/`.sort()` 后才替换反斜杠及使用 `slice(length+1)`。 `scripts/test-3f-performance.mjs:19` 已核合入 `f280e38`。 | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-03 | 2026-12-07 | 审查拦下 · F11 r2 §2.2 | `summarizeBatch()` 对缺失数组字段与 `-Infinity` 未先守卫，畸形输入抛出原生 `TypeError`。 | 测试与门槛 | 在判别数组与 `Number.isFinite(startedMs)` 前直接调用 `.map`/比较。 `scripts/test-3f-performance.mjs:60` 已核合入 `f280e38`。 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-04 | 2026-12-07 | 审查拦下 · F11 r2 §2.3 | `performance-receive.cjs` 命中首条创建命令后未卸载已绑定的 `line` 监听。 | 测试与门槛 | 仅恢复 `readline.createInterface` 未清理现有 reader 监听器。 `apps/supervisor/test/performance/create-receive.cjs:7` 已核合入 `f280e38`。 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-05 | 2026-12-07 | 审查拦下 · F11 r2 §3.1 | `identify()` 包含未约定、无文档及无测试的 `performance-artifact.json` 分支。 | 测试与门槛 | 首版自添约定外归档形态，经审查删去。 `scripts/test-3f-performance.mjs:32` 已核合入 `f280e38`。 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts` | 第1次（未见同根复现） |
| R-3f-11-r2-06 | 2026-12-07 | 审查拦下 · F11 r2 §4.1 | `performance.slice.test.ts` 在常规 `pnpm test` 默认跑 3 批并靠绝对墙钟硬判，超 30s 且负载下必挂 C。 | 测试与门槛 | 把独立时隙三批阈值强塞入并行整仓切片。 `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts:26` 改默认 1 批，已核合入 `f280e38`。 | 高 | 已修并进主线 | `apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-05-r1-01 | 2026-12-07 | 审查拦下 · F05 r1 §1、协调418 | `final-reader.ts` 在读 Worker 退出后永久缓存失效 client，`final-reader.slice.test.ts` 失败且阻塞 K214 读端恢复。 | 等待与恢复 | `startWorldThread` 屏蔽 `Worker` 退出事件使 `finalReaders` 不摘除失效实例，裁决 418 放行窄写窗。 `apps/engine/src/runtime/final-reader.ts:70` 已核合入 `ea29b4d`。 | 高 | 已修并进主线 | `apps/engine/test/reads/final-reader.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-05-r1-02 | 2026-12-07 | 审查拦下 · F05 r1 §2 | `final-collection.ts` 遇技术读错后若期间未有新来源提交，归档循环永久停机不再恢复。 | 等待与恢复 | `collect()` `.catch` 仅看当前扫描 `source.aborted` 未设退避重试定时器。 `apps/engine/src/runtime/final-collection.ts:124` 已核合入 `ea29b4d`。 | 高 | 已修并进主线 | `apps/engine/test/memory/pending-collection.test.ts` | 第1次（未见同根复现） |
| R-3f-05-r1-03 | 2026-12-07 | 审查拦下 · F05 r1 §3 | `schedule.ts` `configured` 漏查 `execution.pendingAccountRecheck`，账号恢复 `available` 后若首探消失则原岗永久卡死。 | 等待与恢复 | 仅检查停机状态行导致探测失败后无 `polling` 续核。 `apps/engine/src/execution/schedule.ts:296` 已核合入 `ea29b4d`。 | 高 | 已修并进主线 | `apps/engine/test/agents/account-probe.test.ts` | 第1次（未见同根复现） |
| R-3f-05-r1-04 | 2026-12-07 | 审查拦下 · F05 r1 §5、协调418 | `dispatch.markUnconfirmed` 自身未拦 `terminated` 终态，`open-round.ts:398` 迟到断连可复活已放弃轮。 | 等待与恢复 | 只靠调用方各自守卫，核心函数缺 `attempt.state === 'terminated'` 拦截，裁决 418 放行。 `apps/engine/src/execution/dispatch.ts:210` 已核合入 `ea29b4d`。 | 高 | 已修并进主线 | `apps/engine/test/rounds/host-exit.test.ts` | 第1次（未见同根复现） |
| R-3f-05-r2-01 | 2026-12-07 | 审查拦下 · F05 r2 §三.1 | 返工回应 r1 建议时往待删除的 `sessionBoundaryId` 版本交接机制新增守卫和专测，违反首发前删除口径。 | 版本与契约兼容 | 未及时按 2026-12-07 新规剥离待删机制的增量保护。 `apps/engine/src/execution/wake.ts:70` 等已按 r2 撤回并合入 `ea29b4d`。 | 中高 | 已修并进主线 | `apps/engine/test/rounds/wait-receipt.test.ts` | 第1次（未见同根复现） |
| R-3f-07-r1-01 | 2026-12-07 | 审查拦下 · F07 r1 §2 | `decideApproval` 用 `worldCommit('approvals.findReceipt', ...)` 误开写事务，交接窗 `WRITE_CONFLICT` 且撤权令牌绕过拒绝审计。 | 授权与身份 | 查询已有回执误走写事务与放置鉴权早抛。 `apps/engine/src/execution/approval-commands.ts:216` 改为预编译只读 SQL 并统一经 `executeApprovalOwnerChange` 审计，已核合入 `6fd7476`。 | 很高 | 已修并进主线 | `apps/engine/test/approvals/peer-approval.test.ts` | 第1次（未见同根复现） |
| R-3f-07-r1-02 | 2026-12-07 | 审查拦下 · F07 r1 §3 | 新增了 `supportsLookup=false` 旧版对端与 `legacy sender` 跨版本互通测试，违反首发前无新旧版本口径。 | 版本与契约兼容 | 测试用例额外构造已明确放弃的邻版兼容场景。 `apps/engine/test/mailbox/peer-mail-recovery.test.ts`、`fxa/mail.test.ts` 已按 r1 删改并合入 `6fd7476`。 | 中高 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail-recovery.test.ts`、`apps/engine/test/mailbox/peer-mail-cancellation.test.ts` | 第1次（未见同根复现） |
| R-3f-07-r1-03 | 2026-12-07 | 审查拦下 · F07 r1 §4,5,7、协调422 | `task-9/peer-mail.test.ts` 导入编译产物、`peerManagedTool` 错 `consumptionId` 缺负测及三处写窗/老测试改写待登记放行。 | 测试与门槛 | 跨包导入已构建 `target` 且写面例外未完成协调与回复登记。协调 422 放行、`peer-mail.test.ts:47`、`approval.test.ts:122` 已核合入 `6fd7476`。 | 一般 | 已修并进主线 | `apps/engine/test/mailbox/peer-mail.test.ts`、`task-3f-07/approval.test.ts` | 第1次（未见同根复现） |
| R-3f-del2-r1-01 | 2026-12-07 | 审查拦下 · del2 r1 §三.1、协调423 | `limits.ts` 仍留 `windowResetAtMs` 与 `isPriorWindow` `cycle===undefined` 旧回退分支及调用点。 | 版本与契约兼容 | 为已删无 `cycle` 预留保留的兼容分支。 `packages/domains/budget/src/limits.ts:57,92-102`、`reserve.ts:186,245`、`settle.ts:64,116` 已并入并行 `del3` 清理。 | 一般 | 未修 | 无（`del3-待并入.md` #1，交 `del3` 清理中） | 第1次（未见同根复现） |
| R-3f-del2-r1-02 | 2026-12-07 | 审查拦下 · del2 r1 §三.2、协调423 | `world.sql` `inbox_time_update` 触发器仍留 `json_remove(..., '$.legacyResolved')`。 | 版本与契约兼容 | `del1` 已删 `inbox-commands` 读端，DDL 触发器清理并入并行 `del3`。 `packages/sqlite-store/migrations/world.sql:725` | 一般 | 未修 | `packages/sqlite-store/test/world-db/schema-ddl.test.ts`（`del3-待并入.md` #2，交 `del3` 清理中） | 第1次（未见同根复现） |
| R-3f-del2-r1-03 | 2026-12-07 | 审查拦下 · del2 r1 §三.3,§四.1 | `world-db.ts:47` 旧库拒收文案夹带 `schema version` 及 `install.slice.test.ts:43` 残留已废弃 `pnpm` 键。 | 读写投影与控制入口 | 老板错误文案含英文内部术语与测试夹具余留字段。由调度提交 `7737f9b` 并入 `573bb36`。 | 一般 | 已修并进主线 | `packages/sqlite-store/test/world-db/schema-ddl.test.ts`、`packages/system-integrations/test/install/install.slice.test.ts` | 第1次（未见同根复现） |
| R-3f-del1-r1-01 | 2026-12-07 | 审查拦下 · del1 r1 §1 | 误删覆跨世界 `worldId` 零写入拒绝、`world` 范围 `WRITE_CONFLICT` 与 `budget.read` 的唯一端到端测试 `legacy-ownership.test.ts`。 | 测试与门槛 | 误判测试只测旧形状而整文件删除。 `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts` 已按 r2 原样恢复并合入 `9508d0d`。 | 高 | 已修并进主线 | `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts` | 第1次（未见同根复现） |
| R-3f-del1-r1-02 | 2026-12-07 | 审查拦下 · del1 r1 §3,4,5 | `admit-round.ts` 保留 `?? prices?.(...)` 旧价格回退、`occupancy-commands.ts:68` 留死代码及 3 处测试导入/命名残留。 | 版本与契约兼容 | 清理不彻底。 `packages/command-runtime/src/admit-round.ts:32`、`occupancy-commands.ts:68` 等已按 r2 清理合入 `9508d0d`（`U17` 及 F05 项交 `del3`）。 | 一般 | 已修并进主线 | `apps/engine/test/handoff/peer-placement.test.ts`、`apps/supervisor/test/agents/profile-probe.test.ts` | 第1次（未见同根复现） |
| R-3f-08-r1-01 | 2026-12-07 | 审查拦下 · F08 r1 §1 | 同事务提交多段发言时前段推进 `speechWatermark` 致当前段草稿永不清，且 `roundClosure` 按字符串 `id` 排序。 | 读写投影与控制入口 | 循环内提前更新 `speechWatermark` 且 SQL 未按写入 `rowid` 排序。 `apps/engine/src/runtime/round-updates.ts:69,171` 已核合入 `4eecf60`。 | 高 | 已修并进主线 | `apps/engine/test/reads/speech-drafts-and-mcp.test.ts` | 第1次（未见同根复现） |
| R-3f-08-r1-02 | 2026-12-07 | 审查拦下 · F08 r1 §2 | 前段提交时 `committed()` 删 `draft.published` 而非直接发布新段，致订阅端先推 `draftCleared: true` 闪烁。 | 读写投影与控制入口 | 新段仍在 35ms 节流时清空已发布草稿并连发双通知。 `apps/engine/src/runtime/round-updates.ts:95,189` 已核合入 `4eecf60`。 | 中高 | 已修并进主线 | `apps/engine/test/reads/speech-drafts-and-mcp.test.ts` | 第1次（未见同根复现） |
| R-3f-08-r1-03 | 2026-12-07 | 审查拦下 · F08 r1 §3 | Claude `streamDrafts` 在重试流和带 `msg.error` 的 `assistant` 帧下泄漏或重复产出正式发言。 | 厂商协议 | 收到新 `message_start` 未清旧 `streamDrafts` 且 `assistant` 清草稿分支误设 `!msg.error` 条件。 `packages/driver-claude/src/events.ts:210,235` 已核合入 `4eecf60`。 | 高 | 已修并进主线 | `apps/driver-host/test/sessions/vendor-receipts-and-speech.test.ts` | 第1次（未见同根复现） |
| R-3f-08-r1-04 | 2026-12-07 | 审查拦下 · F08 r1 §4,5 | Codex `turn/completed` 刷出残余草稿与 `driver.terminal` 共用 `header.requestId`，且迟到通知遗留空 `speechDrafts` Map。 | 厂商协议 | `turnObservations` 未派生独立 `requestId` 且无条件 `set` 空 Map。 `packages/driver-codex/src/events.ts:164`、`app-server.ts:252` 已核合入 `4eecf60`。 | 高 | 已修并进主线 | `apps/driver-host/test/sessions/vendor-receipts-and-speech.test.ts` | 第1次（未见同根复现） |
| R-3f-08-r1-05 | 2026-12-07 | 审查拦下 · F08 r1 §6,7,8,9 | D 读侧切片缺 Engine 重启与 `U07d`/`U08`/`U09`/`U15`、`stream.ts`/`field.test.ts` 断言未证实及 `proof.red` 未查史。 | 测试与门槛 | 首轮切片仅单进程空跑且多处测试过松。 `apps/engine/test/reads/views.slice.test.ts`、`stream.ts`、`field.test.ts` 已在 `4eecf60` 补齐。 | 高 | 已修并进主线 | `apps/engine/test/reads/views.slice.test.ts`、`apps/supervisor/test/hosts/stream.ts` | 第1次（未见同根复现） |
| R-3f-08-r2-01 | 2026-12-07 | 审查拦下 · F08 r2 §二.1、协调447/448 | `RoundUpdates.committed()` 的 `superseded` 分支未在外层拦截 `commitSequence <= draft.speechWatermark` 迟到提交。 | 读写投影与控制入口 | `beforeWatermark` 只在内层 `else` 判断，同文本或迟到通知在窄竞态可误 `shift()` 或提前换段。`F08b`（`9fe2e9d`）将 `commitSequence > draft.speechWatermark` 移至外层统一拦截迟到提交。 `apps/engine/src/runtime/round-updates.ts:170` 已核合入 `9fe2e9d`。 | 一般 | 已修并进主线 | `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`（两条迟到 `speechBodies` 单测） | 第1次（未见同根复现） |
| R-3f-08-r2-02 | 2026-12-07 | 审查拦下 · F08 r2 §二.2、协调447/448 | D 层切片 `client.subscribe(...)[Symbol.asyncIterator]()` 惰性建连致 `activity.subscribe` 走提交后首读追平而非在线广播唤醒。 | 测试与门槛 | 写入前未先消费首帧导致订阅尚未停在等待点。`F08b`（`9fe2e9d`）于写入前消费 `roleSnapshot`/初始事件并先挂 `next()` 确保在线唤醒。 `apps/engine/test/reads/views.slice.test.ts:144-147`、`apps/supervisor/test/hosts/stream.ts:147-160` 已核合入 `9fe2e9d`。 | 一般 | 已修并进主线 | `apps/engine/test/reads/speech-drafts-and-mcp.test.ts`、`apps/engine/test/reads/views.slice.test.ts`、`apps/supervisor/test/hosts/stream.ts` | 第1次（未见同根复现） |

## 门槛

| 编号 | 发现日期 | 来源及出处 | 现象 | 类别 | 根因及主线位置 | 严重度 | 状态 | 回归测试 | 是否复发 |
|---|---|---|---|---|---|---|---|---|---|
| K014 | 未载 | 门槛 · 协调14 | 选目录窗口被结束却登记了默认下载目录。 | 消息与事务 | 桌面选择退出缺取消分支。开源仓不含该桌面实现。 闭源桌面 shell.ts／chooseWorkspace（f9093e7 无此文件）（F07 复核：缺取消时闭源原回执及产品仓复测） | 很高 | 不确定 | 无 | 第1次（未见同根复现） |
| K015 | 未载 | 门槛 · 协调15 | 早期桌面分发包保留默认 Electron 开关。 | 平台与安装 | 打包路径没有落已定 fuse 配置。 `scripts/package-macos.mjs:80`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K050 | 未载 | 门槛 · 协调50 | 使用默认官方目录的 Claude 误当未登录。 | 岗位任命与登录 | 总设配置目录且运行环境缺用户名。 `packages/driver-claude/src/sdk.ts:137` | 高 | 已修并进主线 | `packages/driver-claude/test/sdk/login-env.test.ts` | 第1次（未见同根复现） |
| K051 | 未载 | 门槛 · 协调51 | 失败终态不带规范错误时原轮一直进行中。 | 等待与恢复 | 校验失败未转待核对，预留与对外状态没有出口。 `apps/engine/src/execution/ingest.ts:69`（原文缺失，定位到当前职责） | 高 | 不确定 | 无 | 第1次（未见同根复现） |
| K054 | 未载 | 门槛 · 协调54 | 树代理晚于厂商启动，首条输入时还不能调用工作工具。 | 厂商协议 | 原 MCP 地址在启动前未知，未在同一 SDK 会话更新。 `packages/driver-claude/src/sdk.ts:198`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K058 | 未载 | 门槛 · 协调58 | 并行跑受管工具与多实例用例时超时。 | 测试与门槛 | 实进程用例继承 Vitest 五秒默认保护。 `apps/supervisor/test/install/instance-isolation.slice.test.ts:196` | 一般 | 已修并进主线 | `apps/supervisor/test/install/instance-isolation.slice.test.ts` | 第1次（未见同根复现） |
| K100 | 未载 | 门槛 · 协调100 | 冻结契约让旧工作区出现 422 处编译错误。 | 版本与契约兼容 | 将原本必需的业务、目录字段改成可选，使全部旧调用者跟改。 `packages/contracts/schema/base.json:139` | 架构警报 | 已修并进主线 | `apps/engine/test/stage-2/task-1/legacy-ownership.test.ts` | 第1次（未见同根复现） |
| K101a | 未载 | 门槛 · 协调101 | 换版或退版后空闲 Claude 的下一轮被换成新会话。 | 版本与契约兼容 | 空闲树退出与厂商原会话恢复尚未接上。 `apps/supervisor/src/runtime/session-version.ts:310` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 第1次（未见同根复现） |
| K101b | 未载 | 门槛 · 协调101 | 测试继承运行实例环境。 | 测试与门槛 | 夹具未从独立实例和环境开始。 `apps/supervisor/test/install/instance-isolation.slice.test.ts:36`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K101c | 未载 | 门槛 · 协调101 | 桌面发信不点名、不能在原行动纠偏。 | 读写投影与控制入口 | 缺桌面控制面绑定，当前引擎公开边界见轮活动。 `packages/sqlite-store/src/role-activity-read.ts:223`（原文缺失，定位到当前职责） | 中高 | 不确定 | 无 | 第1次（未见同根复现） |
| K101d | 未载 | 门槛 · 协调101 | 窗口里无换版状态和退版入口。 | 读写投影与控制入口 | 早期桌面接线明确延后，CLI 提供控制。 `apps/cli/src/runtime.ts:7`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114a | 未载 | 门槛 · 协调114 | 动作明细里同一工具调用出现两遍。 | 读写投影与控制入口 | 活动投影重复。原报告丢失，当前观察点在轮活动读侧。 `apps/engine/src/execution/round-activity.ts:164`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114b | 未载 | 门槛 · 协调114 | 预算页看不到账号额度账。 | 读写投影与控制入口 | 旧桌面没有消费额度视图，当前仓仅有预算读口。 `packages/domains/budget/src/limits.ts:94`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114c | 未载 | 门槛 · 协调114 | 领单冲突时不知道哪个字段要改。 | 读写投影与控制入口 | 领取的版本冲突未在错误中定位字段。 `packages/command-runtime/src/assignment-commands.ts:378`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114d | 未载 | 门槛 · 协调114 | 老板审批条目里读不到仓库和 PR。 | 读写投影与控制入口 | 确认卡没有投影原动作的仓库与变更目标。 `apps/engine/src/execution/approval-commands.ts:76`（原文缺失，定位到当前职责） | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114e | 未载 | 门槛 · 协调114 | 插话显示一段原始 JSON。 | 读写投影与控制入口 | 旧桌面未把插话回执转成可读内容。 闭源桌面。开源读侧 `packages/sqlite-store/src/role-activity-read.ts:1` | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K114f | 未载 | 门槛 · 协调114 | 岗位名称显示成内部编号。 | 读写投影与控制入口 | 旧桌面未将岗位号映射为组织名。 闭源桌面。开源组织读侧 `apps/engine/src/server.ts:182` | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K119 | 2026-12-04 | 门槛 · 协调119 | 多门槛并跑时启动器、外部不可用和受管工具用例轮流超时。 | 测试与门槛 | 整仓并发与文件装入时计算的有效期使断言取决于机器负载，复测见120、123。 `packages/system-integrations/test/managed-tools/managed-tools.slice.test.ts:24` | 一般 | 已修并进主线 | `packages/system-integrations/test/managed-tools/managed-tools.slice.test.ts` | 第1次（未见同根复现） |
| K208a | 2026-12-04 | 门槛 · 协调208 | 正式矩阵六组全在管道停止读处超时。 | 等待与恢复 | 归档暂停连带阻塞控制、绝对等待及拆组顺序。协议流量和采样共享等待。 `apps/supervisor/test/stage-2/task-wire/pressure-proof.mjs:30` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/pressure-watchdog-proof.mjs` | 第1次（未见同根复现） |
| K208b | 2026-12-04 | 门槛 · 协调208 | 压力门槛结束后发现 56 个孤儿。 | 测试与门槛 | 临时根删了，树代理与模拟厂商仍活着。213、217 又有残留。 `apps/supervisor/test/stage-2/pressure-matrix.ts:54` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/teardown-proof.mjs` | 夹具结束未按本次进程树回收 · 第2次 |
| K214 | 2026-12-04 | 门槛 · 协调214 | 归档用到 1 GiB 后驱动水位前进，引擎归档停住。 | 等待与恢复 | 归档确认连接没有结束，正式压力后用两树复现。e71093d 改为有结束的往返。 `apps/engine/src/execution/archive.ts:20` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/replay-gib-proof.mjs` | 第1次（未见同根复现） |
| K217 | 2026-12-04 | 门槛 · 协调217 | 一个矩阵要写到 90 GiB，数小时后才能发现下一层问题。 | 测试与门槛 | 把全额背压、树数、慢盘及备份叠加在同一场景。 `apps/supervisor/test/stage-2/pressure-matrix.ts:460` | 一般 | 已修并进主线 | `apps/supervisor/test/stage-2/task-wire/pressure-proof.mjs` | 第1次（未见同根复现） |
| K218 | 2026-12-04 | 门槛 · 协调218 | 100 树组老板的审批挑战排队超过 60 秒过期。 | 性能与资源 | 采样仅来自超本阶段规模的同机负载。尚无正常规模下的因果定位。 观察点 `apps/supervisor/test/stage-2/pressure-matrix.ts:1`，生产根因未证 | 一般 | 不确定 | 无 | 第1次（未见同根复现） |
| K225 | 2026-12-05 | 门槛 · 协调225 | 首装续做实际成功却被判失败。 | 测试与门槛 | 卸载 launchd 后立即断言，没等系统完成。 现有安装边界 `apps/supervisor/src/launchd.ts:1`，原验收脚本在任务目录 | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| G307 | 2026-12-05 | 门槛 · 协调307 | 审查进程已经完成，监视器仍空等一到两小时。 | 测试与门槛 | 流水线只观察启动之后出现的新文件，错过已有结果。 外部流水线监视脚本（f9093e7 无该脚本及行号。协调307已更正） | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| G19a | 2026-12-05 | 门槛 · 协调316、s3-19 回复「门槛修复」、f54e589 | 老板打断一个远端岗位的审批后，别的岗位也被唤醒。 | 读写投影与控制入口 | 打断沿用广播决定的回调。按原操作号查执行机、只通知对应控制器后，另一岗位的通知数为零。 `apps/engine/src/execution/work-commands.ts:175` | 中高 | 已修并进主线 | `apps/engine/test/approvals/remote-approval.test.ts` | 第1次（未见同根复现） |
| G315 | 2026-12-05 | 门槛 · 协调315、整体审查§5 | 一轮门槛结束时仍有四个测试进程。 | 测试与门槛 | 记录仅确认清理，未锁定哪一次启动缺少回收。 生产夹具边界 `apps/supervisor/test/mailbox/mailbox-proof.ts:114`，四个进程的创建点未保存 | 一般 | 不确定 | 无 | 未锁定启动源的门槛残留进程 · 第1次 |
| G22 | 2026-12-06 | 门槛 · 22 回复「门槛修复」 | 合入后的 23 个原有分配和版本用例找不到清单锁程序。 | 平台与安装 | Unix 查找也被改成只看空的临时版本目录。修正后审查另抓到相反方向的候选目录边界。 `apps/supervisor/src/inventory.ts:99` | 高 | 已修并进主线 | `apps/supervisor/test/stage-2/task-28/session-version.slice.test.ts` | 第1次（未见同根复现） |
| G335 | 2026-12-06 | 门槛 · 协调335、337，fxc 回复 | Windows 交叉编译测试目标报四个编译错。 | 测试与门槛 | 压力证明仍用了 Unix 的进程及文件接口，四条诊断属于同一目标。 `apps/tree-proxy/src/control.rs:632` | 中高 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| G338 | 2026-12-06 | 门槛 · 误报04:41、协调338 | 清理脚本把并行任务刚启动 21 秒的代理当孤儿清了。 | 测试与门槛 | 清理没有区分本次试验的子进程和其他仍运行的任务。误报首条原记为来源待查，协调338已更正。 外部流水线 flow.sh（f9093e7 无此文件），仓内夹具边界 `apps/supervisor/test/mailbox/mailbox-proof.ts:114` | 一般 | 已修并进主线 | 无 | 第1次（未见同根复现） |
| G344 | 2026-12-06 | 门槛 · 协调344、i10 回复 | 复放原消费在并行编译时超过五秒，单跑两次通过。 | 测试与门槛 | 测试以固定步长保护等待实际消费，在当时的并发负载下不能区分慢和错。 `apps/engine/test/remote/remote-replay.slice.test.ts:174`。F10（`f3d75da`）按 `(requestId, connectionGeneration, engineLaunchId)` 过滤事件并用里程碑进展续时 | 一般 | 已修并进主线 | `apps/engine/test/stage-3/task-3f-10/replay-progress.test.ts`、`apps/engine/test/remote/remote-replay.slice.test.ts` | 第1次（未见同根复现） |
| G19b | 2026-12-06 | 门槛 · s3-19 回复「本轮整仓门槛修复」、协调324～326 | 断线和重启两条老用例在发布已提交水位时抛错。 | 测试与门槛 | 测试用类型断言省掉正式写线程的通知通道。接真实通道并核对发布水位后，两条原用例通过。 `apps/engine/test/rounds/abandon.test.ts:75` | 一般 | 已修并进主线 | `apps/engine/test/rounds/abandon.test.ts` | 第1次（未见同根复现） |
| Gchain | 2026-12-06 | 门槛 · ichain 回复「门槛修复」 | 派单已走岗位专属会话，旧证明仍在老板会话找轮末回复。 | 测试与门槛 | 用固定抽样会话代替原单的实际会话。按原消息号复核岗位和专属会话，旧的轮末不唤醒约定继续通过。 `apps/engine/test/mailbox/terminal-reply.test.ts:149` | 一般 | 已修并进主线 | `apps/engine/test/mailbox/terminal-reply.test.ts` | 第1次（未见同根复现） |
| Gfault | 2026-12-06 | 门槛 · 误报17:13、协调373 | 不同合入轮中，数据库故障重放超五秒，单跑约 2.9 秒。 | 测试与门槛 | 200 轮真实 SQLite 故障重放在 B 常跑集与其他重任务争用。单文件接近预算。 `packages/sqlite-store/test/transactions/fault-replay.test.ts:25`。F10（`f3d75da`）改为每连接复用一次 `writer` 避开 255 次重复编译触发器，单跑降为 1.56 s（保留 200 步在 B；高并发下见 `G3f-fault-load`） | 一般 | 已修并进主线 | `packages/sqlite-store/test/transactions/fault-replay.test.ts` | 200 轮 SQLite 重放在短门槛争用 · 第1次 |
| Gfault2 | 2026-12-06 | 门槛 · 误报17:31、协调383 | i14 合入时同一故障重放再次超时。 | 测试与门槛 | 与上一轮相同的 200 轮 SQLite 重放仍在常跑集。 `packages/sqlite-store/test/transactions/fault-replay.test.ts:25`。F10（`f3d75da`）同根优化收口（单跑 1.56 s） | 一般 | 已修并进主线 | `packages/sqlite-store/test/transactions/fault-replay.test.ts` | 200 轮 SQLite 重放在短门槛争用 · 第2次 |
| Gfxa | 2026-12-06 | 门槛 · fxa 回复「门槛修复」 | 撤设备后门槛的读取函数报类型错。 | 测试与门槛 | 动态加载真实引擎的两处夹具继续按旧参数位置传入写者。 `apps/engine/src/runtime/device-routes.ts:16` | 中高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-native-permission.slice.test.ts` | 第1次（未见同根复现） |
| Ggit1 | 2026-12-06 | 门槛 · 误报08:12 汇总、协调354 | 首批合入中真实 Git 用例超过五秒，单跑能过。 | 测试与门槛 | 三份用例建仓、启动 Git 及搬文件，与短门槛争用处理器和磁盘。 `apps/supervisor/test/workspaces/git-transfer.test.ts:9`。F10（`f3d75da`）将真实 Git 建仓与移交进程移入 D 切片，B 仅保留无子进程短断言 | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.slice.test.ts`、`apps/supervisor/test/workspaces/git-clean-update.slice.test.ts`、`apps/engine/test/remote/workspaces.slice.test.ts` | 实际 Git 移交被归入短文件门槛 · 第1次 |
| Ggit2 | 2026-12-06 | 门槛 · 误报08:12 汇总、协调356 | i9 合入时原三个 Git 文件再次超时。 | 测试与门槛 | 原三份实进程证明仍在短门槛。负载单跑复核未消除其复发条件。 `apps/supervisor/test/stage-3/task-13/git-clean-update.test.ts:7`。F10（`f3d75da`）同根迁入 D 切片 | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.slice.test.ts`、`apps/supervisor/test/workspaces/git-clean-update.slice.test.ts`、`apps/engine/test/remote/workspaces.slice.test.ts` | 实际 Git 移交被归入短文件门槛 · 第2次 |
| Ggit3 | 2026-12-06 | 门槛 · 协调360 | i7 合入时同三个 Git 测试第三次超时。 | 测试与门槛 | 已有分层问题在下一轮流水线仍然存在。 `apps/engine/test/remote/workspaces-authority.test.ts:36`。F10（`f3d75da`）同根迁入 D 切片 | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.slice.test.ts`、`apps/supervisor/test/workspaces/git-clean-update.slice.test.ts`、`apps/engine/test/remote/workspaces.slice.test.ts` | 实际 Git 移交被归入短文件门槛 · 第3次 |
| Ggit4 | 2026-12-06 | 门槛 · 误报17:31、协调383 | i14 合入时两个原 Git 文件再度超时。 | 测试与门槛 | 移交与干净更新仍按短文件运行。这轮工作区文件没有报错。 `apps/supervisor/test/workspaces/git-transfer.test.ts:9`。F10（`f3d75da`）同根迁入 D 切片 | 一般 | 已修并进主线 | `apps/supervisor/test/workspaces/git-transfer.slice.test.ts`、`apps/supervisor/test/workspaces/git-clean-update.slice.test.ts` | 实际 Git 移交被归入短文件门槛 · 第4次 |
| Gi10 | 2026-12-06 | 门槛 · i10 回复「门槛修复」 | 岗位发给老板的凭据授权卡，按号能读，列表和推送却没有。 | 读写投影与控制入口 | 取启动信的老板身份当作另一条命令生成的授权卡作者。 `packages/command-runtime/src/inbox-commands.ts:365` | 中高 | 已修并进主线 | `apps/engine/test/remote/peer-grants.test.ts` | 第1次（未见同根复现） |
| Gi17a | 2026-12-06 | 门槛 · 协调389、i17 回复「门槛修复」 | 检查收件箱种类的老测试遇到循环内的简写属性时，无法认出实际写入的两种提醒。 | 测试与门槛 | 源码检查器按字面量收集种类，漏解析循环使用处的简写属性。主线已补解析并保留动态字符串拒绝与全集严格相等。 `packages/contracts/test/stage-2/task-i45/inbox-kinds.test.ts:9` 已核合入 1eada77。 | 一般 | 已修并进主线 | `packages/contracts/test/stage-2/task-i45/inbox-kinds.test.ts` | 第1次（未见同根复现） |
| Gi17b | 2026-12-06 | 门槛 · i17 回复「门槛修复」 | 远端 agy 断线和旧宿主的测试都报草稿接收器不可用。 | 测试与门槛 | 远端测试夹具装了轮写者，却漏接正式入口已有的草稿读取与提交序号。 `apps/engine/test/stage-3/task-17/company.ts:61` 已核合入 1eada77。 | 中高 | 已修并进主线 | `apps/supervisor/test/approvals/remote-native-permission.slice.test.ts` | 第1次（未见同根复现） |
| Greg | 2026-12-06 | 门槛 · 门槛入口核对、协调348 | 改了不相干的包时，已有人用出的问题可以一条都没跑却显示本次门槛通过。 | 测试与门槛 | B 有 13 个固定文件，其他回归按包选测。未建立从每个现场编号到必跑断言的清单。 `scripts/test.mjs:89`。F03（`595139e`）建立逐号 `fixtures/field-regressions/U*.json`、B 强制执行、选测与零断言报错；F12 补齐全清单红绿证明校验 | 中高 | 已修并进主线 | `scripts/test/field-regressions/field.test.ts`、`scripts/test/field-regressions/gate.slice.test.ts` | 第1次（未见同根复现） |
| Gspeed | 2026-12-06 | 门槛 · 协调361/384/387/388、i14/ichain 回复 | 组织改动越过首屏速度目标，常规按改动的门槛仍可通过。 | 测试与门槛 | 两项测速已有 Slice，B 选测排除了该后缀，也没有另外强制运行测速。 `scripts/test.mjs:90`。F03（`595139e`）与 F11（`f280e38`）将 U03/U14 纳入每次 B 独立时隙快测及 D 三批/confirm 复核 | 一般 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts`、`apps/supervisor/test/stage-3/slice-i14/performance.slice.test.ts` | 第1次（未见同根复现） |
| G3f-i19-b1 | 2026-12-06 | 门槛 · i19 回复 | `i19` 首轮整仓门槛挂在 3 个改语义的 Stage-2 组织/收件箱旧测试，另 1 条 i17 模拟登录探测并发偶发不可用。 | 测试与门槛 | 旧断言预期非老板组织改名进 open/对话，随授权按 #19 同步替换并单跑复核 i17 用例通过。 `apps/engine/test/organization/organization.test.ts` 已核合入 `cbab3fa`。 | 一般 | 已修并进主线 | `apps/engine/test/organization/organization.test.ts`、`apps/engine/test/organization/organization-notice.test.ts` | 第1次（未见同根复现） |
| G3f-f11-b1 | 2026-12-07 | 门槛 · F11 回复、协调416/417 | `F11` 两轮门槛在共享机正常并发负载（`loadavg 4–15`）下因健康波动区间（0–13ms）及单批冷超 300ms 退出 2。 | 性能与资源 | 以空闲机波动区间在共享机复用且缺「性能待复核」并行 `confirm` 出口；协调 416/417 改为同负载交替相对比较。 `scripts/test-3f-performance.mjs`、`scripts/test-field-regressions.mjs` 已核合入 `f280e38`。 | 中高 | 已修并进主线 | `apps/supervisor/test/stage-3/task-3f-11/performance.test.ts`、`scripts/test/field-regressions/field.test.ts` | 第1次（未见同根复现） |
| G3f-f06-s1 | 2026-12-07 | 门槛 · 误报00:25 | `F06` 合入前两路并发全切片（68 组）有 5 组 6 项在负载下超时/竞态，同一提交单路串行重跑 5/5（10/10）全过（满并发 40/68 作废）。 | 测试与门槛 | 多进程真实切片两路并发下抢占参考机 CPU 与磁盘，单跑全过属负载误报。 `apps/supervisor/test/slice-3f-06/claude.slice.test.ts` 等（`333d22a`） | 一般 | 已修并进主线 | `apps/supervisor/test/slice-3f-06/claude.slice.test.ts` 等 5 份切片单路全过 | 第1次（未见同根复现） |
| G3f-f05-orphan | 2026-12-07 | 门槛 · 误报01:43/01:50/03:40/04:07 | Stage-3F 多轮门槛（`f05` 3、`f04g` 1、`del1` 3+2）结束后各遗留未名测试进程，均已清、来源待查。 | 测试与门槛 | 流水线仅记录清进程数，未锁定具体泄漏用例，再现 `G315` 同类记录缺口。外部流水线清场记录（`误报.md:9,10,14,15`） | 一般 | 不确定 | 无（待锁定启动测试用例） | 未锁定启动源的门槛残留进程 · 第2次 |
| G3f-alloc | 2026-12-07 | 门槛 · 误报03:19、协调427/448 | `F07` 合入前 B 门槛中 `allocation.test.ts` 两路并发 5004ms 超 5s 预算（单跑 3/3 需 4.4–6.1s 本身超预算）。 | 测试与门槛 | 单文件内模拟多轮过载重分配重复拷贝二进制致接近并超出 5 秒单文件上限。`F08b`（`9fe2e9d`）改用 symlink（win32 用 link/copyFile 回退）压降至 2 秒内。 `apps/supervisor/test/capacity/allocation-fixture.ts:22-32` 已核合入 `9fe2e9d`。 | 一般 | 已修并进主线 | `apps/supervisor/test/capacity/allocation.test.ts` | 第1次（未见同根复现） |
| G3f-f07-s1 | 2026-12-07 | 门槛 · 误报02:30/03:28/05:25、协调424/431 | `F05`/`F07`/`F08` 合入前两路并发全切片出现多组负载超时（`del2` 快测冷 344ms 在负载 11 下经 `confirm` 通过），同一提交单路重跑全过。 | 测试与门槛 | 并行负载下多进程切片与全套编译/检验争用 CPU，单跑复核通过（`误报.md:11,13,16`）。 | 一般 | 已修并进主线 | `apps/supervisor/test/slice-3f-06/roundtrip.slice.test.ts` 等单路全过 | 第1次（未见同根复现） |
| G3f-del1-b1 | 2026-12-07 | 门槛 · 协调426/430 | `del1` 首轮 B 因删旧格式导致 `U17` 选中 0，且流动 `build/int2` 致 `U19a 被降级` 时间差误报。 | 测试与门槛 | 作者误改 `U17` 用例后回补（转 `del3`）；调度 `flow.sh` 改为开跑钉住 `INT2` 提交。 `9508d0d` | 一般 | 已修并进主线 | `apps/engine/test/agents/work-directories-and-handoff.test.ts` | 第1次（未见同根复现） |
| G3f-fault-load | 2026-12-07 | 门槛 · F12 开工实测（`loadavg=7.12`） | `F10`（`f3d75da`）将 `fault-replay` 压降至 1.56s 后，F12 开工 B 门槛并行跑常跑集下 `fault-replay.test.ts` 再次 5066ms 超 5s 预算（单跑 1632ms 过）。 | 测试与门槛 | 200 步真实 SQLite 故障重放虽已减掉重复触发器编译，仍在 `loadavg>7` 并行常跑集贴近 5 秒默认超时，产生修后再现。 `packages/sqlite-store/test/transactions/fault-replay.test.ts` | 一般 | 未修 | `packages/sqlite-store/test/transactions/fault-replay.test.ts`（单跑 1.63s 过，待移切片或放宽并行争用） | 200 轮 SQLite 重放在短门槛争用 · 第3次（修后负载再现） |



## 按发现日统计新增记录

| 发现日期 | 真实使用 | 审查拦下 | 门槛 | 合计 | 其中同根再现（按轮） | 首次辨认的根因项 |
|---|---|---|---|---|---|---|
| 未载 | 0 | 66 | 17 | 83 | 0 | 83 |
| 12-04 | 9 | 71 | 6 | 86 | 4 | 82 |
| 12-05 | 4 | 156 | 4 | 164 | 4 | 160 |
| 12-06 | 18 | 166 | 19 | 203 | 16 | 186 |
| 12-07 | 0 | 32 | 7 | 39 | 3 | 36 |
| 合计 | 31 | 491 | 53 | 575 | 27 | 547 |

本表统计当日首次登记的各条记录，再次出现按轮统计（同轮多入口不重复计入同根再现轮次，但在计算首次辨认根因项时扣除所有非首次入口）。`12-06` 真实使用为原 16 项加桌面 #18（`U21`）、#19（`U22`）共 18 项；`12-07` 新增 Stage-3F 审查 32 项（其中 4 项按协调 423/448 交并行 `del3`/`F08b`，标为 `未修`）与门槛 7 项，新增真实使用漏出为 0。

## 按根因类别统计复发

| 根因类别 | 真实使用 | 审查拦下 | 门槛 | 全部记录 | 同根第 2 次及以后（按轮） |
|---|---|---|---|---|---|
| 等待与恢复 | 0 | 56 | 3 | 59 | 4 |
| 岗位任命与登录 | 5 | 26 | 1 | 32 | 6 |
| 版本与契约兼容 | 0 | 32 | 2 | 34 | 2 |
| 模块耦合 | 0 | 19 | 0 | 19 | 1 |
| 测试与门槛 | 1 | 95 | 31 | 127 | 12 |
| 读写投影与控制入口 | 12 | 68 | 10 | 90 | 0 |
| 平台与安装 | 6 | 60 | 2 | 68 | 1 |
| 授权与身份 | 0 | 58 | 0 | 58 | 0 |
| 消息与事务 | 3 | 39 | 1 | 43 | 0 |
| 厂商协议 | 2 | 25 | 1 | 28 | 1 |
| 性能与资源 | 2 | 13 | 2 | 17 | 0 |
| 合计 | 31 | 491 | 53 | 575 | 27 |

下列为具有同一因果条件且在不同发现轮次再现的全部分组。箭头代表发现顺序，斜线分开同一轮的多个入口。多条意见仅因属于同一类别，不能增加此数。

| 同一根因 | 按发生轮次核对 |
|---|---|
| Windows 同一登录目录按原字符串比较 | R-i17-r1-06 → R-i17-r2-02 → R-3f-04-r1-04 |
| 同一登录观测覆盖较新额度 | K180d → K182 |
| 在世界写队列等待跨机往返 | K275a → K292 → R-s3-19-0049-05 |
| 归档一律要求本地收件来源 | K273 → K278b |
| 厂商选择写在宿主而非驱动声明 | K185b → R-s3-overall-07 |
| 接班后仍找原宿主做单停 | K205 → K209a |
| 建岗没有继承创建者任命 | K226h → U20 |
| 开轮类入口只在工作范围查任命 | U19b → R-ichain-r1-02 / R-ichain-r1-04 |
| 无参任命查询另写回查条件 | R-ichain-r1-01 → R-ichain-r2-02 |
| Claude 非执行语义开关进入原摘要 | R-i16-r1-01 → R-i17-r1-01 → R-3f-06-r2-02 |
| 证明只交外部脚本 | K108 → K283a |
| 夹具结束未按本次进程树回收 | K183 → K208b → K211c → R-s3-sl35-r1-03 |
| 启动子进程时裁掉 Windows 必需环境 | K261b → R-s3-overall-14 → R-s3-fxd-r1-03 → R-s3-fxe-02 |
| 原信永久错误按链路重试 | R-s3-overall-05 → R-s3-fxa-r2-02 |
| 实际 Git 移交被归入短文件门槛 | Ggit1 → Ggit2 → Ggit3 → Ggit4 |
| 200 轮 SQLite 重放在短门槛争用 | Gfault → Gfault2 → G3f-fault-load |
| 未锁定启动源的门槛残留进程 | G315 → G3f-f05-orphan |

## 严重度与修复状态

| 严重度 | 真实使用 | 审查拦下 | 门槛 | 合计 |
|---|---|---|---|---|
| 一般 | 15 | 139 | 34 | 188 |
| 中高 | 7 | 151 | 11 | 169 |
| 高 | 9 | 118 | 6 | 133 |
| 很高 | 0 | 64 | 1 | 65 |
| 极高 | 0 | 6 | 0 | 6 |
| 架构警报 | 0 | 13 | 1 | 14 |

| 截面状态 | 真实使用 | 审查拦下 | 门槛 | 合计 |
|---|---|---|---|---|
| 已修并进主线 | 29 | 453 | 36 | 518 |
| 在修 | 0 | 0 | 0 | 0 |
| 未修 | 0 | 2 | 1 | 3 |
| 不确定 | 2 | 36 | 16 | 54 |

全账本 575 条记录核对说明：（1）**已修并进主线 518 条**（含原 12 条未修已并入 `4eecf60`、3 条原不确定 `K048a`/`K056`/`K057` 由 F05/F01 实证闭环、`U21`/`U22`、Stage-3F 前序 56 条审查与 4 条门槛，以及已并入 `build/int2 9fe2e9d` 的 `F08b` 3 项：`R-3f-08-r2-01`、`R-3f-08-r2-02`、`G3f-alloc`）；（2）**仍开未修 3 条**（`R-3f-del2-r1-01`、`R-3f-del2-r1-02` 交并行 `del3`；`G3f-fault-load` 为 F12 并发实测下 `fault-replay.test.ts` 再次 5s 超时，单跑 1.76s 过）；（3）**不确定 54 条**（`U07f`/`U07g` 开源边界已入 B，闭源桌面待验保留 `externalProductPending`；`G3f-f05-orphan` 为未锁定启动源的清场残留；其余 51 条为早期历史缺原文/缺闭源组件，逐条保留具体缺证理由）。真实功能与架构判断、修复归属、证据和每日维护见[阶段蓝图第 6、9、10 节](Stage-3F.md)。

## 每日趋势与来源对照（F12 收口）

### 按本地发现日与来源区分首次、重复、修后再现与仍开

| 发现日 | 来源 | 新增记录数 | 首次辨认根因 | 同根重复（按轮） | 确认修后再现（同入口修后复发） | 仍开（未修 / 不确定） |
|---|---|---:|---:|---:|---:|---:|
| 未载 | 审查拦下 | 66 | 66 | 0 | 0 | 0 未修 / 35 不确定 |
| 未载 | 门槛 | 17 | 17 | 0 | 0 | 0 未修 / 13 不确定 |
| 12-04 | 真实使用 | 9 | 9 | 0 | 0 | 0 未修 / 0 不确定 |
| 12-04 | 审查拦下 | 71 | 68 | 3 | 0 | 0 未修 / 0 不确定 |
| 12-04 | 门槛 | 6 | 5 | 1 | 0 | 0 未修 / 1 不确定 |
| 12-05 | 真实使用 | 4 | 4 | 0 | 0 | 0 未修 / 0 不确定 |
| 12-05 | 审查拦下 | 156 | 152 | 4 | 0 | 0 未修 / 0 不确定 |
| 12-05 | 门槛 | 4 | 4 | 0 | 0 | 0 未修 / 1 不确定 |
| 12-06 | 真实使用 | 18 | 17 | 1 | 0 | 0 未修 / 2 不确定 |
| 12-06 | 审查拦下 | 166 | 154 | 11（+ 同轮另一入口 1） | 0 | 0 未修 / 1 不确定 |
| 12-06 | 门槛 | 19 | 15 | 4 | 0 | 0 未修 / 0 不确定 |
| 12-07 | 审查拦下 | 32 | 31 | 1 | 0 | 2 未修 / 0 不确定 |
| 12-07 | 门槛 | 7 | 5 | 2 | 1 | 1 未修 / 1 不确定 |
| 合计 | 全部来源 | 575 | 547 | 27 | 1（仅门槛并发超时，真实使用 0） | 3 未修 / 54 不确定 |

> **修后再现（Post-Fix Recurrence）边界说明**：真实使用与功能口径 `0` 次——#18（`U21`）和 #19（`U22`）为 `12-06` 新提出的独立功能诉求，非先前同入口修后坏；`U11`、`U19b`、`U07c` 等均在 Stage-3F 补全独立 B/D 断言后持续绿灯。唯一录得「修好合入后同一测试入口在同条件再报失败」的是 `G3f-fault-load`（`packages/sqlite-store/test/transactions/fault-replay.test.ts` 于 `f3d75da` 优化到 1.56s 并关闭 `Gfault`/`Gfault2` 后，在 `12-07` F12 开工高负载 `loadavg=7.12` 并行常跑集再次 `5066ms` 超 Vitest 5s 预算；单跑 1.76s 过）。

### 审查量与现场漏出趋势（含各期运行与任务分母）

| 时段 | 记录到的任务数与 Neon 审查轮次（分别统计；无法确证的运行总数写「未载」） | 审查拦下项 | 门槛项 | 真实使用新漏出 | 审查强度与漏出说明 |
|---|---|---|---|---|---|
| 未载（协调 1～124） | 任务数：未载；审查轮次：未载；运行总数：未载 | 66 | 17 | 0 | 早期接线与协议审查，原文部分缺失。 |
| 12-04（协调 180～235） | 任务数：未载；审查轮次：未载；运行总数：未载 | 71 | 6 | 9 | Stage-2 压力/首装改造；对应原现场 #1～#6 拆为 `U01`～`U06c`。 |
| 12-05（协调 236～319） | 任务数：未载；审查轮次：未载；运行总数：未载 | 156 | 4 | 4 | Stage-3 并行施工期（s3-19/21/22/sl35 等）；对应 `U07a`、`U07b`、`U08`（新功能）、`U09`。 |
| 12-06（本地 PT 日：Stage-3 收尾 + `world`/`sfix` + Stage-3F 首日） | 核 `/tmp/rawdesk-build/task-*/审查-neon*.md` 去重计 **30 项任务、61 轮 Neon 审查**：Stage-3 收尾目录 20 任务 41 轮 + `world`/`sfix` 2 任务 4 轮 + Stage-3F 首日 8 任务（`i18` 2、`F03` 2、`F01` 2、`F10` 2、`F02` 1、`i19` 2、`F09` 3、`F06` 当日 2；计入跨零点归 12-07 的 `F06 r3` 共 17 轮）当日 16 轮；全量门槛/流水线运行总数：**未载** | 166（Stage-3 收尾 134 + Stage-3F 首日 32） | 19（原 18 + `G3f-i19-b1`） | 18（原 16 + #18 `U21` + #19 `U22`） | Stage-3 收尾暴露 #7 跟进、#10～#20 与 #18/#19；`12-06` 晚启动 Stage-3F 首日 8 任务，32 项审查拦下全部修净后合入。 |
| 12-07（本地 PT 日：Stage-3F 后半段与收尾，截至 `9fe2e9d`） | 核 `/tmp/rawdesk-build/task-*/审查-neon*.md` 去重计 **13 个任务目录、19 轮 Neon 审查**：已合入 8 任务（`F04` 2、`F11` 2、`F05` 2、`F07` 2、`del2` 1、`del1` 2、`F08` 2〔`0449`/`r1` 同文去重〕、`F08b` 1）共 14 轮 + 首日跨日 `F06 r3` 1 轮 + `F12` 当前去重 1 轮（`0614`/`r1` 同文）+ `f04g-{carbon,hydrogen,neon}` 3 项对照审查共 3 轮；全量门槛运行总数：**未载** | 32 | 7 | **0** | 严格审查拦下 32 项（28 项当轮修净，2 项 `R-3f-08-r2` 已随 `F08b` `9fe2e9d` 修净合入，2 项 `R-3f-del2` 转并行 `del3`）；新增现场漏出为 **0**，说明 Stage-3F 收口未引入新现场回归，但真实桌面/真账号 F 联验仍待进行。 |

## 核心四场景逐家实测台账（F 阶段待验 vs B/D 受控验证）

按 `附注.md` 第 5 条，严禁动用本机已登录账号跑任何真实会话；下表严格区分「真实账号与桌面原现场（F）」与「模拟厂商/受控协议（B/D）」：

| 核心场景 | Claude Code | Codex | agy | B/D 受控验证（`9fe2e9d`）与 F 阶段实测前置缺口 |
|---|---|---|---|---|
| 1. RAW 建业务 | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | B/D 受控已过：`task-iorg/organization.test.ts`、`task-3f-08/field.test.ts`（`U18`）、`views.slice.test.ts`、`slice-ichain/chain.test.ts`。F 需老板在真实桌面选中 RAW 后下达建立「Skill实验室」并核权与版本。 |
| 2. RAW→PM→Worker→PM→RAW→老板 | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | B/D 受控已过：`task-3f-07/field.test.ts`（`U19a`）、`task-3f-04/appointments.test.ts`（`U19b`）、`task-i18/relay.test.ts`（`U21`）、`slice-ichain/chain.test.ts`、`slice-3f-07/paired-chain.slice.test.ts`。F 需真实派单回交、范围与原号去重、#18 分流及三家真开轮。 |
| 3. 边说边推、插话和打断 | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | B/D 受控已过：`task-3f-08/field.test.ts`（`U12`/`U16`）、`slice-i16/{claude,codex,agy}.slice.test.ts`、`views.slice.test.ts`、`U03`/`U14`（冷 253.14ms / 热 P50 65.18ms）。F 需真账号测量引擎至真实 CLI 入队 `≤100 ms`、桌面首字绘制与各厂商真实回显/打断。 |
| 4. 选 Agent、重新登录及接续 | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | **未测（待老板在场实测）**（0/0） | B/D 受控已过：`task-3f-04/{appointments,login}.test.ts`（`U07a`/`U11`/`U17`）、`slice-i17/agents.slice.test.ts`、`slice-3f-06/{claude,display,downgrade,resume,reviewer,roundtrip}.slice.test.ts`、`install.slice.test.ts`。F 需老板在真实桌面走三家官方登录（含 Codex 独立 `CODEX_HOME`）、额度恢复、macOS 26.3 / Touch ID 与闭源桌面端 `U07f`/`U07g`。 |

## Stage-3F 尚未关闭与并行收口项汇总

1. **`del3` 已关闭项**（`a96712c` 合入，调度方 12-07 核对生产代码零残留；仅 `packages/sqlite-store/test/stage-3/task-del2/legacy-schema-snapshot.json` 旧快照仍含两名，归 Stage-3G G04 删除）：
   - `U17`（`fixtures/field-regressions/U17.json` & `apps/engine/test/agents/work-directories-and-handoff.test.ts:172`）：已按 `{accounts, localAgents}` 改写，A1 回补删除；
   - `R-3f-del2-r1-01`（`packages/domains/budget/src/limits.ts:57,92-102`、`reserve.ts:186,245`、`settle.ts:64,116` `windowResetAtMs` 与 `cycle===undefined` 回退）；
   - `R-3f-del2-r1-02`（`packages/sqlite-store/migrations/world.sql:725` `inbox_time_update` 触发器 `$.legacyResolved`）及 `del3-待并入.md` 其馀 3 项（`inbox_legacy_account_reminders`、F05 阻塞项 `A1a`/`A2`/`A4`/`A9`、跨版本 `version-host`/`version-resume` 删净）。
2. **随当前基线 `build/int2 9fe2e9d`（`F08b`）新关闭项**（原 F12 初稿标为 `未修`，现已合入主线）：
   - `R-3f-08-r2-01`（`apps/engine/src/runtime/round-updates.ts:170`）：`F08b`（`9fe2e9d`）将 `commitSequence > draft.speechWatermark` 移到外层并补充两条迟到提交单测，已转 `已修并进主线`；
   - `R-3f-08-r2-02`（`apps/engine/test/reads/views.slice.test.ts:144-147`、`apps/supervisor/test/hosts/stream.ts:147-160`）：`F08b`（`9fe2e9d`）在写入前消费初始快照并预挂 `next()` 确保在线唤醒，已转 `已修并进主线`；
   - `G3f-alloc`（`apps/supervisor/test/capacity/allocation-fixture.ts:22-32`）：`F08b`（`9fe2e9d`）改用 symlink（win32 用硬链接/复制回退）将 `allocation.test.ts` 压至 5 秒预算内，已转 `已修并进主线`。
3. **本次 F12 观察到的门槛并发波动与待查项**：
   - `G3f-fault-load`（`packages/sqlite-store/test/transactions/fault-replay.test.ts`：`f3d75da` 单跑已降至 1.56s，F12 开工高负载 `loadavg=7.12` 并行 `common` 时报 `5066ms` 超时，单独重跑 `1.76s` 通过）；
   - `G3f-f05-orphan`（Stage-3F 四次门槛清场共 9 个未锁定启动测试用例的残留进程，类似早期 `G315`）。
4. **外部产品与 F 原现场待验项**：
   - `U07f` / `U07g`：开源边界已在 B 强制通过（`4eecf60` / `4ad2bf5`），只读核查 `~/rawdesk`（`main` `a3e4b1d`，`apps/desktop` 末次提交 `6af0c97`）及 `~/rawdesk-oss` 桌面分支（`origin/desktop-base-ui` `d7c1922`、本机未推补丁 `local/desktop-test` `3f4bd4c`）均缺少锁定产品提交、固定用例及通过回证，维持 `externalProductPending`；
   - 全部 31 项 U 编号的 `f`（老板原现场：macOS 26.3 首装权限与 Touch ID、Windows/Linux 原生实机、Claude/Codex/agy 真实账号与桌面首字绘制、闭源桌面映射）均为 `待原现场核验`（核心四场景 F 均 0/0 `未测（待老板在场实测）`）；
   - 其馀 51 条历史 `不确定` 记录均因早期坐标/原文缺失或闭源组件无法逆向重放而保留 `不确定` 与具体缺证理由。
