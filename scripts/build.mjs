import { execFileSync } from 'node:child_process';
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
export const updaterTestBundle = join(updaterScratch, 'build/debug/RawDeskUpdaterPackageTests.xctest');

// SwiftPM finds Swift Testing inside Xcode by itself. A Command Line Tools-only
// install keeps it under Library/Developer, where SwiftPM 6.3 adds no framework
// search path or runtime path.
function swiftTestingFlags() {
  const developer = join(execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' }).trim(), 'Library/Developer');
  const frameworks = join(developer, 'Frameworks');
  if (!existsSync(join(frameworks, 'Testing.framework'))) return [];
  return ['-Xswiftc', '-F', '-Xswiftc', frameworks, '-Xlinker', '-rpath', '-Xlinker', frameworks,
    '-Xlinker', '-rpath', '-Xlinker', join(developer, 'usr/lib')];
}

export function updaterSwift(command, ...args) {
  return ['/usr/bin/swift', [command, ...args, '-j', '2', '--disable-sandbox',
    '--package-path', join(root, 'packages/system-integrations/native/macos/updater'),
    '--scratch-path', join(updaterScratch, 'build'), '--cache-path', join(updaterScratch, 'cache'),
    '--config-path', join(updaterScratch, 'config'), '--security-path', join(updaterScratch, 'security'),
    '--manifest-cache', 'local', ...swiftTestingFlags()], {
    cwd: root, env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(updaterScratch, 'modules') },
  }];
}

// Tests build these fixtures before they run. Product builds never need them.
export function buildTestFixtures() {
  // Cargo chooses the test executable's name. Keep a stable path for Vitest
  // so running the proof never invokes the compiler.
  const proxy = 'apps/tree-proxy';
  const target = join(root, proxy, 'target');
  const output = execFileSync('cargo', ['test', '--release', '--no-run', '--lib', '--locked',
    '--manifest-path', join(proxy, 'Cargo.toml'), '--message-format=json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const harness = output.trim().split('\n').map(line => JSON.parse(line))
    .find(message => message.profile?.test && message.target.name === 'rawdesk_tree_proxy')?.executable;
  if (!harness) throw Error('Cargo did not emit the tree-proxy proof executable');
  mkdirSync(target, { recursive: true });
  publishFixtureExecutable(harness, join(target, process.platform === 'win32' ? 'pressure-proof.exe' : 'pressure-proof'));

  if (process.platform !== 'darwin') return;
  const pkg = join(root, 'packages/system-integrations');
  const [swift, updater, updaterOptions] = updaterSwift('build', '--build-tests');
  execFileSync(swift, updater, { ...updaterOptions, stdio: 'inherit' });
  const source = join(pkg, 'native/macos/key-agent');
  const fixture = join(pkg, 'target/test/task-s1owner');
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
  publishFixtureExecutable(join(bin, 'RawDeskKeyAgent'), join(fixture, 'confirmation-proof'));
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
