import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openRoundDigest, type RegisteredAccount } from '@rawdesk/contracts/harness';
import type { RemoteOpenRound, AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import type { PeerOpenContext } from '../../../src/peer-executor.js';

export function originalRound() {
  const frame: RemoteOpenRound = JSON.parse(readFileSync(new URL('../../../../../packages/contracts/test/stage-3/task-1b/wire.json', import.meta.url), 'utf8')).remoteOpen;
  const { header, permit, tree } = frame.launch;
  tree.launchId = randomUUID();
  const { binding } = permit;
  const company = { ...header.sender, companyId: binding.round.role.companyId };
  const link: AuthenticatedExecutionLink = { company, execution: header.receiver, engineLaunchId: header.engineLaunchId,
    connectionGeneration: header.connectionGeneration, commandVersions: { 'execution.openRound': 1 } };
  const account: RegisteredAccount = { accountRef: binding.accountRef, version: 1,
    registration: { execution: binding.execution, configRef: 'official', driverId: 'codex', authMode: 'apiKey' } };
  binding.accountConfigVersion = String(account.version);
  frame.launch.parameterDigest = openRoundDigest({ ...frame.launch, inputs: frame.inputs });
  const context: PeerOpenContext = { account, systemPrompt: 'Fixture system prompt', settingsVersion: binding.settingsVersion,
    challenge: { kind: 'tree.challenge', header, tree, challenge: randomUUID() }, credentialNames: {} };
  return { frame, link, context };
}
