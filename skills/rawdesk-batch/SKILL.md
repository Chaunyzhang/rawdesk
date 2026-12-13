---
name: rawdesk-batch
description: 仅用于编写 RawDesk CLI 批量操作脚本。原生 MCP 操作无需读取。按会话清单定位，Codex 用 test -f "$RAWDESK_BATCH_SKILL" && cat "$RAWDESK_BATCH_SKILL"，缺失时勿猜路径。
---

# RawDesk 批量操作

原生工具可直接处理派单、模板和附件登记。`tools_describe` 返回的 `tools_call` 示例填入实际值即可调用。

派单后等来信，勿轮询或重派。lastDelivery.review 只代表本单验收，关联凭据看 dependencyReview。

批量脚本先用 `rawdesk tools search assignments` 和 `rawdesk tools describe assignments_read` 核对命令。内建按 command 传 `--params '<JSON>'`，按需加 `--target`、`--expected-version`。插件用 `rawdesk tools call --params '<JSON>'` 填 params.input。找不到 rawdesk 改用 `"$RAWDESK_CLI"`，无法连接时用原生 tools_call。

脚本只输出所需结果，例如查三张单的归属状态。

```sh
for id in 单号1 单号2 单号3; do
  rawdesk assignments read --target "$RAWDESK_ROLE" --params "{\"assignmentId\":\"$id\"}"
done | node -e '
  require("readline").createInterface({ input: process.stdin }).on("line", line => {
    const r = JSON.parse(line); console.log(r.assignment?.assignmentId, r.state?.status);
  });'
```

改动带 `--command-id`，同一操作重试复用。按 retry 处理，`reconcileFirst` 先读最新状态，`correctInput` 修正参数。需老板批准时停下等候，不得绕过。
