// 开源仓只放项目源码：扫改动里的个人信息，命中就非零退出。
// 两层规则：仓里的通用规则（下面的 RULES），和本机名单（仓外文件，不存在就跳过）。
// 输出只有「位置 · 规则名」，不输出命中的内容：命中的东西本身就是不该外传的。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

// 钩子按这一行认脚本版本：没有这一行的旧分支（还不会 --staged / --message）钩子直接放行，不误拦。
export const HOOK_MODES = ['staged', 'message'];

export const DEFAULT_DENYLIST = join(homedir(), '.config', 'rawdesk', 'private-denylist.txt');

// 测试和文档里用的假用户名，大小写不论。
export const ALLOWED_USER_NAMES = new Set([
  'a', 'agent', 'demo', 'fixture', 'owner', 'test',
]);
// 公开的占位邮箱：GitHub 隐藏邮箱、RFC 2606 保留域名（example.* 和 .test/.example/.invalid/.localhost 结尾）。
const ALLOWED_EMAIL_DOMAIN_RE = /(?:^|\.)(?:users\.noreply\.github\.com|example\.(?:com|org|net)|test|example|invalid|localhost)$/i;

// 依赖锁文件：内容是第三方包发布时带的元数据（作者邮箱等），不是我们写的；通用规则不扫，本机名单照扫。
export const THIRD_PARTY_FILES = new Set(['pnpm-lock.yaml']);

// 正则源码里插 \s* 隔开关键词，这个文件自己扫自己不会命中。
const USER_HOME_RE = /(?:\/Users\/|\/home\/|\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))([^/\\\s'"`$<>{}()[\]*,;:|]+)/g;
const EMAIL_RE = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
const OWNER_QUOTE_RE = /老板\s*原话/;
const ALIGNMENT_FILE_RE = /对齐\s*记录/;
const INSTANCE_DIR_RE = /RawDesk(?:\/|\\{1,2})instances(?:\/|\\{1,2})[\w.-]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export const RULES = {
  userHome: '本机用户目录',
  email: '邮箱',
  ownerQuote: '老板的原话',
  alignmentFile: '对齐的记录文件',
  instanceDir: '真实实例目录',
};

function lineHits(line) {
  const hits = [];
  for (const m of line.matchAll(USER_HOME_RE)) {
    if (!ALLOWED_USER_NAMES.has(m[1].toLowerCase())) { hits.push(RULES.userHome); break; }
  }
  for (const m of line.matchAll(EMAIL_RE)) {
    // git@github.com:owner/repo 是 SSH 地址，不是邮箱；noreply@ 是不收信的机器地址（如提交署名的 Co-Authored-By），不是个人邮箱
    if (m[1] === 'git' || /^no-?reply$/i.test(m[1])) continue;
    if (!ALLOWED_EMAIL_DOMAIN_RE.test(m[2])) { hits.push(RULES.email); break; }
  }
  if (OWNER_QUOTE_RE.test(line)) hits.push(RULES.ownerQuote);
  if (ALIGNMENT_FILE_RE.test(line)) hits.push(RULES.alignmentFile);
  if (INSTANCE_DIR_RE.test(line)) hits.push(RULES.instanceDir);
  return hits;
}

/** 读本机名单：每行一个，去掉首尾空白，空行跳过；文件不存在返回空表。条目保留原行号。 */
export function readDenylist(file = DEFAULT_DENYLIST) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/)
    .map((text, index) => ({ line: index + 1, needle: text.trim().toLowerCase() }))
    .filter(entry => entry.needle);
}

/** 扫一段文字，返回 { where, line, rule }；where 是文件名、提交或「文件名」这类位置说明。 */
export function scanText(where, text, denylist = []) {
  const hits = [];
  const generic = !THIRD_PARTY_FILES.has(where.split('/').pop());
  text.split(/\r?\n/).forEach((line, index) => {
    if (generic) for (const rule of lineHits(line)) hits.push({ where, line: index + 1, rule });
    const lower = line.toLowerCase();
    for (const entry of denylist) {
      if (lower.includes(entry.needle)) hits.push({ where, line: index + 1, rule: `命中本机名单第 ${entry.line} 行` });
    }
  });
  return hits;
}

export function formatHit(hit) {
  return `${hit.where}:${hit.line} · ${hit.rule}`;
}

function git(root, args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
}

const list = output => output.split('\0').filter(Boolean);

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

