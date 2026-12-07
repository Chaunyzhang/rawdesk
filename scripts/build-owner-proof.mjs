// The development addon uses Node-API v8 only. Electron and Node load the same
// Mach-O for the host architecture. The production package still uses node-gyp.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const native = join(repo, 'packages/system-integrations/native/macos');
const destination = join(repo, 'target/dev-owner-proof');

export function developmentOwnerLayout(output, arch = process.arch) {
  if (arch !== 'arm64' && arch !== 'x64') throw Error('Unsupported development owner module architecture: ' + arch);
  return { binary: join(output, 'owner-proof.node'), machArchitecture: arch === 'arm64' ? 'arm64' : 'x86_64' };
}

export function buildDevOwner(output, { instance, root, cdhash }) {
  if (typeof instance !== 'string' || !/^dev-[A-Za-z0-9_-]+$/.test(instance) ||
      typeof root !== 'string' || !isAbsolute(root) || root.includes('\0') ||
      typeof cdhash !== 'string' || !/^[a-f0-9]{40}$/.test(cdhash))
    throw Error('开发实例的首装签名记录无效。');
  const ipc = join(native, 'key-agent/Sources/KeyAgentIPC');
  const layout = developmentOwnerLayout(output);
  mkdirSync(output, { recursive: true });
  const temp = mkdtempSync(join(output, '.build-'));
  try {
    const binary = join(temp, 'owner-proof.node');
    const compile = args => execFileSync('/usr/bin/xcrun', ['clang', '-arch', layout.machArchitecture, '-O2', '-fblocks',
      '-I', join(ipc, 'include'), ...args], { stdio: 'inherit' });
    const paths = join(temp, 'paths.o');
    compile(['-c', join(ipc, 'paths.c'), '-o', paths]);
    compile(['-std=c++17', '-fobjc-arc', '-DNAPI_VERSION=8', '-DRAWDESK_DEVELOPMENT_OWNER',
      '-DRD_DEV_INSTANCE="' + instance + '"', '-DRD_DEV_CDHASH="' + cdhash + '"',
      '-DRD_DEV_ROOT_B64="' + Buffer.from(root).toString('base64') + '"',
      '-I', resolve(dirname(process.execPath), '../include/node'), '-bundle', '-undefined', 'dynamic_lookup',
      join(native, 'owner/owner-proof.mm'), join(native, 'owner/dev-owner.mm'), paths,
      '-lc++', '-framework', 'Foundation', '-framework', 'Security', '-framework', 'CoreFoundation', '-o', binary]);
    renameSync(binary, layout.binary);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return layout.binary;
}

export function installEnvironment(inherited) {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    if (key.startsWith('RAWDESK_')) delete env[key];
  }
  env.PATH = (env.PATH ?? '').split(delimiter).filter(directory =>
    isAbsolute(directory) && !lstatSync(join(directory, '.rawdesk-wrapper'), { throwIfNoEntry: false })).join(delimiter);
  if (!env.PATH) throw Error('请在 PATH 中提供构建工具的绝对目录。');
  return env;
}

// Match install.sh's three GitHub origin spellings and its normalized owner/repo.
export function installRepository(origin) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+)$/.exec(origin);
  const slug = match?.[1].replace(/\.git$/, '').toLowerCase();
  if (!slug || slug.endsWith('/') || slug.endsWith('/.') || slug.endsWith('/..') || slug.endsWith('.git'))
    throw Error('请使用安装器支持的 GitHub 仓库 origin 地址。');
  return slug;
}

export function installedAgentHash(line, { instance, repository, commit, tree }) {
  const prefix = `Installed ${instance} ${repository} ${commit} tree ${tree} CDHash `;
  if (!line.startsWith(prefix)) return;
  const hash = line.slice(prefix.length);
  if (/^[a-f0-9]{40}$/.test(hash)) return hash;
}

// Record the CDHash verified by the fresh system installer, before the updater
// builds the first version. If that build fails, the normal resume path works.
async function installSystemInstance(instance) {
  const root = realpathSync(join(userInfo().homedir, 'Library/Application Support/RawDesk/instances', instance));
  const pin = join(destination, instance + '.json');
  if (existsSync(pin)) throw Error('这个开发实例已有本人确认登记。');
  const env = installEnvironment(process.env);
  const git = args => execFileSync('/usr/bin/git', args, { cwd: repo, env, encoding: 'utf8' }).replace(/\n+$/, '');
  const repository = installRepository(git(['remote', 'get-url', 'origin']));
  const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  const tree = git(['rev-parse', commit + '^{tree}']);
  mkdirSync(destination, { recursive: true });
  const child = spawn(join(native, 'key-agent/install.sh'), ['first-install', instance, root, repository, commit, 'system', repo],
    { cwd: repo, env, stdio: ['inherit', 'pipe', 'inherit'] });
  const finished = once(child, 'close');
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pinned = false;
  for await (const line of output) {
    console.log(line);
    const cdhash = installedAgentHash(line, { instance, repository, commit, tree });
    if (!pinned && cdhash) {
      writeFileSync(pin, JSON.stringify({ instance, root, cdhash }), { flag: 'wx', mode: 0o600 });
      pinned = true;
    }
  }
  const [code] = await finished;
  if (code !== 0) throw Error('开发实例首装失败，请查看上方安装器输出。');
  if (!pinned) throw Error('安装器没有返回已核验的持钥程序签名。');
}

if (import.meta.main) {
  if (process.platform !== 'darwin' || !process.version.startsWith('v24.'))
    throw Error('开发版 owner-proof 需要 macOS 和 Node 24。');
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  const [mode, instance] = args;
  if (args.length !== 2 || !/^dev-[A-Za-z0-9_-]+$/.test(instance ?? ''))
    throw Error('请使用 --dev <开发实例编号> 构建，或用 --first-install <开发实例编号> 首装。');
  if (mode === '--first-install') await installSystemInstance(instance);
  else if (mode === '--dev') {
    const record = join(destination, instance + '.json');
    if (!existsSync(record)) throw Error('请先为这个开发实例执行 --first-install，登记真人确认服务。');
    const pin = JSON.parse(readFileSync(record, 'utf8'));
    if (pin.instance !== instance) throw Error('开发实例的首装签名记录不匹配。');
    console.log(buildDevOwner(join(destination, instance), pin));
  } else throw Error('请选择 --dev 或 --first-install。');
}
