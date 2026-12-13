---
name: rawdesk-batch
description: 批量操作或原生工具不可用时，用 rawdesk tools search 查命令，按需取参数。
---

# 按需查工具

- 单次优先原生调用。未预载用 `tools_search` 查名、`tools_describe` 取本步参数、`tools_call` 执行。搜索默认 5 项，按 totalMatches 缩小关键词，原生 limit 最多 50。
- 结果标有 `view=summary` 时可重读完整页，例如 `tools_call` 传 `{"name":"assignments_read","arguments":{"params":{"assignmentId":"原单ID"}},"fullResult":true}`。同世界地址按 self 补全。轮次原文用 `conversation_read_rounds` 传 `params.sourceId`，将 nextPart 填入 part 续读。
- 派单只带目标、约束、材料引用和验收要求。目录相对授权根，预检失败未派单，先报错。已有岗位自行领取，返工不重领。只等交货就结束本轮，来信唤醒，勿轮询。
- 逐单核对 lastDelivery。attachmentIndexes 指向本次交付的可读附件。先用 assignments_put_todo 验收子单，再带附件交回原单。挂载失败就报告缺口。总单须由其派单岗单独验收，review=accepted 才算通过。claimed 只表示归属。
- 总单 lastDelivery.sourceReviews 给出交回时的子单验收号及附件下标。rework 指向被退交付，previousAttachmentIndexes 是当时已有的附件，registeredAfterIndexes 是退回后才登记的附件。登记时间不能证明文件创建时间。
- 原生 artifacts_read 仅 verification.scope=file 且 matchesChunk、matchesAsset 都为 true 时整份摘要相符。独立复算对 mode="path" 返回的只读文件直接哈希，不转抄 Base64。

## 命令行与批量操作

`rawdesk tools list` 的 builtins 是内建名，tools 是插件。先 `rawdesk tools search assignments`，再 `rawdesk tools describe assignments_read`。内建按 command 传 `--params '<JSON>'`，按需加 `--target`、`--expected-version`。插件用 `rawdesk tools call --params '<JSON>'` 填 params.input。找不到 rawdesk 改用 `"$RAWDESK_CLI"`，无法连接时用原生 tools_call。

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
