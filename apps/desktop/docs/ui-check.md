# UI 自动检查套件（kit）

把 UI 规则从“写在文档里靠人记”变成“装在项目里自动查”：一条 `npm run ui:check`。

## 两层

| 层 | 目录 | 适用 | 内容 |
|---|---|---|---|
| 通用核心 | `kit/core/` | 任何网页项目：React、Vue、Svelte、纯 HTML、Electron…… | tokens、Stylelint、Tailwind 类名检查、截图 / 结构 / 性能测试、去文字截图、主角取证、预算、CI。测试只认网址，不管页面用什么写 |
| 技术栈适配 | `kit/adapters/react-vite/` | React + Vite + TypeScript | ESLint（hooks 用法、页面层内联样式、特例写理由）、类型检查、Vite 包体明细、样例应用 |
| 原生 | `kit/adapters/native/` | SwiftUI、Jetpack Compose、Flutter、React Native | tokens 生成原生代码、写死数值检查、组件查重；截图和性能用各平台工具（说明见该目录的 README） |

原生应用不用网页核心：`init-kit.py --stack native`（已有项目 `--existing` 会自动认出），说明见 `kit/adapters/native/README.md`。

## 安装

```bash
python3 -I <skill>/scripts/init-kit.py <项目目录>                # 新项目：核心 + React 适配 + 样例应用
python3 -I <skill>/scripts/init-kit.py <项目目录> --existing     # 已有项目：自动识别（原生 → 原生版；react + vite → React 适配；其他网页项目只装核心），不带样例
python3 -I <skill>/scripts/init-kit.py <项目目录> --stack web    # 指定只装通用核心
python3 -I <skill>/scripts/init-kit.py <项目目录> --stack web --with vue,tailwind   # 新项目指定样式写法；已有项目自动识别
cd <项目目录> && npm install && npm run ui:accept && npm run ui:check
```

- 不覆盖任何已有文件；`package.json` 逐项合并：缺的依赖和脚本补上，同名的保留项目自己的值并列出来。
- 第一次 `npm install` 生成的 `package-lock.json` 要提交，CI 里的 `npm ci` 靠它。
- 只装核心时要配三件事（安装脚本会提示）：
  1. `package.json` 的 `ui:serve`：启动应用的命令，端口 4173（或设 `UI_PORT`）；需要先构建就再加一条 `ui:build`；
  2. tokens 生成的 CSS 变量在 `src/ui/shared/ui/generated/`，在应用入口引入；
  3. `tests/screens.ts` 登记每个画面的网址。

## 三种样式写法都查

