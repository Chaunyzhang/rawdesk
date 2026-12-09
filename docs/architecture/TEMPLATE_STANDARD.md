# 组织模板插件标准

这份标准给人和 Agent 对照使用：只要按下面建一个文件夹、写好这几份文件，不用写任何代码，就能放进 RawDesk 里建组织、画组织图和拦住越界操作。

预装的模板运行器插件（`template-runner@1`）会按这份标准读模板、检查错误，并把模板转成引擎的一次提交（`organization.apply`）。同一个模板可以反复建好几个组织，建好之后各组织互不影响；模板卸掉后，已经建出来的组织、岗位、Agent 和聊天记录都留着，只是组织图按普通链接平铺，约束也不再起作用，装回来就恢复。

---

## 一、文件夹长什么样

一个模板就是一个文件夹，放在用户数据目录的 `plugins/<模板号>/`（预装模板在软件安装包的 `plugins/<模板号>/`），里面只放文件、不放代码：

```text
<模板号>/
├─ plugin.json        插件清单：我是谁、版本多少、依赖 template-runner@1
├─ template.json      组织结构：节点种类、节点、岗位名单、链接、上下级、默认帮手、约束
├─ roles/
│  └─ <岗位键>.md     每个岗位一份：开头几行写岗位资料，下面正文写提示词
└─ README.md          在「＋」列表里给老板看的简短介绍
```

注意事项：
- 模板文件夹里不能出现代码入口（`plugin.json` 里不能写 `entry` 和 `provides`）。
- 模板不写工作目录；承载预算或凭据的节点建出来时，默认使用当前世界的办公室目录（由引擎处理）。
- 模板里不修改系统内置的 `raw` 岗位提示词。链接里可以把 `raw` 当作来源或目标，这样建组织时会自动连上世界的 `raw`。

---

## 二、每个文件写什么、每个字段什么意思

### 1. `plugin.json`（插件清单）

必填 JSON 对象，不能写清单范围外的多余字段：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `id` | 是 | 非空字符串 | 模板插件的唯一编号，比如 `template-company`、`studio-flat`。 |
| `version` | 是 | 非空字符串 | 版本号，比如 `0.1.0`。 |
| `name` | 是 | 非空字符串 | 显示给老板看的名字，比如 `公司模板`。 |
| `description` | 是 | 非空字符串 | 一句话说明这个模板是干什么的。 |
| `kind` | 是 | 固定 `"template"` | 声明这是只写文件的模板插件。不能写 `entry` 和 `provides`。 |
| `requires` | 是 | 字符串数组 | 必须包含 `"template-runner@1"`，表示交给模板运行器插件运行。 |

---

### 2. `template.json`（组织结构与规则）

必填 JSON 对象，字段如下：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 是 | 非空字符串 | 组织的默认名字。老板新建组织时填了自己的名字，就用老板填的。 |
| `nodeKinds` | 是 | 对象 | 先声明这个模板里有哪些节点种类，以及哪种能记预算、哪种能放凭据（见下表）。如果模板不建节点，写 `{}`。 |
| `nodes` | 是 | 数组 | 开局一起建出来的节点列表。没有节点就写 `[]`。 |
| `roles` | 是 | 字符串数组 | 岗位键名列表，至少一个；不能重复，也不能写 `"raw"`。每个键名必须对应 `roles/<键名>.md`。 |
| `hierarchyLinkKinds` | 否 | 字符串数组 | 声明哪些 `kind` 的链接算作「上下级」链接，用来画树形组织图和做方向约束。不写或写 `[]` 表示全平级，没有上下级。 |
| `defaultHelperRole` | 否 | 字符串 | 非末端岗位派临时 Worker 没指定底板时，默认用哪一个岗位（填 `roles` 里的键名）。 |
| `relations` | 是 | 数组 | 开局要连上的链接列表。没有链接就写 `[]`。 |
| `constraints` | 否 | 数组 | 声明式操作约束列表（见第三节）。没有约束写 `[]` 或省略。 |

#### `nodeKinds` 里每一种节点怎么写

