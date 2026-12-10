import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));

const RULES = {
  wallClock: '等墙钟',
  timingMs: '按毫秒判快慢',
  compileInTest: '测试里现编程序',
  issueInTitle: '标题写单号',
  taskDir: '新文件放在按单号命名的目录',
};

const TARGET_FILE_RE = /(?:\.test\.(?:ts|tsx|mjs)|\.spec\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)|(?:^|\/)test\/.*\.(?:ts|mjs|cjs))$/;
const IGNORED_PATH_RE = /(?:^|\/)(?:node_modules|target|dist)\//;
const TYPE_DECL_RE = /\.d\.(?:ts|mts|cts)$/;
const TASK_DIR_RE = /(?:^|\/)test\/(?:[^/]+\/)*(?:stage-|slice-|task-|s\d|fix-)[^/]*\//i;
// 放行只认三类理由（老板 12-10「做干净为止」）：子进程到点不退才强杀、只记录不判、等没有事件可等的外部状态
const ALLOW_COMMENT_RE = /^\/\/\s*test-rules:\s*allow\s+(?:收尾兜底|只记录|外部状态轮询)[：:]/;

const WALL_CLOCK_CALL_RE = /\b(?:setInterval|sleep|delay|expect\.poll)\s*\(/g;
const SET_TIMEOUT_RE = /\bsetTimeout\s*\(/g;
// 固定时限的中止信号：到点就判失败，不能放行
const ABORT_TIMEOUT_RE = /\bAbortSignal\.timeout\s*\(/g;
// 拿当前时间和截止比、或算离截止还剩多久：等待循环的写法。同一行到点就报错的不能放行。
// 只把 Date.now() + n 写进数据（过期时间、唤醒条件的时间点）不算
const CLOCK_DEADLINE_RE = /\bDate\.now\(\)\s*(?:-\s*[\w$.]+\s*)?[<>]=?|(?<![=!<>-])[<>]=?\s*Date\.now\(\)|[\w$.\]]\s*-\s*Date\.now\(\)/g;
const FAILS_ON_TIMER_RE = /\breject\s*\(|\bthrow\b|\bError\s*\(/;
const FAKE_TIMERS_RE = /\bvi\.useFakeTimers\b/;
const TIMING_MS_RE = /\b(?:performance\.now\s*\(|process\.hrtime\b)/g;

const COMPILER_TOKEN_RE = /\b(?:clang(?:\+\+)?|gcc|swiftc|rustc|tsc)\b/g;
const SHELL_TWO_WORD_COMPILER_RE = /\b(?:swift\s+build|cargo\s+(?:build|test))\b/;
const SWIFT_BIN_RE = /(?:^|[/\\])swift(?:\.exe)?$/;
const CARGO_BIN_RE = /(?:^|[/\\])cargo(?:\.exe)?$/;

const TITLE_ID_CS_RE = /\b(?:F-?\d{1,3}[a-z]?|[HKUG]\d{2,4}[a-z]?|R-(?:i\d+|ichain|s\d+|overall)[a-z0-9-]*-\d+)\b|Task-[a-z][a-z0-9-]*/;
const TITLE_ID_CI_RE = /(?:\breview\b[^#\n]*#\d+|评审\s*#?\d+|(?:^|[(\[（]|(?:issue|fixes|reproduces)\s+)#\d+\b|\btask[-_](?=[a-z0-9-]*\d)[a-z0-9-]+\b|协调\s*\d+|\bslice[-_](?:i\d+|\d+[a-z0-9-]*)\b|\bstage[-_]\d+[a-z0-9-]*\b)/i;

const EXPR_END_KEYWORDS = new Set(['this', 'super', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const OP_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'typeof', 'void', 'delete',
  'await', 'yield', 'new', 'in', 'of', 'instanceof', 'else', 'do',
  'export', 'import', 'extends', 'implements',
]);

const BUILTIN_SPAWNERS = ['execFileSync', 'execFile', 'execSync', 'exec', 'spawnSync', 'spawn', 'fork'];
const TEST_CALL_RE = /(?<![.\w$])(?:describe|it|test)((?:\.(?:only|skip|todo|concurrent|sequential|fails|runIf|skipIf|each|for))*)\s*\(/g;

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePath(path) {
  return path.replaceAll('\\', '/');
}

function isTargetTestFile(relPath) {
  const path = normalizePath(relPath);
  if (IGNORED_PATH_RE.test(path) || TYPE_DECL_RE.test(path)) return false;
  return TARGET_FILE_RE.test(path);
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function canPrecedeRegex(prev) {
  if (!prev) return true;
  return prev !== 'id' && prev !== 'kw_expr_end' && prev !== 'num' &&
    prev !== 'str' && prev !== 're' && prev !== ')' && prev !== ']' &&
    prev !== '++' && prev !== '--';
}

/**
 * Single-pass lexical scan producing equal-length comment-stripped `code`,
 * string/regex-masked `codeNoStr`, line offsets, `allow` comment lines, and string literal spans.
 */
function scanSource(source) {
  const n = source.length;
  const code = new Array(n);
  const codeNoStr = new Array(n);
  const allowedLines = new Set();
  const lineStarts = [0];
  const stringChunks = [];
  const templateBraceStack = [];
  let braceDepth = 0;
  let lastSig = '';
  let line = 1;
  let i = 0;

  function put(idx, c, ns) {
    code[idx] = c;
    codeNoStr[idx] = ns;
    if (source[idx] === '\n') {
      line++;
      lineStarts.push(idx + 1);
    }
  }

  function scanTemplateBody() {
    let chunkStart = i;
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        put(i, ch, ' ');
        i++;
        if (i < n) {
          put(i, source[i], source[i] === '\n' ? '\n' : ' ');
          i++;
        }
      } else if (ch === '`') {
        if (i > chunkStart) stringChunks.push({ start: chunkStart, end: i, text: source.slice(chunkStart, i) });
        put(i, '`', '`');
        i++;
        lastSig = 'str';
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        if (i > chunkStart) stringChunks.push({ start: chunkStart, end: i, text: source.slice(chunkStart, i) });
        put(i, '$', '$');
        i++;
        put(i, '{', '{');
        i++;
        templateBraceStack.push(braceDepth);
        braceDepth++;
        lastSig = '{';
        return;
      } else {
        put(i, ch, ch === '\n' ? '\n' : ' ');
        i++;
      }
    }
    if (i > chunkStart) stringChunks.push({ start: chunkStart, end: i, text: source.slice(chunkStart, i) });
  }

  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\v' || ch === '\f') {
      put(i, ch, ch);
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const startLine = line;
      const start = i;
      while (i < n && source[i] !== '\n') {
        put(i, ' ', ' ');
        i++;
      }
      if (ALLOW_COMMENT_RE.test(source.slice(start, i))) allowedLines.add(startLine);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      put(i, ' ', ' ');
      i++;
      put(i, ' ', ' ');
      i++;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          put(i, ' ', ' ');
          i++;
          put(i, ' ', ' ');
          i++;
          break;
        }
        const nl = source[i] === '\n' ? '\n' : ' ';
        put(i, nl, nl);
        i++;
      }
      continue;
    }
    if (ch === '/' && canPrecedeRegex(lastSig)) {
      put(i, '/', '/');
      i++;
      let inClass = false;
      while (i < n) {
        const rc = source[i];
        if (rc === '\n') break;
        if (rc === '\\') {
          put(i, rc, ' ');
          i++;
          if (i < n && source[i] !== '\n') {
            put(i, source[i], ' ');
            i++;
          }
        } else if (rc === '[') {
          inClass = true;
          put(i, rc, ' ');
          i++;
        } else if (rc === ']') {
          inClass = false;
          put(i, rc, ' ');
          i++;
        } else if (rc === '/' && !inClass) {
          put(i, '/', '/');
          i++;
          while (i < n && /[a-z]/i.test(source[i])) {
            put(i, source[i], source[i]);
            i++;
          }
          break;
        } else {
          put(i, rc, ' ');
          i++;
        }
      }
      lastSig = 're';
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      put(i, q, q);
      i++;
      const start = i;
      while (i < n) {
        const sc = source[i];
        if (sc === '\\') {
          put(i, sc, ' ');
          i++;
          if (i < n) {
            put(i, source[i], source[i] === '\n' ? '\n' : ' ');
            i++;
          }
        } else if (sc === q) {
          stringChunks.push({ start, end: i, text: source.slice(start, i) });
          put(i, q, q);
          i++;
          break;
        } else if (sc === '\n') {
          stringChunks.push({ start, end: i, text: source.slice(start, i) });
          break;
        } else {
          put(i, sc, ' ');
          i++;
        }
      }
      lastSig = 'str';
      continue;
    }
    if (ch === '`') {
      put(i, '`', '`');
      i++;
      scanTemplateBody();
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      put(i, ch, ch);
      i++;
      lastSig = '{';
      continue;
    }
    if (ch === '}') {
      put(i, ch, ch);
      i++;
      if (templateBraceStack.length > 0 && braceDepth - 1 === templateBraceStack[templateBraceStack.length - 1]) {
        braceDepth--;
        templateBraceStack.pop();
        scanTemplateBody();
      } else {
        braceDepth--;
        lastSig = '}';
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === ')' || ch === ']') {
      put(i, ch, ch);
      i++;
      lastSig = ch;
      continue;
    }
    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      put(i, ch, ch);
      i++;
      put(i, ch, ch);
      i++;
      lastSig = ch + ch;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[a-zA-Z0-9_$]/.test(source[i])) {
        put(i, source[i], source[i]);
        i++;
      }
      const word = source.slice(start, i);
      if (EXPR_END_KEYWORDS.has(word)) lastSig = 'kw_expr_end';
      else if (OP_KEYWORDS.has(word)) lastSig = 'kw_op';
      else lastSig = 'id';
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[0-9a-zA-Z_.]/.test(source[i])) {
        put(i, source[i], source[i]);
        i++;
      }
      lastSig = 'num';
      continue;
    }
    put(i, ch, ch);
    i++;
    lastSig = ch;
  }

  return {
    lines: source.split(/\r?\n/),
    code: code.join(''),
    codeNoStr: codeNoStr.join(''),
    allowedLines,
    lineStarts,
    stringChunks,
  };
}

function indexToLine(lineStarts, idx) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= idx) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function findMatchingParen(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findFirstArgEnd(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return i;
    } else if (ch === ',' && depth === 1) {
      return i;
    }
  }
  return -1;
}