/**
 * 收集要扫的东西：
 * - message：一个提交说明文件（commit-msg 钩子）。
 * - staged：暂存区里要提交的文件内容和新增文件名（pre-commit 钩子）。
 * - all：所有受管文件的内容和文件名。
 * - 否则：相对 base 与 head 分叉点的改动文件内容、新增文件名、这段提交的提交说明和署名。
 *   不给 head 时读工作树（含未跟踪文件）；给 head 时读那个提交（推送前钩子用）。
 */
export function collectTargets({ root = repoRoot, base = 'origin/main', head, all = false, staged = false, message } = {}) {
  const targets = [];
  if (message !== undefined) {
    // 提交说明钩子：# 开头的是 Git 的提示行，不进提交，不扫
    const text = readFileSync(message, 'utf8').split(/\r?\n/).filter(line => !line.startsWith('#')).join('\n');
    return [{ where: '提交说明', text }];
  }
  if (staged) {
    // 提交前钩子：扫暂存区里要进这次提交的内容和新增文件名
    for (const path of list(git(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=AR']))) targets.push({ where: `文件名 ${path}`, text: path });
    for (const path of list(git(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=d']))) {
      const buffer = execFileSync('git', ['cat-file', 'blob', `:${path}`], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
      if (!isBinary(buffer)) targets.push({ where: path, text: buffer.toString('utf8') });
    }
    return targets;
  }
  const read = head
    ? path => execFileSync('git', ['cat-file', 'blob', `${head}:${path}`], { cwd: root, maxBuffer: 256 * 1024 * 1024 })
    : path => readFileSync(join(root, path));
  const addFile = path => {
    if (!head && !statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) return;
    const buffer = read(path);
    if (!isBinary(buffer)) targets.push({ where: path, text: buffer.toString('utf8') });
  };

  if (all) {
    for (const path of list(git(root, ['ls-files', '-z']))) {
      targets.push({ where: `文件名 ${path}`, text: path });
      addFile(path);
    }
    return targets;
  }

  const tip = head ?? 'HEAD';
  const forkPoint = git(root, ['merge-base', base, tip]).trim();
  const range = head ? [forkPoint, head] : [forkPoint];
  const changed = list(git(root, ['diff', '--name-only', '-z', '--diff-filter=d', ...range, '--']));
  const added = list(git(root, ['diff', '--name-only', '-z', '--diff-filter=AR', ...range, '--']));
  if (!head) {
    const untracked = list(git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
    changed.push(...untracked);
    added.push(...untracked);
  }
  for (const path of new Set(added)) targets.push({ where: `文件名 ${path}`, text: path });
  for (const path of new Set(changed)) addFile(path);
  const log = git(root, ['log', '-z', '--format=%h%n%B', `${forkPoint}..${tip}`]);
  for (const entry of list(log)) {
    const newline = entry.indexOf('\n');
    targets.push({ where: `提交说明 ${entry.slice(0, newline)}`, text: entry.slice(newline + 1) });
  }
  // 提交署名（作者、提交人的名字和邮箱）随提交一起公开，和提交说明一样要扫
  const idents = git(root, ['log', '-z', '--format=%h%n%an <%ae>%n%cn <%ce>', `${forkPoint}..${tip}`]);
  for (const entry of list(idents)) {
    const newline = entry.indexOf('\n');
    targets.push({ where: `提交署名 ${entry.slice(0, newline)}`, text: entry.slice(newline + 1) });
  }
  return targets;
}

/** 扫一次，打印命中，返回退出码。 */
export function checkPrivate({ root = repoRoot, base, head, all, staged, message, denylistFile = DEFAULT_DENYLIST, log = console.log } = {}) {
  const denylist = readDenylist(denylistFile);
  const targets = collectTargets({ root, base, head, all, staged, message });
  const hits = targets.flatMap(target => scanText(target.where, target.text, denylist));
  for (const hit of hits) log(formatHit(hit));
  const layers = denylist.length ? '通用规则 + 本机名单' : '通用规则（没有本机名单）';
  log(`check-private: ${hits.length} 处命中（${layers}，扫了 ${targets.length} 项）`);
  return hits.length ? 1 : 0;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' }, head: { type: 'string' }, all: { type: 'boolean' },
      staged: { type: 'boolean' }, message: { type: 'string' },
    },
    strict: true,
  });
  process.exitCode = checkPrivate(values);
}
