# 组织模板插件标准

这份标准给人和 Agent 对照使用：只要按下面建一个文件夹、写好这几份文件，不用写任何代码，就能放进 RawDesk 里规定组织规矩、按种类加层和岗位、画组织图和拦住越界操作。

模板只管规矩，不预先建任何层或岗位。预装的模板运行器插件（`template-runner@1`）会按这份标准读模板、检查错误，并开放工具：建空组织（`templates.createOrganization`）、按种类加层（`templates.addNode`）、按种类加岗位并自动连上下级和默认帮手（`templates.addRole`），以及画组织图（`templates.orgChart`）。同一个模板可以反复建好几个组织，建好之后各组织互不影响；模板卸掉后，已经建出来的组织、层、岗位、Agent 和聊天记录都留着，只是不能再按种类往里加、组织图按普通链接平铺、约束也不再起作用，装回来就恢复。

---

## 一、文件夹长什么样

一个模板就是一个文件夹，放在用户数据目录的 `plugins/<模板号>/`（预装模板在软件安装包的 `plugins/<模板号>/`），里面只放文件、不放代码：

```text
<模板号>/
├─ plugin.json        插件清单：我是谁、版本多少、依赖 template-runner@1
├─ template.json      组织规矩：默认名、层种类与可挂处、岗位种类名单、上下级、默认帮手、约束
├─ roles/
│  └─ <种类>.md       每种岗位一份：开头几行写岗位资料与允许放置的层，下面正文写提示词
└─ README.md          在「＋」列表里给老板看的简短介绍
```

注意事项：
- 模板文件夹里不能出现代码入口（`plugin.json` 里不能写 `entry` 和 `provides`）。
- 模板不写工作目录；承载预算或凭据的层建出来时，默认使用当前世界的办公室目录（由引擎处理）；不承载预算和凭据的层，工作范围自动取最近的承载预算或凭据的上层（没有就取 `"world"`）。
- 模板里不修改系统内置的 `raw` 岗位提示词。`hierarchy` 里可以把 `raw` 当作上级种类，这样按种类添加对应岗位时会自动从世界的 `raw` 连出上下级链接。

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

### 2. `template.json`（组织规矩与约束）

必填 JSON 对象，字段如下（不再有 `nodes`、`relations`）：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 是 | 非空字符串 | 组织的默认名字。老板新建组织时填了自己的名字，就用老板填的。 |
| `nodeKinds` | 是 | 对象 | 声明这个模板里有哪些层种类、每种承载什么能力、能挂在哪（见下表）。不需要层的纯平级模板写 `{}`。 |
| `roleKinds` | 是 | 字符串数组 | 岗位种类名列表，至少一个；不能重复，也不能写 `"raw"`。每个种类必须对应 `roles/<种类>.md`。 |
| `hierarchyLinkKinds` | 条件 | 字符串数组 | 声明哪些 `kind` 的链接算作「上下级」链接，用来画树形组织图和做方向约束；添加岗位自动连线时使用第一种。声明了 `hierarchy` 时不能为空；全平级模板写 `[]` 或省略。 |
| `hierarchy` | 是 | 数组 | 上下级连线规则列表（见下表）。全平级模板写 `[]`。 |
| `defaultHelperRole` | 否 | 字符串 | 非末端岗位派临时 Worker 没指定底板时，默认用哪一种岗位（填 `roleKinds` 里的种类名）。 |
| `constraints` | 否 | 数组 | 声明式操作约束列表（见第三节）。没有约束写 `[]` 或省略。 |

#### `nodeKinds` 里每一种层怎么写

键名是你自己起的层种类名（例如 `"business"`、`"department"`，不能使用保留词 `"org"`），值是一个对象：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 否 | 非空字符串 | 这种层的中文称呼，比如 `"业务"`、`"部门"`。 |
| `carriesBudget` | 是 | 布尔值 | `true` 表示这种层可以单独设预算限额；`false` 表示不能。 |
| `carriesCredentials` | 是 | 布尔值 | `true` 表示这种层可以单独授权业务凭据；`false` 表示不能。 |
| `parents` | 是 | 非空字符串数组 | 允许这种层挂在哪，至少写一项：`"org"` 表示可直接挂在组织下面（不传 `parentNodeId`），也可以写 `nodeKinds` 里的其他层种类名。 |

#### `hierarchy` 里每条上下级规则怎么写

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `from` | 是 | 非空字符串 | 上级岗位种类名，填 `roleKinds` 里的种类名或内置的 `"raw"`。 |
| `to` | 是 | 非空字符串 | 下级岗位种类名，必须是 `roleKinds` 里的种类名（不能是 `"raw"`）。 |
| `responsibility` | 否 | 字符串 | 这条上下级关系的职责说明，会自动带进创建的链接里。 |

同一对 `(from, to)` 不能重复写两条，且 `from -> to` 不能构成环路（不能自环，也不能 `A -> B -> A`）。

