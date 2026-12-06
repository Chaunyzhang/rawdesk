import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { app, nativeImage } from 'electron';
import { agentChannels, type AgentIcons } from '../preload/agents.js';
import type { Shell } from './shell.js';

// Where each agent's icon lives on this Mac. A CLI-only install (claude, codex on PATH) has no icon, so only app
// bundles count; the first place that exists wins. Codex ships its own icon inside the ChatGPT app.
type Source = { app: string } | { file: string };
const roots = ['/Applications', join(homedir(), 'Applications')];
const sources: Record<keyof AgentIcons, Source[]> = {
  claude: roots.map(root => ({ app: join(root, 'Claude.app') })),
  codex: [
    ...roots.map(root => ({ app: join(root, 'Codex.app') })),
    ...roots.map(root => ({ file: join(root, 'ChatGPT.app/Contents/Resources/icon-codex-light.png') })),
  ],
  agy: roots.map(root => ({ app: join(root, 'Antigravity.app') })),
};

const run = promisify(execFile);

// An app's own .icns (CFBundleIconFile), turned into a small PNG with the system's sips. app.getFileIcon is the
// fallback only: for apps whose icon lives in Assets.car (newer macOS icons) it returns a blank tile.
async function bundleIcon(bundle: string, harness: string): Promise<Electron.NativeImage> {
  const plist = join(bundle, 'Contents/Info.plist');
  const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', plist]);
  const name = stdout.trim();
  const icns = join(bundle, 'Contents/Resources', name.endsWith('.icns') ? name : `${name}.icns`);
  if (!name || !existsSync(icns)) return app.getFileIcon(bundle, { size: 'normal' });
  const dir = join(tmpdir(), 'rawdesk-agent-icons');
  mkdirSync(dir, { recursive: true });
  const png = join(dir, `${harness}.png`);
  await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '64', icns, '--out', png]);
  return nativeImage.createFromPath(png);
}

async function iconOf(source: Source, harness: string): Promise<string | undefined> {
  const path = 'app' in source ? source.app : source.file;
  if (!existsSync(path)) return undefined;
  const image = 'app' in source ? await bundleIcon(path, harness) : nativeImage.createFromPath(path).resize({ width: 64 });
  return image.isEmpty() ? undefined : image.toDataURL();
}

export async function agentIcons(): Promise<AgentIcons> {
  const icons: AgentIcons = {};
  for (const [harness, list] of Object.entries(sources) as [keyof AgentIcons, Source[]][]) {
    for (const source of list) {
      const icon = await iconOf(source, harness).catch(() => undefined);
      if (icon) {
        icons[harness] = icon;
        break;
      }
    }
  }
  return icons;
}

export function mountAgents(shell: Pick<Shell, 'handle'>): void {
  shell.handle(agentChannels.icons, () => agentIcons());
}
