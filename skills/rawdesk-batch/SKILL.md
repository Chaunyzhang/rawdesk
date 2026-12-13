---
name: rawdesk-batch
description: 批量操作或原生工具不可用时，用 rawdesk tools search 查命令，按需取参数。
---

# 批量操作

## 查找与调用
- 单次操作优先用原生工具。未预载的工具用 tools_search 查名、tools_describe 查参数、tools_call 调用。
- 原生工具不可用时，运行 `rawdesk tools search assignments`，再执行 `rawdesk tools describe assignments_read`。只查需要的工具。
- 按返回的 command 调用。内建命令用 `--params '<JSON>'`，没有默认目标时传 `--target`，需要版本时传 `--expected-version`。插件用 `rawdesk tools call --params '<JSON>'`，把参数填进返回的 params.input。
- 找不到 rawdesk 时改用 `"$RAWDESK_CLI"`。

- 会话内 `rawdesk tools list` 的 builtins 是内建名，tools 是插件。search 默认只列前 5 项，看 totalMatches 后缩小关键词，describe 用完整工具名。原生搜索 limit 最大 50。
- 打回后原领取人直接重交。验收请搜索“验收”，派单岗按 assignments_put_todo 说明记录最新 deliveryId，在原单 todos 核对。claimed 表示归属。

## 写成脚本
- 用 shell 或 node 写一个小脚本：循环调用、筛选、汇总，只打印最后要的结论。
- 中间结果不要整段打印出来，打印出来就进了你的上下文。

例子：看三张单子各自到哪一步了，只要单号和状态。

```sh
for id in 单号1 单号2 单号3; do
  rawdesk assignments read --target "$RAWDESK_ROLE" --params "{\"assignmentId\":\"$id\"}"
done | node -e '
  require("readline").createInterface({ input: process.stdin }).on("line", line => {
    const r = JSON.parse(line); console.log(r.assignment?.assignmentId, r.state?.status);
  });'
```

## 改东西时
- 每个改动带 `--command-id`；同一件事重试时用同一个，不会重复执行。
- 失败时按返回里的 `retry` 提示处理：`reconcileFirst` 先读最新再改，`correctInput` 改参数再试。
- 返回说要等老板批准的，停下来等，不要换别的办法绕过去。

## 连不上时
提示连不上 RawDesk（比如在隔离环境里），改用 RawDesk 工具里的 tools_call 调同一个操作。
