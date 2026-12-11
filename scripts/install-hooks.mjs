// pnpm install 后由 prepare 调用：装三个 Git 钩子，不让个人信息和密钥进提交、推上去。
// - pre-commit：扫暂存区（scripts/check-private.mjs --staged），再用 gitleaks 扫密钥。
// - commit-msg：扫提交说明。
// - pre-push：扫要推的每个提交范围（内容、新增文件名、提交说明），再用 gitleaks 扫这段历史的密钥。
// 本机没装 gitleaks 时只提醒不拦（GitHub 上的检查还会扫一遍）；个人信息检查只用 Node，一直拦。
// CI 里不装；不在 Git 仓库里（比如解开的源码包）也不装。已有的别人写的同名钩子不覆盖。
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '# rawdesk: check-private';

// 钩子目录由同一仓库的所有工作树共用：还没有这个脚本（或是旧版脚本）的分支照常提交、照常推。
const HEADER = `#!/bin/sh
${MARKER}（scripts/install-hooks.mjs 装的，不要手改）
root=$(git rev-parse --show-toplevel) || exit 1
[ -f "$root/scripts/check-private.mjs" ] || exit 0
grep -q "HOOK_MODES" "$root/scripts/check-private.mjs" || exit 0
`;

const NO_GITLEAKS = 'echo "提醒：本机没装 gitleaks，这次没扫密钥（macOS：brew install gitleaks）" >&2';

export const HOOKS = {
  'pre-commit': `${HEADER}node "$root/scripts/check-private.mjs" --staged || exit 1
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks git --pre-commit --staged --redact --no-banner "$root" || exit 1
else
  ${NO_GITLEAKS}
fi
`,
  'commit-msg': `${HEADER}node "$root/scripts/check-private.mjs" --message "$1"
`,
  // 每个被推的引用各查一次：内容按推送的那个提交读，删除引用不查。
  // 新分支没有远端旧提交，gitleaks 扫「这个提交有、远端任何分支都没有」的那些提交。
  'pre-push': `${HEADER}remote=$1
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  case $local_sha in *[!0]*) ;; *) continue ;; esac
  node "$root/scripts/check-private.mjs" --head "$local_sha" || status=1
  case $remote_sha in *[!0]*) range="$remote_sha..$local_sha" ;; *) range="$local_sha --not --remotes=$remote" ;; esac
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks git --log-opts="$range" --redact --no-banner "$root" || status=1
  else
    ${NO_GITLEAKS}
  fi
done
exit $status
`,
};

/** 装钩子，返回装到的路径列表；整体跳过时返回 undefined 并说明原因。 */
export function installHooks({ root = fileURLToPath(new URL('../', import.meta.url)), env = process.env, log = console.log } = {}) {
  if (env.CI) return void log('install-hooks: CI 环境，跳过');
  let hooksDir;
  try {
    hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return void log('install-hooks: 不在 Git 仓库里，跳过');
  }
  const installed = [];
  for (const [name, body] of Object.entries(HOOKS)) {
    const target = resolve(root, hooksDir, name);
    if (existsSync(target) && !readFileSync(target, 'utf8').includes(MARKER)) {
      log(`install-hooks: ${target} 已有别的钩子，没有覆盖；请手动跑 node scripts/check-private.mjs`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    chmodSync(target, 0o755);
    installed.push(target);
  }
  log(`install-hooks: 已装 ${installed.length} 个钩子（${installed.map(path => path.split(/[/\\]/).pop()).join('、')}）`);
  return installed;
}

if (import.meta.main) installHooks();