键名是你自己起的种类名（例如 `"business"`、`"department"`），值是一个对象：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 否 | 非空字符串 | 这种节点的中文称呼，比如 `"业务"`、`"部门"`。 |
| `carriesBudget` | 是 | 布尔值 | `true` 表示这种节点可以单独设预算限额；`false` 表示不能。 |
| `carriesCredentials` | 是 | 布尔值 | `true` 表示这种节点可以单独授权业务凭据；`false` 表示不能。 |

#### `nodes` 里每个节点怎么写

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `key` | 是 | 非空字符串 | 模板内节点代号，不能用 `"world"` 或 `"raw"`，节点之间不能重名。 |
| `kind` | 是 | 非空字符串 | 必须是 `nodeKinds` 里已经声明过的种类名。 |
| `displayName` | 是 | 非空字符串 | 节点显示名称。 |
| `responsibility` | 否 | 字符串 | 这个节点的职责说明。 |
| `rules` | 否 | 字符串 | 节点规则文本，引擎会注入在该范围干活的岗位提示词里。 |
| `executionScope` | 条件 | 字符串 | 填 `"world"` 或某个承载型节点的 `key`。如果当前节点自己就承载预算或凭据，省略时默认指向它自己；如果它既不承载预算也不承载凭据（比如 `"department"`），就必须明确指明它挂在哪个承载型节点或 `"world"` 上。 |

#### `relations` 里每条链接怎么写

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `kind` | 是 | 非空字符串 | 链接种类名，比如 `"link"`、`"reports_to"`。如果写进 `hierarchyLinkKinds`，它就表示从 `from` 到 `to` 的上下级关系。 |
| `from` | 是 | `{ "kind": "role" \| "node", "key": "..." }` | 起点。`kind` 是 `"role"` 时，`key` 可以写 `roles` 里的键名或内置的 `"raw"`；`kind` 是 `"node"` 时，`key` 必须是 `nodes` 里的节点键名。 |
| `to` | 是 | `{ "kind": "role" \| "node", "key": "..." }` | 终点，校验规则同 `from`。 |
| `responsibility` | 否 | 字符串 | 这条协作或交办关系的说明。 |

同一套 `(kind, from, to)` 不能重复写两条。

---

### 3. `roles/<岗位键>.md`（岗位定义与提示词）

每个列在 `template.json` `roles` 里的岗位，必须在 `roles/` 下有一份同名的 `.md` 文件（不能多出未在 `roles` 里声明的 `.md` 文件）。

文件分成两段：开头用两行单独的 `---` 包住岗位资料，下面正文就是这个岗位的提示词。

```markdown
---
displayName: 岗位显示名
responsibility: 一句话写清这个岗位负责什么
executionScope: business
terminal: false
---
这里是这个岗位实际收到的提示词正文，可以写多段。
```

开头 `---` 里面支持这些字段：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 是 | 非空字符串 | 显示给老板看的名字，比如 `Leader`、`PM`。 |
| `responsibility` | 是 | 非空字符串 | 岗位职责，写进组织对象。 |
| `executionScope` | 否 | 字符串 | `"world"` 或某个承载预算/凭据的节点 `key`；不写默认 `"world"`。 |
| `terminal` | 否 | 布尔值 | `true` 表示这是执行末端（例如最底层的 Worker），默认 `false`。 |
| `permissionTags` | 否 | 字符串数组 | 权限标签（支持行内 `["a", "b"]` 或多行 `- a`），不能包含带 `private` 的标签。 |
| `soul` | 否 | 字符串 | 岗位性格与行为设定，有就原样带进岗位设置。 |
| `defaultHelperRole` | 否 | 字符串 | 单独覆盖本岗位的默认帮手岗位键名；填 `"none"` 表示本岗位不设默认帮手。 |
| `key` | 否 | 字符串 | 若写了，必须与文件名 `<岗位键>.md` 一致。 |
| `contextHint` | 否 | 字符串 | 可选补充提示，会按换行接在正文后面（沿用原有拼接顺序）。 |
| `escalationHint` | 否 | 字符串 | 可选上报提示，会按换行接在最后（沿用原有拼接顺序）。 |

开头 `---` 下面的正文加上可选的 `contextHint`、`escalationHint`（过滤掉空段后用 `\n` 拼接）必须非空，成为最终写进岗位设置的 `prompt`。

