import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const updaterScratch = join(root, 'apps/supervisor/target/test/stage-3/task-6/updater');
const supervisorFixture = join(root, 'apps/supervisor/target/test/fixtures');
const keyAgentFixture = join(root, 'packages/system-integrations/target/test/task-s1owner');
const wireFixture = join(root, 'packages/contracts/target/test/task-6');
const fixtures = {
  'task6-wire-proof': join(wireFixture, process.platform === 'win32' ? 'task6-wire-proof.exe' : 'task6-wire-proof'),
  'confirmation-proof': join(keyAgentFixture, 'confirmation-proof'),
  'key-agent-build': join(keyAgentFixture, '.build/debug'),
  'updater-build': join(updaterScratch, 'build/debug'),
  'updater-tests': join(updaterScratch, 'build/debug/RawDeskUpdaterPackageTests.xctest'),
  'vendor.exe': join(supervisorFixture, 'vendor.exe'),
  'process-identity': join(supervisorFixture, 'process-identity'),
  'boot-probe.dylib': join(supervisorFixture, 'boot-probe.dylib'),
  'rawdesk-file-publish': join(supervisorFixture, 'rawdesk-file-publish'),
  'rawdesk-launcher': join(supervisorFixture, 'rawdesk-launcher'),
  'rawdesk-launcher-cold-start': join(supervisorFixture, 'rawdesk-launcher-cold-start'),
  'cold-start-probe': join(supervisorFixture, 'cold-start-probe'),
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
export function buildTestFixtures() {
  const wireOutput = execFileSync('cargo', ['build', '--locked', '--manifest-path',
    'packages/contracts/test/task-6/wire-peer/Cargo.toml', '--message-format=json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const wireExe = wireOutput.trim().split('\n').map(line => JSON.parse(line))
    .find(message => message.executable && message.target?.name === 'task6-wire-proof')?.executable;
  if (!wireExe) throw Error('Cargo did not emit the task6-wire-proof executable');
  mkdirSync(wireFixture, { recursive: true });
  publishFixtureExecutable(wireExe, fixtures['task6-wire-proof']);

  if (process.platform === 'win32') {
    buildCachedProgram('vendor.exe', 'apps/supervisor/test/approvals/vendor-launcher.rs',
      `rustc:${process.execPath}`, (source, temp) => {
        execFileSync('rustc', [source, '-o', temp], { env: { ...process.env, RAWDESK_FIXTURE_NODE: process.execPath }, stdio: 'inherit' });
      });
  }

  if (process.platform !== 'darwin') return;
  for (const [name, sourceRel, flags] of [
    ['process-identity', 'packages/process-platform/native/macos/process-identity.c', ['-std=c17', '-O2', '-lproc']],
    ['boot-probe.dylib', 'apps/supervisor/test/hosts/boot-probe.c', ['-dynamiclib']],
    ['rawdesk-file-publish', 'packages/system-integrations/native/macos/files/publish.c', ['-Wall', '-Wextra', '-Werror']],
    ['rawdesk-launcher', 'apps/supervisor/native/launcher.c', ['-std=c17', '-Wall', '-Wextra', '-Werror']],
    ['rawdesk-launcher-cold-start', 'apps/supervisor/native/launcher.c', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-DCOLD_START_OBSERVATION_MS=800']],
    ['cold-start-probe', 'apps/supervisor/test/install/cold-start-probe.c', ['-std=c17', '-Wall', '-Wextra', '-Werror']],
  ]) {
    buildCachedProgram(name, sourceRel, flags.join('\0'), (source, temp) => {
      execFileSync('xcrun', ['clang', source, ...flags, '-o', temp], { stdio: 'inherit' });
    });
  }
  const pkg = join(root, 'packages/system-integrations');
  const [swift, updater, updaterOptions] = updaterSwift('build', '--build-tests');
  execFileSync(swift, updater, { ...updaterOptions, stdio: 'inherit' });
  const source = join(pkg, 'native/macos/key-agent');
  const fixture = keyAgentFixture;
  const entry = 'Sources/RawDeskKeyAgent/main.swift';
  for (const file of ['Package.swift', ...globSync('Sources/**/*.*', { cwd: source })]) {
    const input = file === entry ? join(pkg, 'test/task-s1owner/main.swift') : join(source, file);
    const destination = join(fixture, file);
    if (existsSync(destination) && readFileSync(input).equals(readFileSync(destination))) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(input, destination);
  }
  const args = ['build', '--package-path', fixture, '-j', '2', '--disable-sandbox',
    '--cache-path', join(fixture, 'cache'), '--config-path', join(fixture, 'config'),
    '--security-path', join(fixture, 'security'), '--manifest-cache', 'local',
    '--product', 'RawDeskKeyAgent'];
  const options = { cwd: fixture, env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(fixture, 'modules') } };
  execFileSync('/usr/bin/swift', args, { ...options, stdio: 'inherit' });
  const bin = execFileSync('/usr/bin/swift', [...args, '--show-bin-path'], { ...options, encoding: 'utf8' }).trim();
  publishFixtureExecutable(join(bin, 'RawDeskKeyAgent'), fixtures['confirmation-proof']);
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
