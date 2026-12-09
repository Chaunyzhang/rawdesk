# 新仓库结构与依赖

以下为独立新仓库的目标目录，全部从零建设。图中一个领域目录代表一组拥有明确写权限的模块；可部署进程放在 apps。旧仓库仅供查阅故障和产品需求。

```text
apps/
  engine/                 rawdeskd 组装领域、存储、执行端和协议入口
  supervisor/             登记启动身份、发现活代理、仲裁设备容量、协调引擎交接
  tree-proxy/             Rust 原生小程序：每棵活进程树的控制端点、OS 句柄、原始帧缓冲、会话 MCP 端点的监听和请求落盘；同一二进制另有 stdio MCP 桥接模式
  driver-host/            按厂商和版本共用：可信协议端与隔离的翻译器，校验开轮和审批凭证，代理获准传输
  plugin-host/            共享进程池，按激活事件分配独立线程和 Wasm 沙箱，空闲回收
  browser-service/        执行浏览器后端、输入规划、目标校验与动作回执，管理快照、私有显示及老板接管
  desktop-control-service/ 独立 OS 进程，承载辅助功能、窗口捕获与输入绑定
  desktop/                桌面壳、代码兼文案编辑器、文件 Diff、Git 提交图与可信控制面（闭源，在 rawdesk-desktop 仓，见下）
  cli/                    普通命令、插件开发、只读诊断，以及带本人确认的老板命令
  mobile-ios/
  mobile-android/
packages/
  contracts/              命令、事件、错误、驱动和扩展的线协议
  domains/
    organization/         作用域节点、带标签的有向关系、角色和设定版本
    occupancy/            在岗、轮次、接管、交接
    conversations/        成员、分阶段可见性、逐收件人回执与缺口
    assignments/          领取、转交、待办、任务图和条件
    wakeups/              稳定发生项、组合条件、日程与来源游标
    owner-inbox/          老板事项及聊天引用
    budget/               业务与世界金额、账号额度窗口、预留与离线对账
    approvals/            不可逆清单、请求有效性与消费
    privacy/              私密资产、凭据和设备信任授权
    memory/               完整原文追加、宿主字段、显式关系、范围解析及销毁清单
    workspaces/           文件身份、替换意图、冲突副本、受保护目录、文件版本比较与工作树
    browser-identities/   登录数据与环境包的归属、实例绑定、快照版本与发布冲突
    devices/              设备路由、配对过程及确认位置
    extensions/           安装、贡献租约、版本切换与卸载，插件业务对象、插件间调用与接口路由、工具名映射
  command-runtime/        在 SQLite 写线程运行命令处理和同步领域决策，提交回执与发件箱
  sqlite-store/           表、迁移、备份、条件更新和专用写线程
  search-views/           全文、向量和显式边分别定位候选，按权限还原完整原文，重建派生索引及运行图
  artifact-store/         作用域附件按引用读取与只读交付、分块、快照、备份与销毁
  device-transport/       本机管道、端到端传输和重连续传
  process-platform/       三平台进程树、句柄和后台运行
  system-integrations/    各平台钥匙串、桌面服务绑定、文件和持有机 Git 读取
  driver-claude/          官方 SDK 的宿主绑定
  driver-codex/           App Server 协议映射
  driver-agy/             ACP 与该厂商的协议扩展
  driver-local-harness/     用户本机 Harness 驱动，从注册器接收具名模型
  local-model-registry/     基模和 LoRA 版本注册、加载验证与回退引用
  plugin-sdk/             TS 类型、JS 接口、开发模板及可选 Wasm 绑定
  diagnostics/            本地结构化日志、指标、诊断包
plugins/
  memory-retriever/         可选语义检索器，仅通过受限宿主接口请求嵌入、读取候选集和提交派生行
  local-model-advisor/      RAW 可调用的顾问工具，经宿主代理访问本机推理服务
  template-runner/          预装的模板运行器：读只写文件的模板、建组织、回答约束询问
  template-company/         公司模板，只有文件，随软件预装
fixtures/
  provider-streams/       已脱敏的版本化三家报文
  upgrades/               可公开的旧格式最小数据
docs/                     产品依据、架构文档与公开契约说明
```