---

### 4. `README.md`（模板介绍）

非空 Markdown 文本，在老板点「＋」选模板时显示。

---

## 三、约束怎么写（`constraints`）

不写约束或写 `constraints: []` 时，模板运行器对所有操作都放行。

要限制组织里的操作方向，在 `template.json` 的 `constraints` 数组里写一条或多条规则。每次操作都会检查所有 `ops` 命中的规则；只要有一条不通过，就拒绝该操作并返回那条规则的 `reason`。

每条规则支持四个字段：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `ops` | 是 | 字符串数组 | 这条规则管哪些操作，至少写一个。可选值：`delegate`（派活）、`spawnWorker`（派临时 Worker）、`send`（给岗位传话/点名）、`createMember`（往组织里加岗位或节点）、`link`（连链接）、`unlink`（断链接）、`archive`（归档对象）。 |
| `direction` | 是 | 字符串 | 方向限制（见下表）。 |
| `allowRaw` | 否 | 布尔值 | 是否把世界内置的 `raw` 列为例外（默认 `false`）。设成 `true` 时：`raw` 发起的操作放行，发给 `raw` 的目标也在目标列表里跳过限制。 |
| `reason` | 否 | 非空字符串 | 拒绝时返回给引擎和调用方的原因说明；不写则用运行器自带的默认占位说明。 |

#### `direction` 的六种写法

| 取值 | 什么意思 |
|---|---|
| `"down"` | 只能沿 `hierarchyLinkKinds` 声明的上下级链路**往下**（发起者必须是目标岗位的直接或间接上级）。 |
| `"up"` | 只能沿上下级链路**往上**（目标必须是发起者的直接或间接上级）。 |
| `"adjacent"` | 只能对上下级链路里**相邻一级**的岗位发起（直接上级对直接下级，或直接下级对直接上级）。 |
| `"sameLevel"` | 只能对同一组织里**同一层**的岗位发起（按上下级有向图的根到节点最长路径深度算层号；没有上下级链接的同级岗位都在第 0 层；跨组织或不在本组织的岗位不在同一层，会被拒绝）。 |
| `"any"` | 方向不限（一律放行）。 |
| `"none"` | 禁止这组操作（仅在 `allowRaw: true` 且由 `raw` 发起时例外）。 |

---

## 四、检查会查什么、报错长什么样

不管是人写的还是 Agent 写的模板，运行器在 `loadTemplate(dir)`（也是安装与加载时跑的同一道检查）里按下面顺序校验：

1. **文件齐全与可读**：`plugin.json`、`template.json`、`README.md`、`roles/` 必须存在；JSON 合法、`README.md` 非空、`roles/*.md` 开头必须有配对的 `---`。
2. **必填项与字段白名单**：所有必填项非空，不允许出现标准以外的拼写错误字段名；`plugin.json` 必须写 `kind: "template"` 且 `requires` 含 `"template-runner@1"`。
3. **键名前后对得上**：
   - `nodes[i].kind` 必须在 `nodeKinds` 里声明过。
   - `nodes[i].executionScope` 和岗位里的 `executionScope` 如果不是 `"world"`，必须指向存在的节点，且该节点的种类必须至少承载预算或凭据之一。
   - `template.json` 的 `roles` 与 `roles/*.md` 文件名一一对应（不能缺文件，也不能多出未声明的 `.md` 文件）；岗位文件里若写了 `key`，必须和文件名一致。
   - `defaultHelperRole` 和每条 `relations[i].from/to` 引用的节点或岗位键名必须存在（`role` 允许 `"raw"`）。
4. **上下级链接不成环**：把 `hierarchyLinkKinds` 声明的链接当成有向边，检查不能有自环或任何多步环路（例如 `A -> B -> A`）。
5. **约束写法合法**：每条规则的 `ops` 非空且在允许列表内、`direction` 必须是上面六种之一、`allowRaw` 为布尔值、`reason` 若提供必须非空。

