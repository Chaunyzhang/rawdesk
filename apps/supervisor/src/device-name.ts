import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DeviceNameStatus } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { publishRecord } from './inventory.js';

const validName = getValidator('#/definitions/DeviceName');
type Saved = Pick<DeviceNameStatus, 'name' | 'version' | 'revisions'>;

// A name is only shown to people. Control and direction characters are dropped so a peer cannot spoof the layout.
export function cleanDeviceName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const fitted = [...name].slice(0, 64).join('').trim();
  return validName(fitted) ? fitted : undefined;
}

// The computer name the owner set in the system (macOS ComputerName), else the host name.
export function systemDeviceName(platform = process.platform, run = execFileSync, host = hostname) {
  if (platform === 'darwin') {
    try {
      const name = cleanDeviceName(run('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
      if (name) return name;
    } catch { /* fall back to the host name */ }
  }
  return cleanDeviceName(host().replace(/\.local$/i, '')) ?? 'RawDesk';
}

// The instance keeps its name in device-name.json next to its other settings. Until the owner renames it,
// the name follows the computer name.
export function deviceNames(instanceRoot: string, options: { system?: () => string; now?: () => number } = {}) {
  const file = join(instanceRoot, 'device-name.json');
  const now = options.now ?? Date.now;
  let system: string | undefined;
  let pending = Promise.resolve<unknown>(undefined);
  function read(): DeviceNameStatus {
    let saved: Saved | undefined;
    try { saved = JSON.parse(readFileSync(file, 'utf8')) as Saved; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (saved) return { name: saved.name, source: 'owner', version: saved.version, revisions: saved.revisions };
    return { name: system ??= (options.system ?? systemDeviceName)(), source: 'system', version: 0, revisions: [] };
  }
  function rename(raw: unknown): Promise<DeviceNameStatus> {
    const run = pending.then(async () => {
      const name = cleanDeviceName(raw);
      if (!name) throw localFailure('INVALID_ARGUMENT');
      const current = read();
      if (current.source === 'owner' && current.name === name) return current;
      const version = current.version + 1;
      const saved: Saved = { name, version, revisions: [...current.revisions, { version, name, renamedAtMs: now() }] };
      await publishRecord(file, saved);
      return { ...saved, source: 'owner' as const };
    });
    pending = run.catch(() => undefined);
    return run;
  }
  return { read, rename };
}
export type DeviceNames = ReturnType<typeof deviceNames>;