## 依赖方向

| 调用方 | 允许依赖 | 禁止跨过的边界 |
|---|---|---|
| 桌面、手机、CLI、MCP 代理 | contracts、传输客户端 | 不引入领域写方法、厂商 SDK 或 SQLite 数据句柄；渲染进程不拿老板控制密钥 |
| engine | command-runtime 的公开命令、查询端口、具体实现的组装构造器 | 仅在进程入口绑定实现；请求处理不按厂商、岗位头衔或行业分支 |
| command-runtime | 领域公开接口、事务及动作端口 | 不从其他领域内部目录读状态，不在事务内调用外部服务 |
| 各领域 | contracts 值类型、自有规则、显式传入的已确认事实 | 不导入 apps、数据库驱动、浏览器或其他领域私有表。跨域命令在同一本机事务组合，各 owner 决定自己的变更 |
| 存储与投影 | 领域端口、contracts、单一存储适配层 | 持久化实现把领域的条件落为唯一约束。投影不能执行预算、授权、派送或审批 |
| 守护与驱动 | process-platform、传输和驱动契约。执行机 supervisor 另可调用 system-integrations 的文件／Git 适配器与 artifact-store 的分块客户端。厂商库只在对应绑定可见 | supervisor 在持有机执行文件条件写、Git 读写与分块收发，只回报动作证据。世界库及资产登记仍由主机引擎提交。supervisor 不导入世界存储或厂商实现。可信端独占登录会话的发送权，第三方翻译器只能提出请求。进程树代理独立持有管道和系统句柄。未知事实返回可核对证据 |
| 插件、预设 | plugin-sdk 的公开版本、声明的贡献项、受限接口 | 不引用核心实现、其他插件私有目录、老板接口、裸网络或系统钥匙串 |
| 适配服务 | 对应外部系统与领域定义的端口 | 文件、Git、桌面、浏览器都回报同一套动作结果；实现不能另建业务流程 |

进程入口（engine、supervisor 的 main.ts）只负责创建、组装、生命周期和把请求转交给登记的处理函数，不写业务流程。开轮、消息处理这类流程放在所属模块（engine 的 `execution/`、`runtime/` 等），以显式参数接收依赖；新能力在自己的模块里实现，入口只加一行登记。检验办法：加一项能力要不要改入口里的流程代码。不设行数上限，不为减行数拆文件。

### 引擎按世界读写

| 职责 | 所属模块（`apps/engine/src/`） |
|---|---|
| 接入请求 | `main.ts` 组装进程和各世界的端口。`server.ts` 的 `startEngine` 核实例身份，按操作表派发本机请求。`runtime/operation-groups.ts` 登记操作及其校验器。`mcp/server.ts` 认证岗位会话，按同一操作的工具分支校验参数并交给登记的处理器。 |
| 打开、重开和通知 | `runtime/world-runtime.ts` 从实例目录找回已安装的世界，按需启动每个世界的写线程和读线程。首装期间，世界读口和实例名册都等首笔写入完成。`runtime/writer-config.ts` 绑定写身份。`runtime/writer-commands.ts` 在世界写线程启动采集、接通提交后通知，并处理写请求、就绪应答和关闭。 |
| 普通岗位来信 | `runtime/mail-routes.ts` 登记发信、派单和基础信箱读口。正式进程的查询和订阅由 `runtime/readers.ts` 交给世界读线程，`runtime/world-views.ts` 在同一已提交快照上读取来信、收件回执和水位。订阅沿用世界提交频道。 |
| 单次开轮 | `execution/prepare-round.ts` 编排本机一笔 `execution.prepare` 事务。`execution/round-preparation.ts` 读取岗位任命、账号和工作范围，准备本机或对端所需的开轮输入。`execution/round-admission.ts` 处理等待、准入和对端原启动号的核对。对端查询在写事务外执行，结果回到原世界复核后提交。 |