function extractCallArgsFromCode(text, openIdx) {
  const args = [];
  let depth = 0;
  let argStart = openIdx + 1;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === q) break;
        i++;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        args.push({ start: argStart, end: i });
        return args;
      }
    } else if (ch === ',' && depth === 1) {
      args.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  return args;
}

function collectSpawners(code, codeNoStr) {
  const spawners = new Set(BUILTIN_SPAWNERS);
  const cpNs = new Set(['child_process', 'child', 'actual', 'cp']);
  const builtinSet = new Set(BUILTIN_SPAWNERS);

  for (const m of code.matchAll(/import\s+(?:\*\s+as\s+([a-zA-Z_$][\w$]*)|([a-zA-Z_$][\w$]*)|\{([^}]+)\})\s+from\s+['"](?:node:)?child_process['"]/g)) {
    if (m[1]) cpNs.add(m[1]);
    if (m[2]) cpNs.add(m[2]);
    if (m[3]) {
      for (const part of m[3].split(',')) {
        const mm = part.trim().match(/^([a-zA-Z_$][\w$]*)(?:\s+as\s+([a-zA-Z_$][\w$]*))?$/);
        if (mm && builtinSet.has(mm[1]) && mm[2]) spawners.add(mm[2]);
      }
    }
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(?:([a-zA-Z_$][\w$]*)|\{([^}]+)\})\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g)) {
    if (m[1]) cpNs.add(m[1]);
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const mm = part.trim().match(/^([a-zA-Z_$][\w$]*)(?:\s*:\s*([a-zA-Z_$][\w$]*))?$/);
        if (mm && builtinSet.has(mm[1]) && mm[2]) spawners.add(mm[2]);
      }
    }
  }
  for (const m of codeNoStr.matchAll(/\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*promisify\s*\(/g)) {
    const pOpen = m.index + m[0].length - 1;
    const pClose = findMatchingParen(codeNoStr, pOpen);
    if (pClose > pOpen) {
      const inner = codeNoStr.slice(pOpen + 1, pClose);
      if (/\b(?:execFileSync|execFile|execSync|exec|spawnSync|spawn)\b/.test(inner)) spawners.add(m[1]);
    }
  }
  for (const m of codeNoStr.matchAll(/\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*([a-zA-Z_$][\w$]*)\.(execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\b/g)) {
    if (cpNs.has(m[2])) spawners.add(m[1]);
  }
  return { spawners, cpNs };
}

function checkFileLines(parsed, lineFilter) {
  const { lines, code, codeNoStr, allowedLines, lineStarts, stringChunks } = parsed;
  const seen = new Set();
  const hits = [];

  function report(lineNo, rule, allowable = true) {
    if (lineFilter && !lineFilter.has(lineNo)) return;
    if (allowable && allowedLines.has(lineNo)) return;
    const key = `${lineNo}\0${rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ line: lineNo, rule, text: (lines[lineNo - 1] ?? '').trim() });
  }

  // Rule 1: 等墙钟
  for (const m of code.matchAll(WALL_CLOCK_CALL_RE)) {
    report(indexToLine(lineStarts, m.index), RULES.wallClock);
  }
  for (const m of code.matchAll(ABORT_TIMEOUT_RE)) report(indexToLine(lineStarts, m.index), RULES.wallClock, false);
  if (!FAKE_TIMERS_RE.test(codeNoStr)) {
    for (const m of code.matchAll(CLOCK_DEADLINE_RE)) {
      const line = indexToLine(lineStarts, m.index);
      report(line, RULES.wallClock, !FAILS_ON_TIMER_RE.test(lines[line - 1] ?? ''));
    }
    for (const m of code.matchAll(SET_TIMEOUT_RE)) {
      const open = m.index + m[0].length - 1;
      const args = extractCallArgsFromCode(code, open);
      if (args.length < 2) continue;
      // 套接字的 socket.setTimeout(毫秒, 回调) 回调在第二个参数；延时不论写成字面量还是变量都算等墙钟
      const [callback, delay] = code[m.index - 1] === '.' ? [args[1], args[0]] : [args[0], args[1]];
      if (FAILS_ON_TIMER_RE.test(code.slice(callback.start, callback.end))) {
        report(indexToLine(lineStarts, m.index), RULES.wallClock, false);
        continue;
      }
      const rawArg2 = code.slice(delay.start, delay.end);
      const callLine = indexToLine(lineStarts, m.index);
      const leadWs = rawArg2.length - rawArg2.trimStart().length;
      const arg2Line = indexToLine(lineStarts, delay.start + leadWs);
      if (allowedLines.has(callLine) || allowedLines.has(arg2Line)) continue;
      const targetLine = (!lineFilter || lineFilter.has(callLine)) ? callLine : arg2Line;
      report(targetLine, RULES.wallClock);
    }
  }

  // Rule 2: 按毫秒判快慢
  for (const m of code.matchAll(TIMING_MS_RE)) {
    report(indexToLine(lineStarts, m.index), RULES.timingMs);
  }

  // Rule 3: 测试里现编程序
  const { spawners, cpNs } = collectSpawners(code, codeNoStr);
  const spawnerAlt = [...spawners].map(escapeRegex).join('|');
  const cpNsAlt = [...cpNs].map(escapeRegex).join('|');
  const spawnCallRe = new RegExp(
    `(?:(?<![.\\w$])(?:${spawnerAlt})|\\b(?:${cpNsAlt})\\.(?:execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)|\\bpromisify\\s*\\([^)]*(?:execFile|exec|spawn)[^)]*\\))\\s*\\(`,
    'g',
  );
  for (const m of codeNoStr.matchAll(spawnCallRe)) {
    const open = m.index + m[0].length - 1;
    const close = findMatchingParen(codeNoStr, open);
    if (close < 0) continue;
    const callLine = indexToLine(lineStarts, m.index);
    const slice = code.slice(open, close + 1);
    let reportedInCall = false;

    for (const cm of slice.matchAll(COMPILER_TOKEN_RE)) {
      const targetLine = indexToLine(lineStarts, open + cm.index);
      if (allowedLines.has(callLine)) {
        reportedInCall = true;
        continue;
      }
      report(targetLine, RULES.compileInTest);
      reportedInCall = true;
    }
    if (reportedInCall) continue;

    const callChunks = stringChunks.filter(chunk => chunk.start >= open && chunk.end <= close);
    let sawSwift = null;
    let sawCargo = null;
    for (const chunk of callChunks) {
      if (SHELL_TWO_WORD_COMPILER_RE.test(chunk.text)) {
        if (!allowedLines.has(callLine)) report(indexToLine(lineStarts, chunk.start), RULES.compileInTest);
        break;
      }
      if (SWIFT_BIN_RE.test(chunk.text)) sawSwift = chunk;
      else if (sawSwift && chunk.text === 'build') {
        if (!allowedLines.has(callLine)) {
          const bLine = indexToLine(lineStarts, chunk.start);
          const sLine = indexToLine(lineStarts, sawSwift.start);
          report((!lineFilter || lineFilter.has(bLine)) ? bLine : sLine, RULES.compileInTest);
        }
        break;
      }
      if (CARGO_BIN_RE.test(chunk.text)) sawCargo = chunk;
      else if (sawCargo && (chunk.text === 'build' || chunk.text === 'test')) {
        if (!allowedLines.has(callLine)) {
          const bLine = indexToLine(lineStarts, chunk.start);
          const cLine = indexToLine(lineStarts, sawCargo.start);
          report((!lineFilter || lineFilter.has(bLine)) ? bLine : cLine, RULES.compileInTest);
        }
        break;
      }
    }
  }

  // Rule 4: 标题写单号
  for (const m of codeNoStr.matchAll(TEST_CALL_RE)) {
    let open = m.index + m[0].length - 1;
    const mods = m[1] ?? '';
    if (/\.(?:runIf|skipIf|each|for)$/.test(mods)) {
      const c1 = findMatchingParen(codeNoStr, open);
      if (c1 < 0) continue;
      let j = c1 + 1;
      while (j < codeNoStr.length && /\s/.test(codeNoStr[j])) j++;
      if (codeNoStr[j] !== '(') continue;
      open = j;
    }
    const arg1End = findFirstArgEnd(codeNoStr, open);
    if (arg1End < 0) continue;
    const callLine = indexToLine(lineStarts, m.index);
    const titleChunks = stringChunks.filter(chunk => chunk.start >= open + 1 && chunk.end <= arg1End);
    for (const chunk of titleChunks) {
      if (TITLE_ID_CS_RE.test(chunk.text) || TITLE_ID_CI_RE.test(chunk.text)) {
        if (!allowedLines.has(callLine)) report(indexToLine(lineStarts, chunk.start), RULES.issueInTitle);
        break;
      }
    }
  }

  hits.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return hits;
}

function collectChangedTargets(base) {
  const tree = git(['rev-parse', '--verify', '--end-of-options', `${base}^{tree}`]).trim();
  const rawStatus = git(['-c', 'core.quotePath=false', 'diff', '--name-status', '--find-renames', '-z', tree, '--']);
  const tokens = rawStatus.split('\0');
  if (tokens.length && tokens.at(-1) === '') tokens.pop();

  const targets = new Map();
  const diffGroups = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = normalizePath(tokens[i + 1]);
      const newPath = normalizePath(tokens[i + 2]);
      i += 3;
      if (!isTargetTestFile(newPath) || !existsSync(join(root, newPath))) continue;
      if (!isTargetTestFile(oldPath)) {
        targets.set(newPath, { isNew: true, checkDir: true });
      } else {
        targets.set(newPath, { isNew: false, checkDir: !TASK_DIR_RE.test(oldPath) && TASK_DIR_RE.test(newPath) });
        diffGroups.push([oldPath, newPath]);
      }
    } else {
      const filePath = normalizePath(tokens[i + 1]);
      i += 2;
      if (status === 'D' || !isTargetTestFile(filePath) || !existsSync(join(root, filePath))) continue;
      const isNew = status === 'A';
      targets.set(filePath, { isNew, checkDir: isNew });
      if (!isNew) diffGroups.push([filePath]);
    }
  }

  const rawUntracked = git(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z']);
  for (const raw of rawUntracked.split('\0').filter(Boolean)) {
    const filePath = normalizePath(raw);
    if (!isTargetTestFile(filePath) || !existsSync(join(root, filePath))) continue;
    targets.set(filePath, { isNew: true, checkDir: true });
  }

  const addedLinesByFile = new Map();
  const MAX_ARGS_PER_BATCH = 200;
  for (let offset = 0; offset < diffGroups.length;) {
    const batch = [];
    while (offset < diffGroups.length && batch.length + diffGroups[offset].length <= MAX_ARGS_PER_BATCH) {
      batch.push(...diffGroups[offset]);
      offset++;
    }
    const diff = git([
      '-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false',
      'diff', '-U0', '--no-ext-diff', '--no-color', '--find-renames', tree, '--', ...batch,
    ]);
    let currentFile = null;
    let newLine = 0;
    let inHunk = false;
    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) {
        currentFile = null;
        inHunk = false;
      } else if (line.startsWith('+++ b/')) {
        currentFile = normalizePath(line.slice(6).replace(/\t$/, ''));
        if (!addedLinesByFile.has(currentFile)) addedLinesByFile.set(currentFile, new Set());
      } else if (line.startsWith('+++ /dev/null')) {
        currentFile = null;
        inHunk = false;
      } else if (line.startsWith('@@ ')) {
        const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
        if (m && currentFile) {
          newLine = Number(m[1]);
          inHunk = true;
        }
      } else if (inHunk && currentFile) {
        if (line.startsWith('+') && !line.startsWith('+++ ')) {
          addedLinesByFile.get(currentFile).add(newLine);
          newLine++;
        }
      }
    }
  }

  return { targets, addedLinesByFile };
}

function runChanged(base) {
  const started = performance.now();
  const { targets, addedLinesByFile } = collectChangedTargets(base);
  const errors = [];

  for (const [file, info] of [...targets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (info.checkDir && TASK_DIR_RE.test(file)) errors.push(`${file} · ${RULES.taskDir}`);
    let lineFilter = null;
    if (!info.isNew) {
      lineFilter = addedLinesByFile.get(file);
      if (!lineFilter || lineFilter.size === 0) continue;
    }
    const source = readFileSync(join(root, file), 'utf8');
    const parsed = scanSource(source);
    for (const hit of checkFileLines(parsed, lineFilter)) {
      errors.push(`${file}:${hit.line} · ${hit.rule} · ${hit.text}`);
    }
  }

  for (const line of errors) console.log(line);
  const elapsedMs = Math.round(performance.now() - started);
  console.log(`test-rules: ${errors.length} 个报错（检查 ${targets.size} 个文件，${elapsedMs} ms）`);
  return errors.length > 0 ? 1 : 0;
}

function runAll() {
  const started = performance.now();
  const rawFiles = git(['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const files = [...new Set(rawFiles.split('\0').filter(Boolean).map(normalizePath))]
    .filter(file => isTargetTestFile(file) && existsSync(join(root, file)))
    .sort();

  const fileCounts = {
    [RULES.wallClock]: 0,
    [RULES.timingMs]: 0,
    [RULES.compileInTest]: 0,
    [RULES.issueInTitle]: 0,
    [RULES.taskDir]: 0,
  };

  for (const file of files) {
    if (TASK_DIR_RE.test(file)) fileCounts[RULES.taskDir]++;
    const parsed = scanSource(readFileSync(join(root, file), 'utf8'));
    const hitRules = new Set(checkFileLines(parsed, null).map(hit => hit.rule));
    for (const rule of hitRules) fileCounts[rule]++;
  }

  const elapsedMs = Math.round(performance.now() - started);
  console.log(`test-rules --all（共检查 ${files.length} 个测试文件，耗时 ${elapsedMs} ms）`);
  for (const [rule, count] of Object.entries(fileCounts)) {
    console.log(`  ${rule}: ${count} 个文件`);
  }
  return Object.values(fileCounts).some(count => count > 0) ? 1 : 0;
}

function main() {
  const { values } = parseArgs({
    options: {
      changed: { type: 'string' },
      all: { type: 'boolean' },
    },
    strict: true,
  });
  if (Number(values.changed !== undefined) + Number(Boolean(values.all)) !== 1) {
    throw Error('用法：node scripts/test-rules.mjs --changed <基线提交> 或 --all');
  }
  if (values.all) return runAll();
  return runChanged(values.changed);
}

if (import.meta.main) {
  process.exitCode = main();
}
