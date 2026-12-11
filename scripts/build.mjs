import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, globSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));

export function run(program, args, cwd = root) {
  execFileSync(program, args, { cwd, stdio: 'inherit' });
}

export function activeProjects() {
  const listing = execFileSync('pnpm', ['list', '--recursive', '--depth=-1', '--json'], {
    cwd: root, encoding: 'utf8',
  });
  return JSON.parse(listing).map(project => project.path).filter(dir =>
    existsSync(join(dir, 'tsconfig.json')) &&
    globSync(['src/**/*.{ts,tsx}', 'generated/*/*.ts', 'electron.vite.config.ts'], { cwd: dir }).length > 0);
}

export function buildTypeScript(projects) {
  if (projects.length) run('pnpm', ['exec', 'tsc', '-b', ...projects]);
}

export function cargo(task) {
  for (const manifest of ['packages/contracts/generated/rust/Cargo.toml', 'apps/tree-proxy/Cargo.toml']) {
    if (existsSync(join(root, manifest))) {
      run('cargo', [task, ...(task === 'build' ? ['--release'] : []), '--locked', '--manifest-path', manifest]);
    }
  }
}

export async function cargoAsync(task) {
  const manifests = ['packages/contracts/generated/rust/Cargo.toml', 'apps/tree-proxy/Cargo.toml']
    .filter(manifest => existsSync(join(root, manifest)));
  const results = await Promise.all(manifests.map(manifest => new Promise((done, reject) => {
    const args = [task, ...(task === 'build' ? ['--release'] : []), '--locked', '--manifest-path', manifest];
    const chunks = [];
    const child = spawn('cargo', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => chunks.push([process.stdout, d]));
    child.stderr.on('data', d => chunks.push([process.stderr, d]));
    child.on('error', reject);
    child.on('close', code => {
      for (const [stream, chunk] of chunks) stream.write(chunk);
      if (code === 0) done();
      else reject(Error('cargo ' + args.join(' ') + ' exited ' + code));
    });
  })));
  return results;
}

