# Codex 回放来源

2026-12-02，macOS 26.5.1 arm64，Codex CLI 0.171.0，ChatGPT 登录。下列文件节选自 Stage-2 协议实测。会话、轮、工具号和工作目录已替换，账号标识已移除，余额已遮盖。每个文件内的关联和原始先后顺序保留。

| 夹具 | 原录制 | 观察 |
| --- | --- | --- |
| thread-meter.jsonl | gates-a、gates-b | 同一 thread 跨轮和跨恢复的累计值。106281 在恢复后以另一轮号重复。 |
| early-stop.jsonl | cancel | 提交后很早打断的原轮。完整录制没有该轮的用量通知。 |
| late-item.jsonl | late | 第一个轮被打断，它的命令在第二轮完成后才报告退出码 0。 |
| account.jsonl | preflight-ok、gates-a | 显式读取与后续稀疏通知。普通额度的状态、窗口和 credits 分开。 |
| settings.jsonl | hot | 两轮的实际 MCP 回值，以及官方 rollout 的 turn_context 中记录的模型。 |
| approval.jsonl | late | 原连接的数字请求号 0 和对应的已解决通知。相同版本在可信项目命中 allow 规则时，脚本也能在没有回调的情况下执行。 |

2026-12-03 用同版本 CLI、空白官方配置和本机脚本化模型响应采集 skill-read.jsonl。真实 commandExecution 读出所选文件的一整行版本标记。该样本只证明工具回值、文件和轮次的关联。

同日真实 app-server 的 thread/start 返回 dangerFullAccess、untrusted、user。空配置根添加两个本地 MCP，用各子进程报告的 PID 和父 PID 核对。保留 selected 并传入 `-c mcp_servers.unused.enabled=false` 后，只启动 selected。又用四个服务验证了正式参数的内联表写法，逐名列出三个 enabled=false 项（其中两个名称含点），只启动 selected。thread/start 注入岗位端点配置后，可同时启动所选服务与岗位服务。用本机脚本化模型请求执行另一个本地脚本，宿主收到 item/commandExecution/requestApproval，原请求回 accept 后脚本成功退出。

CLI 类型声明里有 collabAgentToolCall，现有录制没有真实父子调用。子项启动、输出、终态、审批覆盖、单独停止和与父轮用量的关系均待 Slice-8 实测。

late-item.jsonl 第 4 帧是第二轮工具的 declined 结果，第 5 帧才是该轮的 completed 终态。第一轮的 interrupted 和迟到的工具退出各自保留原轮号。F10 回放用生产解码器分别核这三件事。公共信箱中的合成 CLI 在打断时返回 `interrupted`。回归负例临时将它改为 `completed`，验证断言能识别误报。管道丢失后的厂商终态没有录制，保持未知。