`execution/pending-recovery.ts` 定义开轮和投递共用的内部端口。各域在自己的写线程用 `register` 核定已有待核对记录，连同世界、域、原号、原身份、代次、行版本和证据引用交给 `lookup` 只读核对。结果可为已收、明确未发、仍未知、可按原操作处置。`settle` 在该域的写事务里复核原记录和版本后结算。仍未知时保留原记录，外部发送次数保持不变。

### 包与部署边界

公开入口用包导出表列出，内部模块不跨包相对导入。公开 schema 及生成源在 contracts；原生端生成类型标明来源，禁止手改副本。库结构和升级脚本在 sqlite-store；领域变更要由该领域维护者校验迁移语义。插件自己的状态迁移放插件包内。运行配置分设备、世界、账号、会话四层，解析后记录实际来源与版本。账号秘密不进仓库。

普通修改先找 [对象所有者](ARCHITECTURE.md)，复用公开操作。接新厂商交付驱动、清单、传输描述和录制样本；新增涉及开轮或授权的协议语义须在可信端实现并审查。加组织形态只改模板插件，不改引擎。增加公共能力才改 contracts；对应旧客户端回放、版本协商和兼容窗口同时更新。世界主机的开发启动顺序为独立实例根目录 → supervisor → engine → 所选客户端，实例资源的派生规则见[同机多实例](ENGINEERING_STANDARDS.md#同机多实例)。无界面的世界主机启动到 engine 即可接受配对。[执行机](ARCHITECTURE.md#执行机)由 supervisor 复用 device-transport 接受配对连接，按派单启动本机 driver-host 和 tree-proxy，无需启动 engine 或建世界库。插件调试使用独立世界及测试身份；停用该版本即可回到原贡献清单。发布、回滚和验证规则见 [工程规范](ENGINEERING_STANDARDS.md)。

**开源与闭源的分界（Atom-8）。** 分两个仓，各管各的。开源仓 Chaunyzhang/rawdesk（MIT）是引擎和 CLI 的开发源头，由研发这边维护：引擎、CLI（含老板命令）、驱动、守护、进程代理、契约和安全部件（持钥程序、本人确认服务、更新器验签）。桌面端基础版（`apps/desktop`，不含 `src/ui/extensions/` 下的扩展界面）也按 MIT 放开源仓，由产品那边维护，经开源仓 PR 合入（2026-12-08 老板定「基础版开源，Pro 闭源」）。闭源仓 Chaunyzhang/rawdesk-desktop 由产品那边维护，放 Pro 界面（`apps/desktop/src/ui/extensions/pro`）和品牌，按固定的引擎版本（开源仓的提交号或已发布的包版本）组装发版，所以桌面仓的一个提交仍对应一个完整版本。桌面端只经 `@rawdesk/contracts` 的公开导出和公开协议接入引擎；契约只增不改，旧版桌面接新版引擎不坏。需要前后端一起改的功能，先在开源仓发引擎接口，桌面仓再升引擎版本。刹车由开源引擎执行，桌面端只是发请求的客户端。社区修改直接进开源仓。自迭代：老板的在用实例按桌面仓批准的提交构建，引擎版本跟着它锁定的那一版走；只改引擎的修改，要在桌面仓升一下引擎版本才进在用版；开源用户的实例只在开源仓上自迭代。开源仓从一个不含 `apps/desktop` 的干净提交开始，不带旧历史；首发前保持私有。开源仓任何分支都不放扩展界面目录 `apps/desktop/src/ui/extensions/`。依赖检查用 dependency-cruiser，跑在 `pnpm test` 里。CLI 的展示层由产品那边设计，经开源仓的 PR 合入。
