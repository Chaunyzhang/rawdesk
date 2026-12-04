import { execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  buildTypeScript(activeProjects());
  cargo('build');
  if (existsSync(join(root, 'apps/desktop/src/main.ts'))) await packageDesktop();
}
