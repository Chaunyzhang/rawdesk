import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename as renameFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { DeviceNameStatus } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { syncDirectory } from '@rawdesk/process-platform/files';
import { publishRecord } from './inventory.js';

const validName = getValidator('#/definitions/DeviceName');
const validStatus = getValidator('#/definitions/DeviceNameStatus');
type Saved = Pick<DeviceNameStatus, 'name' | 'version' | 'revisions'>;

// A name is only shown to people. Control and direction characters are dropped so a peer cannot spoof the layout.
export function cleanDeviceName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  const fitted = [...name].slice(0, 64).join('').trim();
  return validName(fitted) ? fitted : undefined;
}

function fallbackDeviceName(host = hostname) {
  return cleanDeviceName(host().replace(/\.local$/i, '')) ?? 'RawDesk';
}

// The computer name the owner set in the system (macOS ComputerName), else the host name.
export async function systemDeviceName(platform = process.platform, run = execFile, host = hostname, signal?: AbortSignal): Promise<string> {
  if (platform === 'darwin') {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        run('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, ...(signal && { signal }) },
          (error, out) => error ? reject(error) : resolve(out));
      });
      const name = cleanDeviceName(stdout);
      if (name) return name;
    } catch { /* fall back to the host name */ }
  }
  return fallbackDeviceName(host);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSavedStatus(value: unknown): value is Saved {
  return isPlainObject(value) && !('source' in value) && validStatus({ ...value, source: 'owner' });
}

// The instance keeps its name in device-name.json next to its other settings. Until the owner renames it,
// the name follows the computer name.
export function deviceNames(
  instanceRoot: string,
  options: { system?: () => string | Promise<string>; now?: () => number; signal?: AbortSignal } = {},
) {
  const file = join(instanceRoot, 'device-name.json');
  const now = options.now ?? Date.now;
  let system: string | undefined;
  let ready = Promise.resolve();
  const initial = options.system ? options.system() : systemDeviceName(process.platform, execFile, hostname, options.signal);
  if (typeof initial === 'string') {
    system = cleanDeviceName(initial) ?? fallbackDeviceName();
  } else {
    ready = initial.then(
      name => { system = cleanDeviceName(name) ?? fallbackDeviceName(); },
      () => { system = fallbackDeviceName(); },
    );
  }
  let pending = Promise.resolve<unknown>(undefined);

  function read(commandId?: string): DeviceNameStatus {
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { name: system ?? fallbackDeviceName(), source: 'system', version: 0, revisions: [] };
      }
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw localFailure('CONFIG_CORRUPT', commandId, 'device-name.json'); }
    if (!isSavedStatus(parsed)) throw localFailure('CONFIG_CORRUPT', commandId, 'device-name.json');
    return { name: parsed.name, source: 'owner', version: parsed.version, revisions: parsed.revisions };
  }

  function rename(raw: unknown, commandId?: string): Promise<DeviceNameStatus> {
    const run = pending.then(async () => {
      const name = cleanDeviceName(raw);
      if (!name) throw localFailure('INVALID_ARGUMENT', commandId);
      let current: DeviceNameStatus;
      let corrupt = false;
      try {
        current = read(commandId);
      } catch (error) {
        if ((error as { error?: { code?: string } })?.error?.code !== 'CONFIG_CORRUPT') throw error;
        corrupt = true;
        current = { name: system ?? fallbackDeviceName(), source: 'system', version: 0, revisions: [] };
      }
      if (!corrupt && current.source === 'owner' && current.name === name) return current;
      if (corrupt) {
        const aside = `${file}.corrupt-${now()}-${randomUUID().slice(0, 8)}`;
        await renameFile(file, aside).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        await syncDirectory(dirname(file));
      }
      const version = current.version + 1;
      const saved: Saved = { name, version, revisions: [...current.revisions, { version, name, renamedAtMs: now() }] };
      await publishRecord(file, saved);
      return { ...saved, source: 'owner' as const };
    });
    pending = run.catch(() => undefined);
    return run;
  }

  return { ready, read, rename };
}
export type DeviceNames = ReturnType<typeof deviceNames>;