function publishFixtureExecutable(source, destination) {
  if (existsSync(destination) && readFileSync(source).equals(readFileSync(destination))) return;
  // A replacement Mach-O needs its own inode for the new code signature.
  const temporary = destination + '.tmp.' + process.pid;
  try {
    copyFileSync(source, temporary);
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const updaterScratch = join(root, 'apps/supervisor/target/test/updater');
const supervisorFixture = join(root, 'apps/supervisor/target/test/fixtures');
const keyAgentFixture = join(root, 'packages/system-integrations/target/test/key-agent');
const wireFixture = join(root, 'packages/contracts/target/test/wire-peer');
const ownerSigningFixture = join(root, 'packages/system-integrations/target/test/owner-signing');
const deviceFixture = join(root, 'packages/system-integrations/target/test/devices');
const installFixture = join(root, 'packages/system-integrations/target/test-fixtures/install');
const processIdentityFixture = join(root, 'packages/process-platform/target/test');
const fixtures = {
  'wire-peer-proof': join(wireFixture, process.platform === 'win32' ? 'wire-peer-proof.exe' : 'wire-peer-proof'),
  'confirmation-proof': join(keyAgentFixture, 'confirmation-proof'),
  'key-agent-build': join(keyAgentFixture, '.build/debug'),
  'updater-build': join(updaterScratch, 'build/debug'),
  'updater-tests': join(updaterScratch, 'build/debug/RawDeskUpdaterPackageTests.xctest'),
  'vendor.exe': join(supervisorFixture, 'vendor.exe'),
  'boot-probe.dylib': join(supervisorFixture, 'boot-probe.dylib'),
  'rawdesk-file-publish': join(supervisorFixture, 'rawdesk-file-publish'),
  'rawdesk-launcher': join(supervisorFixture, 'rawdesk-launcher'),
  'rawdesk-launcher-cold-start': join(supervisorFixture, 'rawdesk-launcher-cold-start'),
  'cold-start-probe': join(supervisorFixture, 'cold-start-probe'),
  'dev-owner-proof': join(ownerSigningFixture, 'dev-owner/owner-proof.node'),
  'owner-proof-wire': join(ownerSigningFixture, 'owner-proof-wire'),
  'owner-review-header': join(ownerSigningFixture, 'review-source.h'),
  'owner-test-vault': join(ownerSigningFixture, 'owner-test-vault.node'),
  'owner-reply-addon': join(ownerSigningFixture, 'owner-reply.node'),
  'device-protocol-proof': join(deviceFixture, 'device-protocol-proof'),
  'mac-device-addon': join(deviceFixture, 'rawdesk_owner.node'),
  'open-source-package': join(installFixture, 'open-source-package'),
  'process-identity': join(processIdentityFixture, 'process-identity'),
};

function buildCachedProgram(name, sourceRel, key, compile) {
  const source = join(root, sourceRel);
  const output = fixtures[name];
  const stampFile = output + '.stamp';
  const digest = createHash('sha256').update(readFileSync(source)).update('\0' + key).digest('hex');
  if (existsSync(output) && existsSync(stampFile) && readFileSync(stampFile, 'utf8') === digest) return;
  mkdirSync(supervisorFixture, { recursive: true });
  const temp = output + '.tmp.' + process.pid;
  try {
    compile(source, temp);
    renameSync(temp, output);
    writeFileSync(stampFile, digest);
  } finally {
    rmSync(temp, { force: true });
  }
}

export const fixtureNames = Object.keys(fixtures);

// Tests read fixtures through here so a missing one names the command that builds it.
export function testFixture(name) {
  const path = fixtures[name];
  if (!existsSync(path)) {
    throw Error('缺少测试夹具 ' + name + '：' + path + '。先运行 pnpm build:test-fixtures（pnpm test 会自动构建）。');
  }
  return path;
}

// Swift Testing ships with Xcode in the macOS platform and with Command Line
// Tools under Library/Developer. SwiftPM 6.3 adds no search or runtime path for
// the Command Line Tools copy.
function swiftTesting() {
  const developer = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).trim();
  const tools = join(developer, 'Library/Developer');
  if (existsSync(join(tools, 'Frameworks/Testing.framework'))) {
    const frameworks = join(tools, 'Frameworks'), library = join(tools, 'usr/lib');
    return { frameworks, library, flags: ['-Xswiftc', '-F', '-Xswiftc', frameworks,
      '-Xlinker', '-rpath', '-Xlinker', frameworks, '-Xlinker', '-rpath', '-Xlinker', library] };
  }
  const platform = join(developer, 'Platforms/MacOSX.platform/Developer');
  return { frameworks: join(platform, 'Library/Frameworks'), library: join(platform, 'usr/lib'), flags: [] };
}

// Runs one updater test from the built bundle through the toolchain's Swift Testing
// host, without SwiftPM loading the package again for every test. The host is
// SwiftPM's internal swiftpm-testing-helper, not a public command; only tests use
// it, and a toolchain that moves it fails here instead of skipping the test.
export function updaterTest(name) {
  const bundle = testFixture('updater-tests');
  const swift = execFileSync('/usr/bin/xcrun', ['--find', 'swift'], { encoding: 'utf8' }).trim();
  const host = join(dirname(swift), '../libexec/swift/pm/swiftpm-testing-helper');
  if (!existsSync(host)) throw Error('当前 Swift 工具链没有 Swift Testing 运行程序 ' + host);
  const { frameworks, library } = swiftTesting();
  return [host, ['--test-bundle-path', join(bundle, 'Contents/MacOS/RawDeskUpdaterPackageTests'),
    '--testing-library', 'swift-testing', '--filter', 'RawDeskUpdaterTests.ArtifactDigestTests/' + name + '\\(\\)'],
    { DYLD_FRAMEWORK_PATH: frameworks, DYLD_LIBRARY_PATH: library }];
}

function updaterSwift(command, ...args) {
  return ['/usr/bin/swift', [command, ...args, '-j', '2', '--disable-sandbox',
    '--package-path', join(root, 'packages/system-integrations/native/macos/updater'),
    '--scratch-path', join(updaterScratch, 'build'), '--cache-path', join(updaterScratch, 'cache'),
    '--config-path', join(updaterScratch, 'config'), '--security-path', join(updaterScratch, 'security'),
    '--manifest-cache', 'local', ...swiftTesting().flags], {
    cwd: root, env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(updaterScratch, 'modules') },
  }];
}

