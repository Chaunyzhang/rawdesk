# agy ACP 样本

2026-12-02，macOS 26.5.1 arm64，agy 1.5.22，官方登录，ACP 1 stdio。会话号和工具号已替换，握手、模型目录和报文只保留本用例消费的字段。来源为 RawDesk 的 Stage-2 实机实验。

| 样本 | 来源和观测 |
| --- | --- |
| session.json | baseline 的 initialize、session/new 回包。握手声明 resume 和 load，新会话列出了可选模型。握手未给账号身份。 |
| load-history.json | loaded-no-prompt 第 6～8 行。load 请求和响应之间的用户消息、工具和助手消息均无 messageId。实测窗口共 13 条更新。 |
| round.json | baseline 的原工具、权限、原 prompt 用量和取消缺测，local-deadline 的到期答复，loaded-no-prompt 的上下文占用，以及 configured 中更换 MCP 后首轮的工具调用和 B 端回值。 |
| model-steps.json | model-steps 的转录步骤 19、21、23。同号恢复并 set_model 后，前两步记录 Carbon，切回后下一轮记录 Hydrogen。set_model 自身只回空对象。 |
| quota.json | quota-before 的零轮 usage 快照。保留两个模型组各自的余额比例、窗口及重置时间。 |
| skill-read-1.5.23.json | 2026-12-03 在本机用本驱动调用 1.5.23 的 initialize、session/new 和 session/prompt。提示只带 Skill 路径，文件内有随机标记。首轮 read_file 开始和完成帧同时核到了所选路径与文件中的标记，随后原 prompt 回 end_turn。夹具替换了临时目录、调用号和随机标记。 |
| quota-1.5.27.json | 2026-12-09，macOS 26.3.1 arm64，agy 1.5.27 官方登录。在临时 HOME 下运行 `agy usage --json`，该 HOME 只链入本机登录钥匙串。原样保存 stdout：`conversation_id` 为空，`num_turns` 和 token 用量均为 0。该账号只回一个模型组，组内只有一个每周窗口。与 quota.json 相比多出 `response`、`usage`、`duration_seconds` 和各级 `description`，解析不读这些字段。 |

1.5.22 默认模式下，CLI 回读的允许规则为 `command(./match.sh)`。规则所列的命令和未列的 `./miss.sh` 均触发权限请求。ACP 未给命中规则和优先级，其他规则的覆盖情况未知。1.5.23 使用默认文件权限，本机单次拒绝 `./check.sh` 后未生成标记。两个版本均实测 `agy usage --json` 返回零轮。全局 MCP 屏蔽仍待证实，容量按含全局服务的整树计算。

1.5.27 的 `usage` 不再接受 `--app-data-dir`。参数放在子命令前后都报 `flags provided but not defined: -app-data-dir`，退出码为 2。它固定使用启动 HOME 下的 `.gemini/antigravity-cli`，登录按该 HOME 的 `Library/Keychains` 查找。HOME 下没有钥匙串时退出码为 1，stderr 为 `Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.`

用例把两段会话交错，并注入重复帧、过期代次、结构化 400 和未知终态包装，以验证分流与错误分类。这些故障组合是测试输入。模型、端点和 Skill 的实机证据分别来自上表所列会话。

round.json 中 usage 对应原 prompt 的 end_turn，cancelled 对应另一次 prompt 的 cancelled，deadlineReply 是原权限请求的取消答复。F10 用 ACP 解码器重放取消字段，再以错误请求号和 EOF 构造负例。断线时只观察到原 prompt 缺终态，实际执行结果未知。公共信箱受控进程按当前 sessionId 接取消，回执带原 prompt 调用号。