---

### 3. `roles/<岗位种类>.md`（岗位种类定义与提示词）

每个列在 `template.json` `roleKinds` 里的岗位种类，必须在 `roles/` 下有一份同名的 `.md` 文件（不能多出未在 `roleKinds` 里声明的 `.md` 文件）。

文件分成两段：开头用两行单独的 `---` 包住岗位资料，下面正文就是这个岗位种类的提示词。

```markdown
---
displayName: 岗位显示名
responsibility: 一句话写清这个岗位负责什么
placedIn: ["business"]
terminal: false
---
这里是这个岗位实际收到的提示词正文，可以写多段。
```

开头 `---` 里面支持这些字段：

| 字段 | 必填 | 类型 | 什么意思 |
|---|---|---|---|
| `displayName` | 是 | 非空字符串 | 这种岗位的默认显示名，例如 `Leader`、`PM`；加岗位没传自定义名字时用它。 |
| `responsibility` | 是 | 非空字符串 | 岗位职责，写进组织对象。 |
| `placedIn` | 是 | 非空字符串数组 | 允许这种岗位放在哪，至少写一项：可填 `"org"`（可直接挂在组织下，不传 `nodeId`）或 `nodeKinds` 里的层种类名（支持行内 `["business"]` 或多行 `- business`）。 |
| `terminal` | 否 | 布尔值 | `true` 表示这是执行末端（例如最底层的 Worker），默认 `false`；写入岗位设置 `settings.terminal`，老板后续仍可修改。 |
| `permissionTags` | 否 | 字符串数组 | 权限标签（支持行内 `["a", "b"]` 或多行 `- a`）；受限制的权限标签由引擎提交时校验。 |
| `soul` | 否 | 字符串 | 岗位性格与行为设定，有就原样带进岗位设置。 |

开头 `---` 下面的正文必须非空，直接作为写进岗位设置的 `prompt`。

---

### 4. `README.md`（模板介绍）

非空 Markdown 文本，在老板点「＋」选模板时显示。

---

预装模板可以在 `requires` 中另列 `organization.inheritCreatorAgent@1`，由同样预装且明确提供该能力的运行器处理。通过已认证的岗位会话创建新岗时，宿主按发起岗位的有效任命和新岗的执行范围，在建岗事务内初始化绑定，保留原权限。该能力只适用于这次创建的岗位。已有岗位不改任，未提供该能力的模板、用户同名覆盖或没有发起岗位的操作不取得自动绑定权限。建岗后以返回的 `readiness` 判断是否能派单。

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
2. **必填项与字段白名单**：所有必填项非空，不允许出现标准以外的字段名（旧版 `nodes`、`relations`、`roles`、岗位里的 `executionScope` 等都会被拒）；`plugin.json` 必须写 `kind: "template"` 且 `requires` 含 `"template-runner@1"`。
3. **种类名前后对得上**：
   - `nodeKinds.<kind>.parents` 里的每一项，必须是 `"org"` 或 `nodeKinds` 里已声明的层种类。
   - `template.json` 的 `roleKinds` 与 `roles/*.md` 文件名一一对应（不能缺文件，也不能多出未声明的 `.md` 文件）。
   - `roles/<种类>.md` 的 `placedIn` 里的每一项，必须是 `"org"` 或 `nodeKinds` 里已声明的层种类。
   - `defaultHelperRole` 必须在 `roleKinds` 里存在。
   - `hierarchy[i].from` 必须是 `"raw"` 或 `roleKinds` 里的种类；`hierarchy[i].to` 必须是 `roleKinds` 里的种类（不能是 `"raw"`）。声明了 `hierarchy` 时 `hierarchyLinkKinds` 不能为空。
4. **层的挂法不成环**：把 `nodeKinds.<kind>.parents`（除 `"org"` 外）当成父子关系，检查不能出现自引用或任何环路（例如 `layer-a` 挂 `layer-b`，`layer-b` 又挂 `layer-a`）。
5. **上下级不成环**：把 `hierarchy` 规则当成有向边，检查不能有自环或任何多步环路（例如 `A -> B -> A`）。
6. **约束写法合法**：每条规则的 `ops` 非空且在允许列表内、`direction` 必须是上面六种之一、`allowRaw` 为布尔值、`reason` 若提供必须非空。

只要有任意一项不通过，运行器会抛出 `TemplateValidationError`，明确带出三个字段：
- `file`：出错的文件相对路径（例如 `template.json` 或 `roles/leader.md`）；
- `location`：具体字段路径（例如 `nodeKinds.layer-b.parents`、`hierarchy[0].to`、`hierarchy[1]`、`constraints[0].direction`、`frontmatter.placedIn[0]`）；
- `reason`：人类和 Agent 都能直接照改的具体原因。

---

## 五、运行器工具与自动连线规矩

模板运行器登记了 5 件工具，老板和 Agent 走同一套 `tools.call` 接口：

