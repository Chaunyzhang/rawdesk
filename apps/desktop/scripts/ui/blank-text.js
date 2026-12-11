/**
 * 去文字渲染（第 4 批“猜内容测试”用）。
 *
 * 把页面上每段文字换成同样宽度的灰条：文字仍占位但透明，所以布局一像素不变；
 * 灰条用原文字的颜色，主次层级还看得出来；图标（SVG / 图片）、部件外形和结构保持原样。
 * Canvas 里画的文字无法替换，会原样留下。
 *
 * 用法：在页面里执行本文件（Playwright `page.addScriptTag({ path })`，或粘贴到 DevTools），再调用
 *   blankText()  →  { bars, textOnlyClickables }
 * textOnlyClickables：去掉文字后看不出能点的元素（没有底色、边框、阴影、图标，只靠文字）。
 * 只改当前 DOM，用来截图；截完刷新页面即可恢复，不要在之后继续操作页面。
 */
function blankText(options) {
  const opts = options || {};
  const alpha = typeof opts.alpha === "number" ? opts.alpha : 0.45;
  const root = opts.root || document.body;
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "svg", "SVG", "TITLE"]);

  const style = document.createElement("style");
  style.textContent =
    "[data-ui-blank] ::placeholder{color:transparent!important}" +
    "[data-ui-blank] input,[data-ui-blank] textarea,[data-ui-blank] select{color:transparent!important;caret-color:transparent!important}" +
    ".ui-blank-bar{color:transparent!important;border-radius:2px;-webkit-box-decoration-break:clone;box-decoration-break:clone;text-decoration:none!important;text-shadow:none!important}";
  document.head.appendChild(style);
  document.documentElement.setAttribute("data-ui-blank", "");

  const withAlpha = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return c;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    const a = (p.length > 3 ? p[3] : 1) * alpha;
    return `rgba(${p[0]}, ${p[1]}, ${p[2]}, ${a})`;
  };

  const nodes = [];
  // 收集文字节点；遇到开放的 Shadow DOM（例如 GitHub 的相对时间）也走进去
  const skipped = (el) => {
    for (let p = el; p; p = p.parentElement) {
      if (SKIP.has(p.tagName) || p.closest("svg")) return true;
    }
    return false;
  };
  const collect = (scope) => {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        if (n.shadowRoot) collect(n.shadowRoot);
        continue;
      }
      if (!n.nodeValue || !n.nodeValue.trim() || !n.parentElement || skipped(n.parentElement)) continue;
      nodes.push(n);
    }
  };
  collect(root);

  for (const n of nodes) {
    const parent = n.parentElement;
    const cs = getComputedStyle(parent);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    const bar = document.createElement("span");
    bar.className = "ui-blank-bar";
    bar.style.background = withAlpha(cs.color);
    // 行内 !important 压过网站自己的 !important 样式
    bar.style.setProperty("color", "transparent", "important");
    bar.style.setProperty("-webkit-text-fill-color", "transparent", "important");
    bar.style.setProperty("text-shadow", "none", "important");
    bar.style.setProperty("border-radius", "2px");
    parent.replaceChild(bar, n);
    bar.appendChild(n);
  }

  // 输入框的值和占位字：同样用行内 !important，占位字直接清空（只为截图）
  for (const el of root.querySelectorAll("input, textarea, select")) {
    el.style.setProperty("color", "transparent", "important");
    el.style.setProperty("-webkit-text-fill-color", "transparent", "important");
    if (el.hasAttribute("placeholder")) el.setAttribute("placeholder", "");
  }

  // 去掉文字后，还看得出能点吗？
  const CLICKABLE =
    'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="link"], summary, select';
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const alphaOf = (c) => {
    if (!c || c === "transparent") return 0;
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return 1;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return p.length > 3 ? p[3] : 1;
  };
  const ownShape = (el) => {
    const cs = getComputedStyle(el);
    if (alphaOf(cs.backgroundColor) > 0.04 || cs.backgroundImage !== "none") return true;
    if (cs.boxShadow && cs.boxShadow !== "none") return true;
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      if (parseFloat(cs[`border${side}Width`]) > 0 && cs[`border${side}Style`] !== "none" && alphaOf(cs[`border${side}Color`]) > 0.05) return true;
    }
    return false;
  };
  // 同一种元素（标签 + id + 前两个 class 相同）归成一条，带数量和一个例子
  const keyOf = (el) => {
    const id = el.id ? `#${el.id}` : "";
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    return `${el.tagName.toLowerCase()}${id}${cls}`;
  };
  const labelOf = (el) => (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30);
  const groups = new Map();
  for (const el of root.querySelectorAll(CLICKABLE)) {
    if (!visible(el)) continue;
    if (el.querySelector("svg, img, canvas, video")) continue;
    let shaped = ownShape(el);
    for (const child of el.querySelectorAll("*")) {
      if (shaped) break;
      if (!child.classList.contains("ui-blank-bar") && ownShape(child)) shaped = true;
    }
    if (shaped) continue;
    const k = keyOf(el);
    const g = groups.get(k) || { count: 0, example: labelOf(el) };
    g.count += 1;
    groups.set(k, g);
  }
  const textOnlyClickables = [...groups].map(([k, g]) => `${k}${g.count > 1 ? ` ×${g.count}` : ""}，例如“${g.example}”`);

  // Canvas / WebGL 里画的字 DOM 改不到：发一个 ui:blank 事件，应用自己把画布里的字换成灰条，
  // 换完给那块 canvas 标 data-ui-blank="done"。没接的大画布会在报告里列出来。
  document.documentElement.setAttribute("data-ui-blank", "");
  window.dispatchEvent(new CustomEvent("ui:blank"));
  const canvases = [...document.querySelectorAll("canvas")].filter((c) => {
    const r = c.getBoundingClientRect();
    return r.width * r.height > 0.05 * innerWidth * innerHeight;
  }).length;

  return { bars: nodes.length, textOnlyClickables, canvases };
}

if (typeof window !== "undefined") window.blankText = blankText;
if (typeof module !== "undefined" && module.exports) module.exports = { blankText };