| 写法 | 怎么查 | 安装脚本做什么 |
|---|---|---|
| `.css` 文件 | Stylelint | 默认 |
| Vue / Svelte 组件里的 `<style>` 和 `style=""` | 同一套 Stylelint 规则（借 `postcss-html` 读组件文件） | 识别到 `vue` / `svelte` 依赖：加 `postcss-html`，`lint:css` 扩到 `.vue` / `.svelte` |
| styled-components / emotion 的 `styled`…`` / css`…`` 模板 | 同一套 Stylelint 规则（借 `postcss-styled-syntax`）；插值 `${...}` 运行时才算，跳过；对象写法 `css={{ color: '#f00' }}` 里的颜色由 `lint:code` 查 | 识别到这些依赖：加 `postcss-styled-syntax`，`lint:css` 扩到 `.js` / `.jsx` / `.ts` / `.tsx` |
| Tailwind 类名 | `tailwind-audit.mjs`（`npm run lint:tw`）：写死的任意值 `text-[#f00]` `p-[13px]`、默认色板 `bg-blue-500`、token 里没有的默认档位 `text-sm` `rounded-lg` | 识别到 `tailwindcss` 依赖：加 `lint:tw`，`npm run tokens` 多生成 `tokens.tailwind.css` |

**Tailwind 接 tokens**（v4）：入口 CSS 依次引入：

```css
@import 'tailwindcss';
@import './shared/ui/generated/tokens.light.css';
@import './shared/ui/generated/tokens.dark.css';
@import './shared/ui/generated/tokens.tailwind.css';
```

之后类名就是 token 名：`bg-surface-1`、`text-text-primary`、`border-border-subtle`、`text-body`（字号）、`rounded-panel`、`shadow-popover`、`font-medium`；切暗色跟着变。Tailwind 的默认色板和默认字号 / 圆角 / 阴影档位被关掉，写了也不生效，`lint:tw` 会指出来。间距沿用 Tailwind 的 4px 栅格（和 space token 一致）。引用 token 的任意值（`bg-[var(--color-accent)]`）和布局值（`w-[320px]`、`grid-cols-[240px_1fr]`）不算问题。

## 分层（任何 JS 系技术栈）

`ui-layers.json` 写清目录属于哪一层，`npm run lint:code`（`code-audit.mjs`）检查：

| 规则 | 例子 |
|---|---|
| 依赖方向反了 | `shared` 引用 `pages` |
| 同层模块互相引用 | 一个 feature 引用另一个 feature |
| 绕过入口 | 引用 `shared/ui/Panel.vue` 而不是 `shared/ui`（经它的 `index`） |
| 代码里写死的颜色 | `'#3366ff'`、`'rgba(0,0,0,.2)'`、`0x22aa88`（Canvas、图表配置、CSS-in-JS 对象、Vue / Svelte 的 `<script>`） |

React、Vue、Svelte、纯 JS / TS 都一样；路径别名默认 `@/ → src/ui/`，可在 `ui-layers.json` 的 `aliases` 改。确需例外：那一行或上一行写 `ui-exception: <ID> <原因>`。

## 页面上的三个标记（结构测试用，和框架无关）

| 标记 | 含义 | 测什么 |
|---|---|---|
| `data-ui-frame="名字"` | 固定外框（面板、看板、列） | 同一页面零 / 常规 / 超多数据下，外框都在，位置和大小不变（`tests/screens.ts` 的 `frameGroups`） |
| `data-ui-slot` | 有容量上限的槽位（滚动区） | 里面的条目不许被拦腰截断 |
| `data-ui-item` | 槽位里的一条 | 同上 |

## 一条命令

```bash
npm run ui:check
```

依次检查：

| 步骤 | 查什么 | 层 |
|---|---|---|
| tokens | 设计数值文件能否正常生成 CSS 变量 | 核心 |
| typecheck、lint:js（`ui:lint`） | 类型错误；hooks 用法、页面层写死内联样式、特例没写理由 | React 适配 |
| lint:css | 手写颜色 / 字号 / 圆角 / 阴影 / 间距、页面层写视觉样式、`transition: all`；含 Vue / Svelte 组件里的样式 | 核心 |
| lint:tw | Tailwind 类名里的写死数值、默认色板、默认档位（用 Tailwind 时才有） | 核心 |
| lint:code | 分层方向、同层互引、绕过入口、代码里写死的颜色（见上面“分层”） | 核心 |
| inventory | 同名或近名组件重复（`Card` / `CardNew` / `Card2`）；认 React / Vue / Svelte / SwiftUI | 核心 |
| build、bundle（`ui:build`） | 能否打包；每个大块里打进了哪些库 | React 适配 |
| test:ui | 截图对比、外框不变、条目不被截断、运行态视觉文法 | 核心 |
| test:perf | 每个画面的首屏 LCP、布局偏移 CLS、主线程阻塞 TBT、空闲帧数、首屏实际加载的 JS / CSS 体积（gzip）；单独跑，一次一个画面 | 核心 |

`ui:lint`、`ui:build` 由适配层提供，没有就跳过。

最后会列出 **“没测到”** 的部分：缺 `data-ui-frame` / `data-ui-slot` 标记、没登记 `frameGroups`、Canvas 区域。这些测试标成跳过，不算通过；交付说明里按“没跑”写，或补上标记后重跑。

另有两条不在 `ui:check` 里的命令：

- `npm run ui:ref -- <网址> [<网址> ...]`：打开同类产品的真实界面，拍原图和去文字图，生成 `ui-ref/index.html` 并排对比。去掉文字还认得出是哪类软件，靠的那块就是主角。第 2 批定主角时用（skill 的 LAY-8）。
- `npm run ui:blank`：把自己每个画面的文字换成同宽灰条，截图到 `ui-blank/`，并列出“去掉文字后看不出能点”的元素。第 4 批的猜内容测试用（skill 的 `review/guess-test.md`）。

以后可以按需加：无障碍扫描（axe-core）、重复代码（jscpd）、无用代码与没用到的依赖（knip）。

## 预算

所有上限都在根目录 `ui-budgets.json`，Spec 的 Manifest 指向它（`"budgets": { "source": "ui-budgets.json" }`，`performance` 同理），不另存一份。

- `budgets`：视觉文法上限（圆角档数、阴影层数、字号数……）
- `performance`：`lcp_ms`、`cls`、`tbt_ms`、`idle_fps`（空闲时每秒还在跑的帧数，默认 0）、`initial_js_kb_gz`、`initial_css_kb_gz`（浏览器里实测，任何打包工具都适用）、`chunk_kb_gz`（React 适配的包体明细）；`cpu_slowdown` 设为 4 可模拟中端手机
- `exceptions`：确需破例的画面或包体块，例如常驻动画的页面：

```json
{ "where": "arch", "metric": "idle_fps", "max": 60, "reason": "心跳动画常驻；三个帧循环已合并为一个" }
```

`reason` 必填，缺了测试直接报错。数字只在本机预览构建上测，作用是发现退步，不代替真机测量。

全绿才算基本要求在线。哪一步红了，按报错提示修。

## 已有项目：先记基线，只拦新增

老项目第一次跑通常报出成百上千个旧问题，一次修不完，又不能因此关掉检查：

```bash
npm run ui:baseline        # 把现状记进 ui-baseline/（要提交）
```

之后 `ui:check` 只拦**比基线多出来的**问题（CSS 规则、Tailwind 类名、代码结构、JS 规则、组件重复、视觉文法按“文件 + 规则”计数）。规则是**只降不升**：

- 修掉一些旧问题后再跑 `npm run ui:baseline`，基线跟着收紧；CI 里基线没收紧会失败，提醒把成果记下来；
- `ui:baseline` 拒绝把任何一项记得比原来多；换了规则等确需整体重记，用 `npm run ui:baseline -- --reset`，并在 Spec §7 写理由；
- 没有 `ui-baseline/` 就是严格模式，新项目不需要它；
- 性能不进基线：超预算要么修，要么在 `ui-budgets.json` 的 `exceptions` 登记并写理由，由人拍板。

还旧问题的顺序：结构（依赖方向、重复组件）→ 数值（写死的颜色字号）→ 格式。每批还完收紧一次基线。

## Canvas / WebGL

画在 Canvas 里的东西，DOM 检查（视觉文法、去文字）看不到，kit 会在“没测到”里列出来。补法：

- **颜色字号从 token 读**：绘制代码用 `getComputedStyle(document.documentElement).getPropertyValue('--color-...')` 取值，不写死；`lint:code` 会拦代码里写死的颜色。
- **接上去文字**：`ui:blank` 会在 window 上发 `ui:blank` 事件。应用监听它，把画布里的文字换成同宽灰条重画，然后给这块 canvas 加 `data-ui-blank="done"`：

```js
window.addEventListener('ui:blank', () => {
  scene.labels.forEach((l) => l.replaceWithBar()); // 应用自己的绘制逻辑
  canvas.dataset.uiBlank = 'done';
});
```

- 截图对比照常覆盖 Canvas（按像素比）。

## 目录约定

```
tokens/                 设计数值的唯一来源（改颜色、字号、圆角只改这里）
src/ui/shared/ui/          视觉原语：唯一允许写颜色、边框、圆角、阴影的地方；图标统一用 lucide-react，经 Icon 原语控制尺寸和线宽
src/ui/features/<名字>/    业务模块，外部只能通过它的 index.ts 引用
src/ui/pages/              页面：只排布局、组装原语和业务模块
src/ui/app/                入口、路由、原语画廊
tests/                  自动检查；__screenshots__ 里是截图标准照
docs/adr/               设计和架构决定的记录
```

## 常见操作

- **改了外观，而且是有意的**：`npm run ui:accept` 更新截图标准照（只更新截图，不跑其他检查），提交时让人看一眼差异图；在 `docs/adr/` 写一条记录。
- **确实需要破例**：在那一行上方写 `// eslint-disable-next-line 规则名 -- 理由` 或 `/* stylelint-disable-next-line 规则名 -- 理由 */`。JS 里不写理由会报错，破例不再需要时也会报错。
- **新增页面或画面**：加到 `tests/screens.ts`，它就会自动进入截图对比。

## 注意

- 构建会在 `dist` 里留下 `.map` 文件（只给包体检查用，页面不引用）。部署时排除 `*.map`，否则源码会被公开。
- 项目用 TypeScript 7 时，`typescript-eslint` 目前只支持到 6.x，`npm install` 会报依赖冲突：给 lint 单独装 TypeScript 6，或等上游支持后再开 `lint:js`，并在 Spec §2 写明。
- 已有项目第一次运行通常会报出大量旧账：先 `ui:accept` 定下截图标准照，再 `ui:baseline` 记基线（见上面“已有项目”），不要放宽规则。
- 截图标准照和操作系统、字体有关。在哪台机器（或哪个 CI 环境）上生成标准照，就要在同样的环境里比较。CI 默认用 `macos-latest`，标准照要在 Mac 上生成；团队里有其他系统时，改为只在 CI 里生成和比较。