1. `templates.list`：列出已安装且可用的模板，带上 `nodeKinds`（含 `parents`）、`roleKinds`（含 `displayName`、`responsibility`、`placedIn`、`terminal`）、`hierarchy` 和 `hierarchyLinkKinds`。
2. `templates.createOrganization { templateId, name }`：只建一个空组织（`organization.apply` 的 `org` 步骤），组织来源记为该模板。
3. `templates.addNode { orgId, kind, name, parentNodeId? }`：检查组织的模板里有没有这个层种类、以及 `parentNodeId`（不传时代表直接挂在组织下 `"org"`）是否在该种类的 `parents` 允许范围里；不承载预算和凭据的层自动把 `executionScope` 设成最近的承载预算或凭据的上层。放错或组织不是该模板所建则拒收、零写入。
4. `templates.addRole { orgId, kind, nodeId?, name? }`：检查 `placedIn`（仅当 `placedIn` 包含 `"org"` 时允许省略 `nodeId`），`name` 省略时默认取该岗位种类的 `displayName`；一次 `organization.apply` 事务里同步完成：
   - 建岗位（带 `kind`、`nodeId`、模板的职责/提示词/`terminal`）；
   - 按 `hierarchy` 找上级：对每条 `to === kind` 规则，沿所在层及祖先层往上找最近的上级种类岗位（`from === "raw"` 时直接连世界 RAW）连到新岗位；
   - 按 `hierarchy` 接下级：对每条 `from === kind` 规则，把当前层及下级子树里还没有上级的下级种类岗位连到新岗位下面；
   - 维护 `defaultHelperRole`：新岗位不是末端且自己不是默认帮手种类时，按「当前层 → 下面各层 → 上面各层」依次找最近的默认帮手岗位设为它的 `defaultHelperRole`；新岗位就是默认帮手种类时，用 `{ op: "helper" }` 给同一层及上面各层里还没有默认帮手的非末端岗位补上。
5. `templates.orgChart { orgId }`：按 `hierarchyLinkKinds` 排成层级树；模板卸掉后按普通链接平铺。

老板直接用引擎的通用操作往组织里建岗位或节点仍然允许；那样建出来的岗位不带模板 `kind`，模板不会改它，也不替它自动连线。

---

## 六、例子 1：公司模板（有层种类、有上下级、无约束）

对应仓库里的 [plugins/template-company](../../plugins/template-company/template.json)：

- `plugin.json`
```json
{
  "id": "template-company",
  "version": "0.1.0",
  "name": "公司模板",
  "description": "【待产品定】按业务、部门与 Leader / PM / Worker 协作的公司组织模板。",
  "kind": "template",
  "requires": ["template-runner@1", "organization.inheritCreatorAgent@1"]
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
      "carriesCredentials": true,
      "parents": ["org"]
    },
    "department": {
      "displayName": "部门",
      "carriesBudget": false,
      "carriesCredentials": false,
      "parents": ["business"]
    }
  },
  "roleKinds": ["leader", "pm", "worker"],
  "hierarchyLinkKinds": ["link"],
  "hierarchy": [
    {
      "from": "raw",
      "to": "leader",
      "responsibility": "协调业务目标与进展汇报"
    },
    {
      "from": "leader",
      "to": "pm",
      "responsibility": "分解业务需求并组织交付"
    },
    {
      "from": "pm",
      "to": "worker",
      "responsibility": "执行具体任务并提交成果"
    }
  ],
  "defaultHelperRole": "worker",
  "constraints": []
}
```

- `roles/leader.md`（节选）
```markdown
---
displayName: Leader
responsibility: 对本业务的结果负责，把需求交给相应部门，汇总进展。
placedIn: ["business"]
terminal: false
---
围绕本业务的目标和材料工作，按需查部门的原始记录。...
```

使用效果：`templates.createOrganization` 只建出空组织；按需要加「业务」（挂组织下）和「部门」（挂业务下），再往业务加 Leader、往部门加 PM 与 Worker，无论先后顺序，系统都会自动连成 `Leader → PM → Worker` 树，并把非末端岗位的 `defaultHelperRoleId` 指向 Worker。

---

## 七、例子 2：测试用平级模板（无层种类、无上下级、同层派活约束）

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
  "roleKinds": ["peer-a", "peer-b"],
  "hierarchyLinkKinds": [],
  "hierarchy": [],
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
placedIn: ["org"]
terminal: false
---
在组织内与同层岗位协作，不假设存在上下级。
```

运行效果：建空组织后，按 `placedIn: ["org"]` 不传 `nodeId` 添加 `peer-a` 与 `peer-b`，没有任何上下级链接；两个岗位都在第 0 层，互相 `delegate` 放行，跨组织或跨层 `delegate` 被拒绝并给出 `reason`，而 `raw` 发起的 `delegate` 因 `allowRaw: true` 放行。
