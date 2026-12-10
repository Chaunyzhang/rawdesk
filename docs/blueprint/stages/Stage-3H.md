# Stage-3H — 模板插件执行契约

## 需要老板准备

| 最迟何时 | 准备什么 | 要看到的结果 |
|---|---|---|
| 阶段验收时 | 约 20 分钟本人窗口，桌面验收实例，一个可用的 Agent 测试身份 | 新世界只有 RAW；点「＋」选公司模板建两个组织；让 RAW 用模板建一个组织；在组织里交一件活看 PM 派 Worker；卸掉公司模板看组织还在，装回来恢复。 |

## 1. Authority

以 2026-12-09 确认的[阶段契约](../../architecture/stages/Stage-3H.md)为准，产品依据为[对齐记录](../../../对齐记录.md) 2026-12-09 四条。只沿用预算、隐私与凭据、不可逆审批三个刹车。发布前不留旧版本：不做迁移、不留兼容分支，旧开发实例重建世界。[工程规范](../../architecture/ENGINEERING_STANDARDS.md#测试分层规模与时间预算)

## 2. Objective

新世界只有 RAW；模板是能随意装卸的插件，引擎不认识任何模板；公司模板是一个只有文件的独立插件包，随软件预装；按模板能建好几个组织，卸了模板组织留着。

## 3. Entry State

派工基线是派单时的 `build/int2`。PERF2、#36、#41、#42 与本段并行；本段任务在门槛合入最新 `build/int2` 时遇到冲突，按「11. Exception Routing」处理。

## 4. Target State

| 从哪里查 | 退出时的事实 |
|---|---|
| 引擎源码 | 守卫 `git grep` 为零；删掉 `plugins/` 后引擎包构建、测试全过。 |
| 世界 | 只有 RAW；组织、节点、岗位、链接各有 `orgId` 和来源；`organization.apply` 一次提交。 |
| 插件 | 预装目录和用户目录合并列出；装、卸、装回；插件工具经 `tools.list/call` 和 MCP 可用；约束询问生效。 |
| 公司模板 | `plugins/template-company/` 只有文件；建出的岗位提示词与改前逐字一致。 |
| 桌面端 | 「＋」选模板、组织图按模板画、模板列表能卸能装回。 |

## 5. Scope

施工覆盖开源引擎、契约与生成器、CLI/MCP、模板运行器、公司模板插件包、打包脚本和桌面端基础版。范围外见契约。给 Agent 和老板看的新字一律用占位字，在回复里单列「待产品定的字」。

## 6. 接口约定（H01、H02、H03 共用）

### `organization.apply`（H01 实现）

```ts
type Ref = { key: string } | { id: string }            // key 为本次请求内的局部键，id 为已有对象
type ApplyStep =
  | { op: 'org'; key: string; displayName: string }
  | { op: 'node'; key: string; org: Ref; displayName: string; kind: string;
      carriesBudget: boolean; carriesCredentials: boolean; responsibility?: string; rules?: string; executionScope?: Ref | 'world' }
  | { op: 'role'; key: string; org: Ref; displayName: string; executionScope: Ref | 'world';
      responsibility: string; prompt: string; soul?: string; permissionTags?: string[]; terminal?: boolean; defaultHelperRole?: Ref }
  | { op: 'link'; org: Ref; kind: string; from: Ref; to: Ref; responsibility?: string }
// 请求：{ requestId, steps: ApplyStep[] }；回执：{ keys: Record<string, string /* 稳定地址 */>, revision }
```

- 全部成功或零写入；同一 `requestId` 重放得原回执，同号换参数报错。
- 稳定地址由世界号、组织号和局部键派生；同一模板建两次得到两套地址。
- 调用者是插件时组织的 `plugin = { id, version }`；老板或 Agent 调用时为空。
- 承载预算或凭据的节点，目录默认用世界办公室（与改前公司模板建出的节点一致），模板不用写。
- `node.responsibility`、`role.soul` 为 H02 首派停工后调度方补入（协调 584）。
- RAW 的岗位号固定为 `raw`，步骤里用 `{ id: 'raw' }` 引用。
- `node` 步骤的 `executionScope` 可以引用自己这一步的键，表示以本节点为范围（与改前公司模板写法一致）。
- `permissionTags` 含 `private` 的岗位，`organization.apply` 和 `organization.create` 一律拒绝（隐私刹车在引擎，不在模板运行器）。
- 以上三条为 H02 第 2 轮审查后调度方补入（协调 585）。

### 插件接口（H02 写类型，H03 实现宿主一侧）

`packages/domains/extensions/src/plugin-api.ts` 只放类型：

```ts
type PluginManifest = { id: string; version: string; name: string; description: string;
  kind: 'template' | 'module'; entry?: string; provides?: string[]; requires?: string[] }
type InstalledPlugin = { manifest: PluginManifest; dir: string }
type ToolDef = { name: string; description: string; inputSchema: object }
type ConstraintOp = 'delegate' | 'spawnWorker' | 'send' | 'createMember' | 'link' | 'unlink' | 'archive'
type ConstraintQuery = { op: ConstraintOp; callerRoleId: string; targetIds: string[]; orgId: string }
type ConstraintAnswer = { allow: true } | { allow: false; reason: string }
type OrgSnapshot = { org: {...}; nodes: [...]; roles: [...]; relations: [...] }   // 只读快照，字段取 H01 的读口
type PluginHost = {                 // 宿主交给带代码的插件
  // asPlugin 只能是本插件自己，或 requires 本插件所提供接口的插件；建出的组织 plugin 记为 asPlugin
  // 请求号由宿主按这次 tools.call 的命令号和本次调用里第几次 apply 派生，重放得原回执（协调 588）
  apply(asPlugin: string, steps: ApplyStep[]): Promise<{ keys: Record<string, string>; revision: number }>
  readOrg(orgId: string): Promise<OrgSnapshot>
}
type PluginModule = {               // entry 的默认导出
  setDependents(plugins: InstalledPlugin[]): void   // 宿主把装着的、requires 本插件接口的插件交给它；装卸时重调
  tools(): ToolDef[]
  callTool(name: string, input: unknown, host: PluginHost): Promise<unknown>
  // 组织的 plugin 是某个只写文件的插件时，宿主问提供它 requires 接口的插件；同步、只读
  check?(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintAnswer
}
```

H02 在自己的测试里用假宿主；H03 把真宿主接上。字段需要增删时，由后做的一方改并在回复里写明，先做的一方的测试同笔适配。

## 7. Slices

| Slice | 可独立验收的能力 | Task | 片末证据 |
|---|---|---|---|
| 1 | 引擎只有 RAW 和通用组织；模板运行器能读、能检查、能产出建组织步骤 | H01、H02 | 守卫为零；`organization.apply` 原子与重放；公司模板转写后提示词逐字一致。 |
| 2 | 插件装卸、工具、约束询问接通，按公司模板建出两个组织 | H03 | 契约退出 1～5 的引擎侧证明；真实进程走一遍。 |
| 3 | 桌面端能选模板、看组织图、装卸模板 | D1 | 桌面单测与静态页截图；验收实例里老板亲测。 |

## 8. Execution Graph

| 波次 | Task | 前置 | 派给谁 | 交付 |
|---|---|---|---|---|
| 1 | H01 | 阶段入口 | Hydrogen | 世界只有 RAW，组织与来源，一次提交，去掉写死的模板概念 |
| 1 | H02 | 阶段入口 | Hydrogen | 模板运行器、模板标准、公司模板插件包、测试用平级模板 |
| 2 | H03 | H01、H02 | Hydrogen | 插件登记与装卸、插件工具、约束询问、组装、打包、守卫和端到端 |
| 3 | D1 | H03 | Gemini Neon（桌面流水线） | 桌面端「＋」选模板、组织图、模板列表 |

审查一律 Opus。H01 与 H02 写面不重叠。

## 9. Tasks

### Task-H01 — 世界只有 RAW，组织与来源，一次提交

- **目标**　引擎不再认识任何模板：建世界只写 RAW；组织、节点、岗位、链接是通用对象，带 `orgId` 和来源；插件或老板能一次提交建出一个组织。
- **写面**
  - 组织领域：`packages/domains/organization/**`（删 `world-preset.ts`、`preset.ts` 里的模板解析与实例化，留下通用的对象创建；新增组织对象和 `apply`）。
  - 命令与契约：`packages/command-runtime/src/{organization-commands.ts,organization-ports.ts,assignment-commands.ts,account-commands.ts,admit-round.ts,managed-action.ts,owner-authorize.ts,pricing-ports.ts,skill-commands.ts}`、`packages/contracts/schema/{base.json,organization.json,work.json,harness.json}`、`packages/contracts/src/base.ts`、`packages/contracts/generated/**`（只重生成）。
  - 存储：`packages/sqlite-store/migrations/world.sql`、`packages/sqlite-store/src/{world-db.ts,writer.ts,readers.ts,backup/verify.ts}`（`organization.business` 改 `organization.node`，世界库版本号加一，不做迁移）。
  - 引擎：`apps/engine/src/runtime/{world-runtime.ts,mail-routes.ts,writer-config.ts,final-collection.ts,readers.ts}`、`apps/engine/src/mcp/tool-schema.ts`、`apps/engine/src/execution/{dispatch.ts,peer-grants.ts,remote-evidence.ts,role-input.ts,round-admission.ts,round-preparation.ts,schedule.ts,vendor-turn.ts,wake.ts}`（这些文件只改到本单删掉的模板形状和名字）。
  - owner-inbox：`packages/domains/owner-inbox/src/{system-messages.ts,item.ts}`（只改 `organization.business` 的引用）。
  - 模板数据：删 `presets/default/{world.json,roles/**}`；`presets/default/agent-profiles.json` 移到 `apps/supervisor/config/agent-profiles.json`，改 `apps/supervisor/src/agent-inventory.ts` 和 `scripts/package-macos.mjs`（只改这一份文件的拷贝）；删空的 `presets/`。
  - 测试与脚本：`apps/engine/test/stage-3/task-h01/**`、`packages/domains/organization/test/stage-3/task-h01/**`；全仓 `git grep -l -i -E 'presets/|presetId|presetVersion|installedPresets|world-preset|organization\.business|businessRules|presetRoleKey|rawOverlay|budgetNodeKinds|credentialNodeKinds|credentialRoot|nodeKind|defaultWorldPreset|publishedWorldPresets'` 命中的测试、夹具、测速脚本（`**/test/**`、`fixtures/**`、`scripts/performance/**`、`scripts/test-*.mjs`）只做等语义适配。原来靠公司模板建出 Leader、PM、Worker 的测试，改用测试自己的 `organization.apply` 夹具（放 `packages/domains/organization/test/fixtures/company-like.ts` 并经该包 `package.json` 的测试导出共享），不引用 `plugins/`。
- **动作**
  1. `organization.create` 建世界只收 `{ workspace }`：只写世界、办公室和 RAW。RAW 的内置提示词收入 `presets/default/roles/raw.json` 的 `rawOverlay.contextHint` 原文，保证 RAW 实际收到的提示词逐字不变；另加一段占位：「世界里还没有组织时，先告诉老板这个世界现在只有你；老板可以点「＋」选模板建组织，也可以直接告诉你想建什么，你用模板工具来建。」这段归产品定稿。
  2. 删 `installedPresets`、`presetId`、`presetVersion`、`presetRoleKey`、`rawOverlay`、`budgetNodeKinds`、`credentialNodeKinds`、`credentialRoot`、`publishedWorldPresets`、`defaultWorldPreset`、`resolvePublishedWorldPreset`、写死的 `'default'` 和建成员前「至少装过一个模板」的检查（`stampCreatedMember`）。
  3. 新增组织对象和 `organization.apply`（接口见第 6 节）；节点、岗位、链接加 `orgId`；节点加 `kind`、`carriesBudget`、`carriesCredentials`、`rules`；`organization.create` 建岗位或节点可带 `orgId` 归入组织。预算和凭据按节点的两个标记判断（`pricing-ports.ts`、`owner-authorize.ts`、`admit-round.ts`），世界根有总账、不承载凭据。
  4. 岗位设置加 `defaultHelperRoleId`；`assignments.delegate` 不指定底板时用发起岗位的这个设置，没有就按原错误码拒绝；删 `assignment-commands.ts` 写死的 `'worker'`。`organization.spawnWorker` 的 `presetRoleKey` 改为必填的底板岗位号。
  5. `tool-schema.ts` 里「建业务」「Leader、PM、Worker」「leader、pm」「roleId:"pm"」「leader-pm」这些例子换成不带模板名的例子，例句列进「待产品定的字」；`operation-groups.ts`、`work.json` 里的 "caller's business" 同样处理。
  6. 删掉岗位模板原文按版本冻结（`writer-config.ts`、`final-collection.ts`）中只为模板服务的部分。
- **本地证明与完成标志**
  - 建世界后名册只有 RAW，重开不变；带 `presetId` 被拒；RAW 实际提示词与改前基线逐字一致（基线在派工 SHA 上取，写进测试）。
  - `organization.apply`：一次建 1 组织 + 2 节点 + 3 岗位 + 2 链接；第 3 步故意出错时零写入；同号重放得原回执，同号换参数报错；同一组步骤用不同局部组织建两次得两套地址。
  - 预算和凭据：`carriesBudget=false` 的节点设限、`carriesCredentials=false` 的节点授权各自 `INVALID_ARGUMENT` 且零写入；世界根授权凭据被拒。
  - 派临时 Worker：设了 `defaultHelperRoleId` 时不指定底板能派出；没设时原错误码。
  - 守卫：引擎各包源码与契约里第 1 条守卫词为零（守卫测试 H03 交，本单先自查并写进回复）。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-H02 — 模板运行器、模板标准、公司模板插件包

- **目标**　模板只写文件就能用：运行器读模板文件夹、检查、把模板转成 `organization.apply` 步骤、回答约束询问、给出组织图。公司模板转写成独立插件包，建出的岗位提示词与改前逐字一致。
- **写面**　`plugins/template-runner/**`（新的带代码预装插件：`plugin.json` 写 `kind: module`、`entry`、`provides: template-runner@1`；`package.json` 只依赖 `@rawdesk/extensions` 的类型导出）、`packages/domains/extensions/src/plugin-api.ts`（新文件，只放类型）、`packages/domains/extensions/package.json`（只加 `./plugin-api` 导出）、`plugins/template-company/**`、`plugins/template-runner/test/fixtures/**`（测试用平级模板和三个写错的样例）、`docs/architecture/TEMPLATE_STANDARD.md`、`pnpm-workspace.yaml`（加 `plugins/*`）、根 `package.json` 和 `scripts/test-common.mjs`（只在需要时登记新包的构建和测试入口）。不改 `presets/`（H01 删）。
- **动作**
  1. 写 `plugin-api.ts`（第 6 节）。
  2. 运行器 `loadTemplate(dir)`：读 `plugin.json`、`template.json`、`roles/*.md`、`README.md`；岗位文件开头几行（`---` 包住）写 `displayName`、`responsibility`、`executionScope`、`terminal`、`permissionTags`，下面正文是提示词。检查必填项、键名对得上、上下级链接不成环、约束写法合法；拒收时报出文件、位置和原因。
  3. `toApplySteps(template, name)`：把模板和组织名转成第 6 节的步骤。岗位 `prompt` 的拼法与现在 `world-preset.ts` 把 prompt、contextHint、escalationHint 拼进 `settings.prompt` 的拼法完全一致。
  4. 约束：`template.json` 的 `constraints` 用声明式规则写，至少能表达「某类操作只能沿上下级往下、往上、相邻一级、同层或不限」并能把 RAW 列为例外；`check(query, snapshot)` 只读快照作答，原因写成占位字。
  5. 组织图：`orgChart(snapshot, template)` 按 `template.json` 声明的上下级链接种类给出树。
  6. 工具：`templates.list`、`templates.createOrganization { templateId, name }`、`templates.orgChart { orgId }`；工具说明是占位字。
  7. 公司模板：把 `presets/default/world.json` 和 `roles/{leader,pm,worker}.json` 原样转写到 `plugins/template-company/`：节点「业务」承载预算和凭据，「部门」只作种类声明；上下级链接种类声明为 Leader → PM → Worker；派帮手默认用 Worker；`constraints` 为空（待老板定）；`README.md` 写一段介绍（占位字）。`raw.json` 的 `rawOverlay` 不进模板（H01 收进 RAW 内置提示词）。
  8. 测试用平级模板：两个同级岗位、无上下级、带一条约束（例如「派活只能派给同一组织里同层的岗位」）；三个写错的样例：键名对不上、上下级成环、约束写错。
  9. `TEMPLATE_STANDARD.md`：用大白话写清文件夹里每个文件写什么、每个字段什么意思、约束怎么写、检查查什么，附公司模板和平级模板作例子。人和 Agent 照着它就能写出能用的模板。
- **本地证明与完成标志**
  - 公司模板经 `toApplySteps` 得到的每个岗位 `prompt`、职责、范围，与派工 SHA 上 `instantiateWorldPreset` 对 `presets/default` 产出的逐字相同（测试在本包里读派工 SHA 的 `presets/default` 原件副本，副本放 `test/fixtures/legacy-default/`，H03 合入前删掉）。
  - 平级模板建组织的步骤没有上下级链接；约束对同层派活放行、跨层拒绝并给原因；RAW 例外生效。
  - 三个写错的样例各自报出文件和位置。
  - 用假宿主跑通三件工具。
- **依赖**　阶段入口
- **派给谁**　Hydrogen。

### Task-H03 — 插件登记、插件工具、约束询问、组装与打包

- **目标**　模板能装能卸，工具和约束经引擎生效；卸掉模板组织留着；引擎和模板之间只隔着插件接口。
- **写面**　`packages/domains/extensions/**`（插件登记、宿主一侧）、`packages/command-runtime/src/{assignment-commands.ts,organization-commands.ts,inbox-commands.ts,group-commands.ts,occupancy-commands.ts}`（只加约束询问的调用）、`packages/command-runtime/src/constraint-port.ts`（新）、`packages/contracts/schema/{base.json,organization.json}`、`packages/contracts/generated/**`、`apps/engine/src/{main.ts,server.ts}`、`apps/engine/src/runtime/{mail-routes.ts,operation-groups.ts}`、`apps/engine/src/mcp/{server.ts,tool-schema.ts}`（只加插件工具的列出与调用）、`apps/cli/src/main.ts`（只加 `plugins`、`tools` 子命令）、`scripts/{package-macos.mjs,build.mjs}`（把 `plugins/` 拷成预装目录）、`apps/engine/test/stage-3/task-h03/**`、`apps/engine/test/slice-3h-03/**`、`plugins/template-runner/test/fixtures/legacy-default/**`（删）。
  - 协调 587 补入：H01 留下的收尾（`_presets` 形参与 presets 路径、`writer-config.ts` 四元组末尾 `null`、写面外拒收 `businessId` 的分支、`organizationObject` 旧行分支、`assignments.delegate` 的 `preset` 改名 `baseRoleId`）涉及的源码、`world.sql` 与世界库版本号（统一到 23）、`EmbeddedSettingsReview.swift`（只重新生成）、`scripts/package-target.mjs`（允许集合加 `plugins`）、`plugins/template-runner/test/stage-3/task-h02/template-runner.test.ts`（删对照用例）、随删参和补 `organization` 字段需要机械改动的老测试与 `scripts/performance/3g/{bench-worker,seed-core}.mjs`。守卫范围只限上表引擎层。
- **动作**
  1. 插件登记：预装目录、用户目录合并列出；`plugins.list/install/uninstall/restore`（契约第「插件登记」节）；装之前过清单检查，模板类再过运行器的检查。只有老板能装卸。
  2. 宿主：按清单加载插件——`kind: module` 只从预装目录按 `entry` 动态加载，`kind: template` 按 `requires` 交给提供该接口的插件；不按名字特殊对待任何插件。插件调用 `apply` 时以发起者身份执行，权限取交集。
  3. 插件工具：`tools.list`、`tools.call`；MCP 按名字映射列出插件工具，调用走同一处理程序；卸掉的插件不列出。
  4. 约束询问：`constraint-port.ts` 定义端口；在派活、派临时 Worker、给岗位传话（含群里点名）、往组织建成员、连或断链接、归档组织里的对象这几处，在写事务里按同一读快照问涉及组织的插件；老板发起的、不属于任何组织的不问；拒绝返回 `CONSTRAINT_REJECTED`，出错返回 `CONSTRAINT_UNAVAILABLE`，都零写入。两个错误码进契约，说明是占位字。
  5. 打包：`plugins/` 作为预装目录进安装包；开发实例从仓库 `plugins/` 读。
  6. 守卫测试：引擎各包的源码和契约里守卫词（契约「分层与依赖方向」一节）为零，并证明删掉 `plugins/` 后引擎包构建和测试全过、引擎照常启动且插件列表为空（在临时副本里删，不动工作树）。
  7. 删 H02 留下的 `legacy-default` 副本。
- **本地证明与完成标志**　按契约退出 1～5 逐条交证明；其中 2 和 4 走真实引擎进程（经 CLI 或 MCP），2 里 PM 不指定底板派出本组织的 Worker。端到端切片 ≤30 秒。
- **依赖**　H01、H02
- **派给谁**　Hydrogen。

### Task-D1 — 桌面端选模板、组织图、模板列表

- **目标**　老板在桌面端看到的和契约「桌面端」一节一致。
- **写面**　桌面端基础版分支（开源仓 #40 及其上的 `desktop/fix-noagent`）里 `apps/desktop/src/{main,ui}/**` 中与建世界、侧栏「＋」、组织页、设置相关的文件，`apps/desktop/test/task-d1/**`，`apps/desktop/UI-DESIGN-SPEC.md`。不碰 `apps/desktop/src/ui/extensions/`。
- **动作**　建世界不再带 `presetId`；新世界进 RAW 对话，没有组织时正中给新建组织入口；「＋」的「新建业务…」改为选模板、填名字、调 `templates.createOrganization`；组织图按 `templates.orgChart` 画，没有树时平铺；设置加模板列表（卸、装回、从文件夹装）。界面字用占位，回复里单列。
- **本地证明与完成标志**　门槛同桌面流水线；静态页截图对照；验收实例里老板亲测。
- **依赖**　H03
- **派给谁**　Gemini Neon 施工，Opus 审查。

### Task-H04 — 模板只管规矩：空组织、按种类加层和岗位（老板 12-09 晚验收后确认）

- **目标**　按契约「模板运行器与模板标准」「公司模板插件包」两节（12-09 晚改）：按模板建出的是空组织，层和岗位由老板或 Agent 按模板给的种类往里加；上下级、默认帮手由模板运行器按模板自动连；放错地方由运行器拒绝并说明原因。
- **写面**
  - 引擎：`packages/contracts/schema/organization.json`、`packages/contracts/generated/**`（节点 `parentId`；`organization.apply` 的建节点步骤加可选 `parent`、新步骤 `helper`）、`packages/domains/organization/src/**`（存 `parentId`、校验同组织且不成环；`helper` 步骤写岗位设置的 `defaultHelperRoleId`、升设置版本）、`packages/domains/extensions/src/plugin-api.ts`（快照里带 `parentId`）。不改世界库版本号（节点行是 JSON，不动表结构；要动先停下问）。
  - 插件：`plugins/template-runner/**`、`plugins/template-company/**`、`docs/architecture/TEMPLATE_STANDARD.md`。
  - 测试：`**/test/stage-3/task-h04/**`、`apps/engine/test/slice-3h-04/**`（新）；H02、H03 已有测试里只因「建组织不再带岗位」而失效的，改到新行为，回复逐条列出。
- **动作**
  1. 契约和引擎：节点 `parentId`、建节点步骤 `parent`、`helper` 步骤，`organization.read` 和插件快照读回 `parentId`。引擎只存、只校验（同组织、不成环、引用存在），不解释层级。
  2. 模板标准：`template.json` 去掉 `nodes`、`relations`；`nodeKinds` 每种加 `parents`；`roles` 改名 `roleKinds`；`roles/<种类>.md` 开头加 `placedIn`；新增 `hierarchy`（上级种类可为 `raw` → 下级种类）。检查加：`parents`、`placedIn`、`hierarchy` 里的种类名对得上；层的挂法不成环；上下级不成环。
  3. 运行器工具：`templates.list` 带层种类（含 `parents`）、岗位种类（含显示名、职责、`placedIn`、是否末端）和上下级；`templates.createOrganization` 只建组织；新增 `templates.addNode { orgId, kind, name, parentNodeId? }`、`templates.addRole { orgId, kind, nodeId, name? }`，规则照契约，一次 `apply` 提交；`templates.orgChart` 照旧。拒收原因和新工具说明是占位字。组织不是这个模板建的、或种类不存在、或放错层，都报出原因，零写入。
  4. 公司模板：照契约「公司模板插件包」一节改写；岗位职责和提示词沿用原文，各加一句「要老板拿主意、做选择时，用 inbox_ask 给老板发提问卡，把选项写清；不用厂商自带的提问框（老板那边答不了）」（占位字，与 Task-ASK 给 RAW 的那句同义）。
  5. 测试用平级模板和写错样例跟着新标准改；写错样例加「层的挂法成环」一个。
  6. `TEMPLATE_STANDARD.md` 按新标准重写对应各节，附公司模板和平级模板例子。
- **本地证明与完成标志**　契约退出 2、4、5 走真实引擎进程（经 CLI 或 MCP）逐条交证明：建「跨境电商」「内容」两个空组织，各加业务、部门、Leader、PM、Worker，链接和默认帮手对；放错层被拒、零写入；PM 不指定底板派出本组织的 Worker；卸模板后组织留着、不能按种类加、通用建岗位能用，装回恢复。端到端切片 ≤30 秒。
- **依赖**　H03、Task-ASK 不冲突（ASK 不动 `plugins/**`）
- **派给谁**　Hydrogen 施工，Opus 审查。

### Task-D2 — 桌面端按种类往组织里加层和岗位

- **目标**　老板在桌面端看到的和契约「桌面端」一节（12-09 晚改）一致：新建组织是空的；在组织或某一层上「新建<层种类>…」「新建岗位…」，只列模板允许放在这里的种类。
- **写面**　桌面端基础版分支的 `apps/desktop/src/{main,ui}/**` 中侧栏、组织页、「＋」菜单相关文件，`apps/desktop/test/task-d2/**`。不碰 `apps/desktop/src/ui/extensions/`。
- **动作**　按 `templates.list` 的层种类和岗位种类给出加层、加岗位的弹窗，调 `templates.addNode`、`templates.addRole`；空组织在侧栏组里给加第一层的入口；模板卸了以后不能按种类加，「新建岗位…」走通用操作；拒收原因照插件给的显示。界面字用占位，回复里单列。
- **本地证明与完成标志**　门槛同桌面流水线；静态页截图对照；验收实例里老板亲测。
- **依赖**　H04
- **派给谁**　Gemini Neon 施工，Opus 审查。

## 10. Verification

- 每单 A 层用例进仓，单文件 ≤5 秒、切片 ≤30 秒。
- 片末：调度在同一候选上跑 `pnpm build`、`pnpm test`，加守卫测试和契约退出 1～5 的端到端切片。
- 契约退出 6（真实 Agent）在桌面验收实例上由调度先跑一遍并截图，再请老板亲测。

## 11. Exception Routing

- 写面不够：停下，在回复里写清要加的文件和原因，等调度方裁决，不自己越界。
- 门槛合入 `build/int2` 冲突：流水线停下，调度方按两边意图手工合并，只合不改语义，再续跑门槛。
- 接口第 6 节要改：后做的一方改，回复里写明，先做的一方的测试同笔适配。

## 12. Completion

契约退出 1～6 全部有证据；守卫为零；老板亲测通过后，Stage-3H 记为完成，桌面端随 #40 一起问老板合入。
