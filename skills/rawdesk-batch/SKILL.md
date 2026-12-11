---
name: rawdesk-batch
description: 批量操作。一次要查或改很多条、要连着做好几步、或者结果很长只要其中几项时，用 rawdesk 命令写个小脚本跑完，只把结论带回来。只调一两次的，直接用 RawDesk 的工具，不用这个。
---

# 批量操作

## 什么时候用
- 一次要查或改很多条，比如几十封信、好几个岗位、一串单子。
- 要连着做几步，后一步要用前一步的结果。
- 结果很长，你只需要其中几项。

只调一两次的，直接用 RawDesk 的工具，更简单。

## 怎么调
- 在终端里打 `rawdesk <领域> <动作> --params '<JSON>'`，结果是一行 JSON。
- 命令和 RawDesk 工具一一对应：工具 `conversation_read` 就是 `rawdesk conversation read`，参数一样。不清楚参数，先用 tools_describe 查。需要指定目标对象时（如读单子 `assignments read`、读会话 `conversation read`），加上 `--target "$RAWDESK_ROLE"`。
- 找不到 `rawdesk` 命令时，用 `"$RAWDESK_CLI"` 代替。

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