只要有任意一项不通过，运行器会抛出 `TemplateValidationError`，明确带出三个字段：
- `file`：出错的文件相对路径（例如 `template.json` 或 `roles/leader.md`）；
- `location`：具体字段路径（例如 `relations[0].to.key`、`relations[1]`、`constraints[0].direction`、`frontmatter.key`）；
- `reason`：人类和 Agent 都能直接照改的具体原因。

---

## 五、例子 1：公司模板（有节点、有上下级、无约束）

对应仓库里的 [plugins/template-company](../../plugins/template-company/template.json)：

- `plugin.json`
```json
{
  "id": "template-company",
  "version": "0.1.0",
  "name": "公司模板",
  "description": "【待产品定】按业务、部门与 Leader / PM / Worker 协作的公司组织模板。",
  "kind": "template",
  "requires": ["template-runner@1"]
}
```

- `template.json`
```json
{
  "displayName": "公司",
  "nodeKinds": {
    "business": {
      "displayName": "业务",
      "carriesBudget": true,
      "carriesCredentials": true
    },
    "department": {
      "displayName": "部门",
      "carriesBudget": false,
      "carriesCredentials": false
    }
  },
  "nodes": [
    {
      "key": "business",
      "kind": "business",
      "displayName": "默认业务",
      "responsibility": "承载业务的独立工作目录、预算与凭据范围。",
      "executionScope": "business"
    }
  ],
  "roles": ["leader", "pm", "worker"],
  "hierarchyLinkKinds": ["link"],
  "defaultHelperRole": "worker",
  "relations": [
    {
      "kind": "link",
      "from": { "kind": "role", "key": "raw" },
      "to": { "kind": "role", "key": "leader" },
      "responsibility": "协调业务目标与进展汇报"
    },
    {
      "kind": "link",
      "from": { "kind": "role", "key": "leader" },
      "to": { "kind": "role", "key": "pm" },
      "responsibility": "分解业务需求并组织交付"
    },
    {
      "kind": "link",
      "from": { "kind": "role", "key": "pm" },
      "to": { "kind": "role", "key": "worker" },
      "responsibility": "执行具体任务并提交成果"
    }
  ],
  "constraints": []
}
```

- `roles/leader.md`（节选）
```markdown
---
displayName: Leader
responsibility: 对本业务的结果负责，把需求交给相应部门，汇总进展。
executionScope: business
terminal: false
---
围绕本业务的目标和材料工作，按需查部门的原始记录。...
```

组织图结果：每个用它建出来的组织，`Leader → PM → Worker` 会排成一棵独立的树（`raw → Leader` 作为外部连线保留在普通链接里）。

---

## 六、例子 2：测试用平级模板（无节点、无上下级、同层派活约束）

对应仓库测试夹具里的 [plugins/template-runner/test/fixtures/flat-peer](../../plugins/template-runner/test/fixtures/flat-peer/template.json)：

- `plugin.json`
```json
{
  "id": "test-flat-peer",
  "version": "0.1.0",
  "name": "测试平级模板",
  "description": "【待产品定】仅用于测试：两个同级岗位、无上下级链接、仅允许同层派活（RAW 例外）。",
  "kind": "template",
  "requires": ["template-runner@1"]
}
```

- `template.json`
```json
{
  "displayName": "平级协作团队",
  "nodeKinds": {},
  "nodes": [],
  "roles": ["peer-a", "peer-b"],
  "hierarchyLinkKinds": [],
  "relations": [],
  "constraints": [
    {
      "ops": ["delegate"],
      "direction": "sameLevel",
      "allowRaw": true,
      "reason": "【待产品定】仅允许向同一组织里同层的岗位派活。"
    }
  ]
}
```

- `roles/peer-a.md`
```markdown
---
displayName: Peer A
responsibility: 同级协作岗位甲，直接按消息与原单协作。
executionScope: world
terminal: false
---
在组织内与同层岗位协作，不假设存在上下级。
```

运行效果：`toApplySteps` 只生成 1 个组织步骤和 2 个同级岗位步骤，没有任何链接步骤；两个岗位都在第 0 层，互相 `delegate` 放行，跨组织或跨层 `delegate` 被拒绝并给出 `reason`，而 `raw` 发起的 `delegate` 因 `allowRaw: true` 放行。
