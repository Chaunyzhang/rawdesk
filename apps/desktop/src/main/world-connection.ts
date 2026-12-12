import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { CommandError } from '@rawdesk/contracts/base';
import { localFailure, socketPath, type LocalEndpoint } from '@rawdesk/device-transport/local';
import type { DeskState, WorldAction, WorldOutcome } from '../preload/mail.js';
import { desktopDiagnostics } from './diagnostics.js';

export const connectionTimeoutMs = 5000;
const execute = promisify(execFile);

function launchAgent({ instanceId, instanceRoot }: LocalEndpoint) {
  if (process.platform !== 'darwin') return;
  const domain = `gui/${process.getuid!()}`;
  const label = `com.rawdesk.supervisor.${instanceId}`;
  const prod = instanceId === 'prod';
  const directory = prod ? join(userInfo().homedir, 'Library/LaunchAgents') : instanceRoot;
  const plist = join(directory, label + '.plist');
  if (!existsSync(plist)) return;
  return async (signal: AbortSignal) => {
    const run = (...args: string[]) => execute('/bin/launchctl', args, { signal });
    const registered = (name: string) => run('print', `${domain}/${name}`).then(() => true, (error: { code?: number }) => {
      if (error.code === 113) return false;
      throw error;
    });
    if (!prod) {
      const key = 'com.rawdesk.keyagent.' + createHash('sha256').update(instanceId).digest('hex');
      const keyPlist = join(directory, key + '.plist');
      if (existsSync(keyPlist) && !await registered(key)) await run('bootstrap', domain, keyPlist);
      if (!await registered(label)) return run('bootstrap', domain, plist);
    }
    return run('kickstart', `${domain}/${label}`);
  };
}

type ReadWorld = (signal: AbortSignal, onEngine: (address: string) => void) => Promise<DeskState>;

export async function loadWorld(instance: LocalEndpoint, action: WorldAction | undefined, read: ReadWorld): Promise<WorldOutcome> {
  const diagnostics = desktopDiagnostics();
  const attemptId = randomUUID();
  const started = performance.now();
  const controller = new AbortController();
  const { signal } = controller;
  const launch = launchAgent(instance);
  let stage = action === 'start' ? 'launch' : 'supervisor';
  let address = 'supervisor';
  const record = (result: string, code?: string) => diagnostics?.note({
    kind: 'op', method: 'desktop.loadWorld', attemptId, segment: stage, at: address.replaceAll('\\', '/'),
    result, code, durationMs: performance.now() - started,
  });
  const attempt = async () => {
    const supervisor = socketPath(instance, 'supervisor');
    address = supervisor;
    record(action ?? 'waiting');
    if (action === 'start') {
      if (!launch) throw localFailure('NOT_FOUND');
      await launch(signal);
    }
    for (;;) {
      signal.throwIfAborted();
      stage = 'supervisor';
      address = supervisor;
      if (action) record('waiting');
      try {
        return await read(signal, engine => {
          signal.throwIfAborted();
          stage = 'engine';
          address = engine;
          record('waiting');
        });
      } catch (reason) {
        const code = (reason as { error?: CommandError })?.error?.code;
        if (signal.aborted || action !== 'start' || code !== 'HOST_OFFLINE') throw reason;
        record('pending', code);
        await delay(250, undefined, { signal });
      }
    }
  };
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(signal.reason); }, connectionTimeoutMs);
  });
  try {
    const value = await Promise.race([attempt(), deadline]);
    record('ready');
    return { ok: true, value };
  } catch (reason) {
    const cause = reason as { error?: CommandError; code?: string | number } | undefined;
    const error = cause?.error ?? localFailure('HOST_OFFLINE', attemptId).error;
    const failure = signal.aborted ? 'timeout' : stage === 'launch' ? 'launch' : undefined;
    record(signal.aborted ? 'timeout' : 'failed', signal.aborted ? 'TIMEOUT' : String(cause?.code ?? error.code));
    return { ok: false, error, ...(failure && { failure }), canStart: !!launch && error.code === 'HOST_OFFLINE' };
  } finally {
    clearTimeout(timer!);
  }
}