// Tests build these fixtures before they run. Product builds never need them.
// only：要准备的夹具名（fixtures 的键）。不传就全部准备（整仓全量）；门槛只传选中测试用到的。
export function buildTestFixtures(only) {
  const want = (...names) => !only || names.some(name => only.has(name));
  if (want('wire-peer-proof')) {
  const wireOutput = execFileSync('cargo', ['build', '--locked', '--manifest-path',
    'packages/contracts/test/wire/wire-peer/Cargo.toml', '--message-format=json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const wireExe = wireOutput.trim().split('\n').map(line => JSON.parse(line))
    .find(message => message.executable && message.target?.name === 'wire-peer-proof')?.executable;
  if (!wireExe) throw Error('Cargo did not emit the wire-peer-proof executable');
  mkdirSync(wireFixture, { recursive: true });
  publishFixtureExecutable(wireExe, fixtures['wire-peer-proof']);
  }

  if (process.platform === 'win32' && want('vendor.exe')) {
    buildCachedProgram('vendor.exe', 'apps/supervisor/test/approvals/vendor-launcher.rs',
      `rustc:${process.execPath}`, (source, temp) => {
        execFileSync('rustc', [source, '-o', temp], { env: { ...process.env, RAWDESK_FIXTURE_NODE: process.execPath }, stdio: 'inherit' });
      });
  }

  if (process.platform !== 'darwin') return;
  for (const [name, sourceRel, flags] of [
    ['boot-probe.dylib', 'apps/supervisor/test/hosts/boot-probe.c', ['-dynamiclib']],
    ['rawdesk-file-publish', 'packages/system-integrations/native/macos/files/publish.c', ['-Wall', '-Wextra', '-Werror']],
    ['rawdesk-launcher', 'apps/supervisor/native/launcher.c', ['-std=c17', '-Wall', '-Wextra', '-Werror']],
    ['rawdesk-launcher-cold-start', 'apps/supervisor/native/launcher.c', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-DCOLD_START_OBSERVATION_MS=800']],
    ['cold-start-probe', 'apps/supervisor/test/install/cold-start-probe.c', ['-std=c17', '-Wall', '-Wextra', '-Werror']],
  ].filter(([name]) => want(name))) {
    buildCachedProgram(name, sourceRel, flags.join('\0'), (source, temp) => {
      execFileSync('xcrun', ['clang', source, ...flags, '-o', temp], { stdio: 'inherit' });
    });
  }
  const pkg = join(root, 'packages/system-integrations');
  if (want('updater-build', 'updater-tests')) {
    const [swift, updater, updaterOptions] = updaterSwift('build', '--build-tests');
    const swiftTmp = join(updaterScratch, 'tmp');
    mkdirSync(swiftTmp, { recursive: true });
    try {
      execFileSync(swift, updater, { ...updaterOptions, env: { ...updaterOptions.env, TMPDIR: swiftTmp }, stdio: 'inherit' });
    } finally {
      rmSync(swiftTmp, { recursive: true, force: true });
    }
  }
  if (want('confirmation-proof', 'key-agent-build', 'device-protocol-proof', 'mac-device-addon')) {
  const source = join(pkg, 'native/macos/key-agent');
  const fixture = keyAgentFixture;
  const entry = 'Sources/RawDeskKeyAgent/main.swift';
  for (const file of ['Package.swift', ...globSync('Sources/**/*.*', { cwd: source })]) {
    const input = file === entry ? join(pkg, 'test/key-agent/confirmation-main.swift') : join(source, file);
    const destination = join(fixture, file);
    if (existsSync(destination) && readFileSync(input).equals(readFileSync(destination))) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(input, destination);
  }
  const args = ['build', '--package-path', fixture, '-j', '2', '--disable-sandbox',
    '--cache-path', join(fixture, 'cache'), '--config-path', join(fixture, 'config'),
    '--security-path', join(fixture, 'security'), '--manifest-cache', 'local',
    '--product', 'RawDeskKeyAgent'];
  const swiftTmp = join(fixture, 'tmp');
  mkdirSync(swiftTmp, { recursive: true });
  const options = { cwd: fixture, env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(fixture, 'modules'), TMPDIR: swiftTmp } };
  try {
    execFileSync('/usr/bin/swift', args, { ...options, stdio: 'inherit' });
    const bin = execFileSync('/usr/bin/swift', [...args, '--show-bin-path'], { ...options, encoding: 'utf8' }).trim();
    publishFixtureExecutable(join(bin, 'RawDeskKeyAgent'), fixtures['confirmation-proof']);
  } finally {
    rmSync(swiftTmp, { recursive: true, force: true });
  }
  }

  const buildIfChanged = (name, outputs, inputs, build, extra = '') => {
    if (!want(name, ...(name === 'owner-test-vault' ? ['owner-review-header'] : []))) return;
    const stamp = join(dirname(outputs[0]), '.' + name + '.stamp');
    const hash = createHash('sha256').update(process.version + '\0' + process.arch + '\0' + extra);
    for (const item of inputs) {
      hash.update('\0' + item);
      if (existsSync(item)) hash.update(readFileSync(item));
    }
    const digest = hash.digest('hex');
    if (outputs.every(existsSync) && existsSync(stamp) && readFileSync(stamp, 'utf8') === digest) return;
    mkdirSync(dirname(outputs[0]), { recursive: true });
    build();
    writeFileSync(stamp, digest);
  };

  if (!want('dev-owner-proof', 'owner-proof-wire', 'owner-test-vault', 'owner-review-header', 'owner-reply-addon',
    'device-protocol-proof', 'mac-device-addon', 'open-source-package', 'process-identity')) return;
  if (['engine', 'supervisor', 'cli', 'driver-host'].some(app => !existsSync(join(root, 'apps', app, 'target/src/main.js'))) ||
      !existsSync(join(pkg, 'target/src/native-owner/review.js'))) {
    buildTypeScript(activeProjects());
  }
  if (!existsSync(join(root, 'apps/tree-proxy/target/release/rawdesk-tree-proxy'))) cargo('build');

  const nodeHeaders = join(dirname(process.execPath), '../include/node');
  const macNative = join(pkg, 'native/macos');
  const ipc = join(macNative, 'key-agent/Sources/KeyAgentIPC');
  const ipcHeaders = globSync('include/*.h', { cwd: ipc }).sort().map(file => join(ipc, file));
  const ownerNative = join(pkg, 'native/owner');

  const devOut = dirname(fixtures['dev-owner-proof']);
  const devRoot = join(devOut, 'dev-fixture root');
  rmSync(join(ownerSigningFixture, 'dev-fixture root'), { recursive: true, force: true });
  mkdirSync(devRoot, { recursive: true });
  const canonicalDevRoot = realpathSync.native(devRoot);
  buildIfChanged('dev-owner-proof', [fixtures['dev-owner-proof']], [
    join(root, 'scripts/build-owner-proof.mjs'), join(ipc, 'paths.c'), ...ipcHeaders,
    join(macNative, 'owner/owner-proof.mm'), join(macNative, 'owner/dev-owner.mm'),
  ], () => execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { buildDevOwner } from './scripts/build-owner-proof.mjs'; buildDevOwner(process.argv[1], { instance: 'dev-fixture', root: process.argv[2], cdhash: '0'.repeat(40) });",
    devOut, canonicalDevRoot], { cwd: root, stdio: 'inherit' }), canonicalDevRoot);

  buildIfChanged('owner-proof-wire', [fixtures['owner-proof-wire']], [
    join(ipc, 'paths.c'), ...ipcHeaders, join(macNative, 'owner/dev-owner.mm'),
    join(macNative, 'owner/dev-owner.h'), join(pkg, 'test/owner-signing/owner-proof-wire.mm'),
  ], () => {
    const pathsObj = join(ownerSigningFixture, 'wire-paths.o');
    const clang = args => execFileSync('/usr/bin/xcrun', ['clang', '-fblocks', '-I', join(ipc, 'include'), ...args], { stdio: 'inherit' });
    try {
      clang(['-c', join(ipc, 'paths.c'), '-o', pathsObj]);
      clang(['-fobjc-arc', '-std=c++17', '-DRD_DEV_INSTANCE="dev-wire"', '-DRD_DEV_ROOT_B64=""',
        '-DRD_DEV_CDHASH="' + '0'.repeat(40) + '"', '-I', join(macNative, 'owner'),
        join(pkg, 'test/owner-signing/owner-proof-wire.mm'), join(macNative, 'owner/dev-owner.mm'), pathsObj,
        '-lc++', '-framework', 'Foundation', '-framework', 'Security', '-framework', 'CoreFoundation',
        '-o', fixtures['owner-proof-wire']]);
    } finally { rmSync(pathsObj, { force: true }); }
  });

  buildIfChanged('owner-test-vault', [fixtures['owner-review-header'], fixtures['owner-test-vault']], [
    join(ownerNative, 'embed-review.cjs'), join(ownerNative, 'binding.cc'), join(ownerNative, 'vault.h'),
    join(pkg, 'target/src/native-owner/review.js'), join(pkg, 'target/src/native-owner/settings-review.js'),
    join(pkg, 'test/owner-signing/test-vault.cc'),
  ], () => {
    execFileSync(process.execPath, [join(ownerNative, 'embed-review.cjs'), fixtures['owner-review-header']], { stdio: 'inherit' });
    execFileSync('/usr/bin/xcrun', ['clang++', '-std=c++20', '-bundle', '-undefined', 'dynamic_lookup',
      '-I' + nodeHeaders, '-I' + ownerNative, '-I' + ownerSigningFixture,
      join(ownerNative, 'binding.cc'), join(pkg, 'test/owner-signing/test-vault.cc'),
      '-o', fixtures['owner-test-vault']], { stdio: 'inherit' });
  });

  buildIfChanged('owner-reply-addon', [fixtures['owner-reply-addon']], [
    ...ipcHeaders, join(macNative, 'owner/owner-proof.mm'), join(pkg, 'test/owner-signing/owner-reply.mm'),
  ], () => execFileSync('/usr/bin/xcrun', ['clang++', '-std=c++17', '-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc',
    '-I' + nodeHeaders, '-I' + join(ipc, 'include'), join(macNative, 'owner/owner-proof.mm'),
    join(pkg, 'test/owner-signing/owner-reply.mm'), '-framework', 'Foundation',
    '-o', fixtures['owner-reply-addon']], { stdio: 'inherit' }));

  const builtAgent = fixtures['key-agent-build'];
  const objects = dir => globSync('*.o', { cwd: join(builtAgent, dir) }).sort().map(name => join(builtAgent, dir, name));
  const supportObjs = objects('KeyAgentSupport.build');
  const ipcObjs = objects('KeyAgentIPC.build');
  buildIfChanged('device-protocol-proof', [fixtures['device-protocol-proof']], [
    join(pkg, 'test/devices/device-proof.swift'), ...supportObjs, ...ipcObjs,
    join(builtAgent, 'Modules/KeyAgentSupport.swiftmodule'),
  ], () => execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-package-name', 'key_agent',
    '-module-cache-path', join(builtAgent, 'ModuleCache'), '-I', join(builtAgent, 'Modules'),
    '-I', join(builtAgent, 'KeyAgentIPC.build'), join(pkg, 'test/devices/device-proof.swift'),
    ...supportObjs, ...ipcObjs, '-framework', 'Security', '-o', fixtures['device-protocol-proof']], { stdio: 'inherit' }));

  buildIfChanged('mac-device-addon', [fixtures['mac-device-addon']], [
    join(root, 'scripts/package-macos.mjs'), join(macNative, 'device/identity.mm'),
    join(ipc, 'paths.c'), join(ipc, 'client.c'), ...ipcHeaders,
  ], () => execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { buildMacDeviceAddon } from './scripts/package-macos.mjs'; buildMacDeviceAddon(process.argv[1]);",
    fixtures['mac-device-addon']], { cwd: root, stdio: 'inherit' }));

  const openSourcePkg = fixtures['open-source-package'];
  const openSourceRoot = join(installFixture, 'open-source-root');
  mkdirSync(openSourceRoot, { recursive: true });
  const canonicalInstallRoot = realpathSync.native(openSourceRoot);
  const pkgInputs = !want('open-source-package') ? [] : [
    'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml',
    'scripts/package-macos.mjs', 'scripts/build.mjs',
    'apps/tree-proxy/target/release/rawdesk-tree-proxy',
    'apps/supervisor/native/launcher.c',
    'apps/supervisor/resources/macos/LaunchAgent.plist',
    'apps/supervisor/config/agent-profiles.json',
    'packages/process-platform/native/macos/process-identity.c',
    ...globSync(['apps/*/target/src/**/*.js', 'packages/*/target/src/**/*.js', 'packages/domains/*/target/src/**/*.js', 'plugins/*/target/src/**/*.js'], { cwd: root }).sort(),
    ...globSync(['apps/*/package.json', 'packages/*/package.json', 'packages/domains/*/package.json', 'plugins/*/package.json'], { cwd: root }).sort(),
    // Sources only: SwiftPM's .build and node-gyp's owner/build (made when packaging the desktop) are outputs.
    ...globSync('packages/system-integrations/native/macos/**/*.*', { cwd: root, exclude: p => p.includes('/.build/') || p.includes('/owner/build/') || p.endsWith('/owner/build') }).sort(),
    ...globSync('plugins/*/plugin.json', { cwd: root }).sort(),
    ...globSync('skills/**/*.*', { cwd: root }).sort(),
  ].map(rel => join(root, rel));
  const pkgCheckFile = join(openSourcePkg, 'runtime/compatibility.json');
  buildIfChanged('open-source-package', [openSourcePkg, pkgCheckFile], pkgInputs, () => {
    rmSync(openSourcePkg, { recursive: true, force: true });
    const home = process.env.HOME ?? homedir();
    const storeDir = process.env.PNPM_CONFIG_STORE_DIR || execFileSync('pnpm', ['store', 'path'], { cwd: root, encoding: 'utf8' }).trim();
    const cacheDir = process.env.PNPM_CONFIG_CACHE_DIR || (process.env.XDG_CACHE_HOME
      ? join(process.env.XDG_CACHE_HOME, 'pnpm') : join(home, 'Library/Caches/pnpm'));
    const corepackHome = process.env.COREPACK_HOME || join(home, '.cache/node/corepack');
    const pkgTmp = join(installFixture, 'tmp');
    mkdirSync(pkgTmp, { recursive: true });
    const env = {
      ...process.env,
      TMPDIR: pkgTmp,
      CLANG_MODULE_CACHE_PATH: join(installFixture, 'modules'),
      PNPM_CONFIG_OFFLINE: 'true',
      PNPM_CONFIG_STORE_DIR: storeDir,
      PNPM_CONFIG_CACHE_DIR: cacheDir,
      COREPACK_ENABLE_NETWORK: '0',
      ...(existsSync(corepackHome) && { COREPACK_HOME: corepackHome }),
    };
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e',
        // The install tests check the engine-only package (no RawDesk.app) since the desktop joined the checkout.
        "import { packageMac } from './scripts/package-macos.mjs'; " +
        "const [id, instanceRoot, output] = process.argv.slice(1); await packageMac(id, instanceRoot, output, undefined, { withDesktop: false });",
        'dev-f09', canonicalInstallRoot, openSourcePkg], { cwd: root, env, stdio: 'inherit' });
    } finally {
      rmSync(pkgTmp, { recursive: true, force: true });
    }
  });
  const identitySource = join(root, 'packages/process-platform/native/macos/process-identity.c');
  const identityFlags = ['-std=c17', '-O2', '-lproc'];
  const identityStamp = join(processIdentityFixture, 'process-identity.sha256');
  const identityHash = createHash('sha256').update(JSON.stringify(identityFlags)).update(readFileSync(identitySource)).digest('hex');
  if (want('process-identity') && (!existsSync(fixtures['process-identity']) || !existsSync(identityStamp) || readFileSync(identityStamp, 'utf8') !== identityHash)) {
    mkdirSync(processIdentityFixture, { recursive: true });
    const tmp = fixtures['process-identity'] + '.build.' + process.pid;
    try {
      execFileSync('/usr/bin/xcrun', ['clang', identitySource, ...identityFlags, '-o', tmp], { cwd: root, stdio: 'inherit' });
      publishFixtureExecutable(tmp, fixtures['process-identity']);
      writeFileSync(identityStamp, identityHash);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

async function packageDesktop() {
  const dir = join(root, 'apps/desktop');
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const app = join(dir, 'target/desktop');
  run('pnpm', ['exec', 'electron-vite', 'build'], dir);
  writeFileSync(join(app, 'package.json'), JSON.stringify({
    name: 'rawdesk-desktop', version: manifest.version, main: 'main/main.cjs',
  }));

  const { packager } = await import('@electron/packager');
  const { macOSLayout, macOSProgramIds } = await import('@rawdesk/contracts/base');
  const [packaged] = await packager({
    dir: app, name: 'RawDesk', appBundleId: macOSProgramIds.desktop,
    platform: 'darwin', arch: process.arch, electronVersion: manifest.devDependencies.electron,
    out: join(root, 'target/packager'), overwrite: true, prune: false, asar: true,
  });
  // Task-28 adds the native programs and runtime to these version contents before signing.
  const version = join(root, 'target/version');
  mkdirSync(version, { recursive: true });
  const destination = join(version, macOSLayout.versionFiles.desktop);
  rmSync(destination, { recursive: true, force: true });
  renameSync(join(packaged, macOSLayout.versionFiles.desktop), destination);
}

if (import.meta.main) {
  if (process.argv[2] === '--test-fixtures') buildTestFixtures();
  else {
    buildTypeScript(activeProjects());
    cargo('build');
    if (existsSync(join(root, 'apps/desktop/src/main.ts'))) await packageDesktop();
  }
}
