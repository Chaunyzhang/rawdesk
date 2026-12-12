import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AccountRegistration, AgentLoginFlow, LocalAgent } from '@rawdesk/contracts/harness';
import { localFailure } from '@rawdesk/device-transport/local';
import { hostSystemEnvironment } from './host-platform.js';
import { readRecord } from './inventory.js';
import { probeOutput } from './probe-process.js';

type Request = { login: AccountRegistration; flowId?: string; deviceCode?: boolean };
type Profile = { executable: string; configDir: string; driverId: string; authMode?: string };

export function agentLogin(root: string, versionRoot: string, shutdown: AbortSignal, refresh: (configRef: string) => Promise<unknown>) {
  const flows = new Map<string, AgentLoginFlow>();
  return async ({ login, flowId, deviceCode }: Request, agents: LocalAgent[]): Promise<AgentLoginFlow> => {
    const { driverId, configRef, execution } = login;
    const installed = agents.find(agent => agent.registration.driverId === driverId && isDeepStrictEqual(agent.registration.execution, execution));
    if (!installed || login.authMode !== 'subscription' || !['codex', 'claude'].includes(driverId) || deviceCode && driverId !== 'codex')
      throw localFailure('INVALID_ARGUMENT');
    if (flowId !== undefined) {
      const flow = flows.get(configRef);
      if (!flow || flow.flowId !== flowId) throw localFailure('NOT_FOUND');
      return flow;
    }
    const record = await readRecord<{ accounts: Record<string, Profile> }>(join(root, 'execution.json'));
    const profile = record?.accounts && Object.hasOwn(record.accounts, configRef) ? record.accounts[configRef] : undefined;
    if (!profile?.configDir || profile.driverId !== driverId || profile.executable !== installed.executable ||
        profile.authMode && profile.authMode !== login.authMode) throw localFailure('NOT_FOUND');
    if (flows.get(configRef)?.status === 'pending') throw localFailure('EXTERNAL_UNAVAILABLE');
    const flow: AgentLoginFlow = { flowId: randomUUID(), status: 'pending' };
    flows.set(configRef, flow);
    const challenge = Promise.withResolvers<AgentLoginFlow>();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000).unref();
    const config = { driverId, executable: installed.executable, configDir: profile.configDir, deviceCode };
    void probeOutput(process.execPath, [join(versionRoot, 'bin/driver-host.js'), '--agent-login', JSON.stringify(config)], {
      cwd: root, env: { ...hostSystemEnvironment(), PATH: process.env.PATH, HOME: homedir(), USERPROFILE: homedir() },
      signal: AbortSignal.any([controller.signal, shutdown]), timeout: 305000,
      firstLine(line) {
        try {
          const { url, userCode } = JSON.parse(line);
          if (new URL(url).protocol !== 'https:') throw Error();
          clearTimeout(timer);
          challenge.resolve({ ...flow, url, ...(userCode && { userCode }) });
        } catch { controller.abort(); }
      },
    }).then(() => {
      flow.status = 'completed';
      void refresh(configRef).catch(() => {});
    }, () => { flow.status = 'failed'; }).finally(() => {
      clearTimeout(timer);
      challenge.reject(localFailure('EXTERNAL_UNAVAILABLE'));
      setTimeout(() => { if (flows.get(configRef) === flow) flows.delete(configRef); }, 300000).unref();
    });
    return challenge.promise;
  };
}
