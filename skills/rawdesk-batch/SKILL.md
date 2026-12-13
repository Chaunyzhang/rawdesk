---
name: rawdesk-batch
description: 仅在编写 RawDesk CLI 批量操作脚本时使用。当前上下文已有同版说明可直接复用。按会话清单定位，Codex 可读 "$RAWDESK_BATCH_SKILL"，勿猜用户目录。
---

# RawDesk 批量操作

单次调用优先用原生工具。未预载时用 `tools_search` 查名，`tools_describe` 查参数，`tools_call` 执行。要取完整结果可传 `{"name":"assignments_read","params":{"assignmentId":"原单ID"},"fullResult":true}`。

派单后等来信，勿轮询或重派。领取后返工不重领。验收看本单 lastDelivery.review，claimed 只说明归属。核验附件用 artifacts_read 的 params.mode="path" 一次取校验和只读副本，整份须 scope=file 且 matchesChunk、matchesAsset 均为 true。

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
