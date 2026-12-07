import { sign, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest } from '../../../../packages/command-runtime/src/owner-authorize.js';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';
import * as platform from '../../src/host-platform.js';
import { installPreviousHost } from './previous-host.js';

// Only the fixture's selected installation and temporary owner key are supplied
// here. All RPCs, challenge signatures, app-server traffic and writes are real.
const selected = vi.hoisted(() => ({ directory: '', owner: undefined as KeyObject | undefined }));
vi.mock('node:crypto', async load => {
  const actual = await load<typeof import('node:crypto')>();
  return { ...actual, generateKeyPairSync(...args: Parameters<typeof actual.generateKeyPairSync>) {
    const keys = actual.generateKeyPairSync(...args);
    selected.owner = keys.privateKey as KeyObject;
    return keys;
  } };
});
vi.mock('../../src/host-dispatch.js', async load => {
  const actual = await load<typeof import('../../src/host-dispatch.js')>();
  return { ...actual, hostDispatch(...args: Parameters<typeof actual.hostDispatch>) {
    const serve = actual.hostDispatch(...args);
    return Object.assign((...params: Parameters<typeof serve>) => serve(params[0], selected.directory || params[1], params[2]), serve);
  } };
});

export async function mailboxChain(builds: number[], previousHost: boolean, changeReviewer = false) {
  selected.directory = '';
  const program = fileURLToPath(new URL('../stage-2/task-wire/vendor.cjs', import.meta.url));
  await runMailbox('versions', { driver: 'codex', program, async run({ client, world, role, root, db, scope, workspace }) {
    const directory = (n: number) => join(root, 'versions', 'v' + n + '-' + String(n).repeat(64));
    if (previousHost) installPreviousHost(directory(1));
    for (const n of [1, 2]) {
      const vendor = join(directory(n), 'bin/vendor');
      let source = readFileSync(vendor, 'utf8');
      // Native Codex needs a persisted rollout. The original admitted turn writes
      // vendor-inputs, so a different or never-used thread cannot be resumed.
      const restore = "if (method === 'thread/resume') thread = params.threadId;";
      expect(source).toContain(restore);
      source = source.replace(restore, `if (method === 'thread/resume') {
        const history = join(process.cwd(), 'vendor-inputs');
        if (!existsSync(history) || !readFileSync(history, 'utf8').trim().split('\\n').some(s => JSON.parse(s).thread === params.threadId))
          return send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } });
        thread = params.threadId;
      }`);
      if (changeReviewer) {
        const fields = 'model: params.model, cwd: params.cwd';
        expect(source).toContain(fields);
        source = source.replace(fields, fields + ', approvalsReviewer: ' + JSON.stringify(n === 1 ? 'user' : 'guardian'));
      } else if (!previousHost && n === 2) {
        // Encode the same launch configuration in lexical JSON member order on v2's IPC link.
        const fork = platform.forkDriverHost;
        const codec = vi.spyOn(platform, 'forkDriverHost').mockImplementation((...args) => {
          const child = fork(...args);
          if (args[0] === join(directory(n), 'bin/driver-host.js')) {
            const send = child.send;
            vi.spyOn(child, 'send').mockImplementation((message, ...rest) => {
              const envelope = message as { message?: { config?: Record<string, unknown> } };
              const config = envelope.message?.config;
              if (config) message = { ...envelope, message: { ...envelope.message,
                config: Object.fromEntries(Object.keys(config).sort().map(key => [key, config[key]])) } };
              return Reflect.apply(send, child, [message, ...rest]);
            });
          }
          return child;
        });
        onTestFinished(() => codec.mockRestore());
      }
      writeFileSync(vendor, source);
    }
    function select(n: number) {
      selected.directory = directory(n);
      symlinkSync(join(selected.directory, 'bin/vendor'), join(root, 'bin/next'));
      renameSync(join(root, 'bin/next'), join(root, 'bin/vendor'));
    }
    const rows = (domain: string) => db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain)
      .map(row => JSON.parse(String(row.value_json)));
    async function command(method: string, target: object, params: object, expectedVersion?: number) {
      const receipt: any = await client.command({ protocolMajor: 1, method, target, params, commandId: randomUUID(), expectedVersion } as any);
      expect(receipt.error, method).toBeUndefined();
      return receipt.result;
    }
    async function signed(method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number) {
      const cmd = { protocolMajor: 1, commandId: randomUUID(), method, target: world, params, expectedVersion };
      const challenge = await command('owner.challenge', world, challengeRequest(cmd, targetId));
      const signature = sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), selected.owner!).toString('base64');
      expect(await client.command({ ...cmd, params: { ...params, proof: { challenge, signature } } } as any)).toMatchObject({ status: 'applied' });
    }
    const mail = (id: string, body: string) => command('conversation.send', world, { ...scope, workspace, recipients: [role], mentions: [role],
      conversationId: 'resume', messageId: id, body });
    const loop = (active: boolean) => command('wakeups.setLoop', role, { scope, loopId: 'resume-chain', prompt: 'one loop', active });
    const event = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 9000, interval: 25 });
    const journal = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
    select(builds[0]!);
    writeFileSync(join(root, 'account/version-test'), '');
    writeFileSync(join(root, 'account/meter-recycle'), '');
    await signed('approvals.setRules', 'approvals.rules:' + world.worldId,
      { rules: [{ ruleId: 'publish', operation: 'item/commandExecution/requestApproval', parameters: { command: 'publish' } }] }, 0);
    await mail('first', 'same-binding');
    const action = await event(() => {
      const action = rows('approvals.action')[0]; expect(action).toBeDefined(); return action;
    });
    const approvalId = 'approval/' + action.binding.actionId;
    select(builds[1]!);
    await loop(true);
    await event(async () => {
      const status: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.status', target: role, params: {} } as any);
      expect(status.handoff?.state).toBe('blocked');
    });
    await mail('second', 'new build');
    const card: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target: world, params: { approvalId } } as any);
    await signed('approvals.reject', approvalId, { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest, reason: 'hold' }, card.version);
    const opened = () => rows('execution.report').map(r => r.fact).filter(r => r.kind === 'driver.roundOpenedV2');
    async function serving(n: number, generation: number) {
      return event(() => {
        const report = opened().find(r => r.runtime.actualHostBuild === 'v' + n && r.target.vendorConnectionGeneration === generation);
        expect(report).toBeDefined();
        expect(!!report.resumeEvidence).toBe(!previousHost || n !== 1);
        return report;
      });
    }
    const original = await serving(builds[0]!, 1);
    const second = await serving(changeReviewer ? builds[0]! : builds[1]!, 2);
    await event(() => expect(journal('vendor-inputs').filter(i => i.body.inputs.some((p: any) => p.messageId === 'second'))).toHaveLength(1));
    const reports = [original, second];
    if (!previousHost && !changeReviewer) expect(second.runtime.configurationDigest).not.toBe(original.runtime.configurationDigest);
    if (!previousHost) {
      expect(second.resumeEvidence.executionDigest).toBe(original.resumeEvidence.executionDigest);
      expect(second.resumeEvidence.authorizationDigest).toBe(original.resumeEvidence.authorizationDigest);
    }
    if (builds.length > 2) {
      select(builds[2]!);
      await mail('third', 'retained build');
      writeFileSync(join(root, 'finish-loop'), '');
      reports.push(await serving(builds[2]!, 3));
    }
    await loop(false);
    writeFileSync(join(root, 'finish-loop'), '');
    const ids = builds.length > 2 ? ['first', 'second', 'third'] : ['first', 'second'];
    const inputs = await event(() => {
      const entries = journal('vendor-inputs');
      for (const id of ids) expect(entries.filter(i => i.body.inputs.some((p: any) => p.messageId === id))).toHaveLength(1);
      return entries;
    });
    expect(new Set(reports.map(r => r.target.vendorSessionId))).toEqual(new Set([inputs[0].thread]));
    const resumes = journal('resume-ownership');
    expect(resumes.map(r => [r.thread, r.oldAlive])).toEqual(Array(changeReviewer ? 2 : builds.length - 1).fill([inputs[0].thread, false]));
    if (changeReviewer) {
      expect(inputs.some(i => i.pid === resumes[0].current)).toBe(false);
      expect(second.runtime.actualHostBuild).toBe('v1');
    }
    expect(journal('old-effect')).toEqual([{ pid: inputs[0].pid, decision: 'decline' }]);
    const receipts = await event(() => {
      const receipts = rows('budget.permitUse');
      for (const report of reports) expect(receipts.some(r => r.attemptId === report.target.round.attemptId)).toBe(true);
      return reports.map(report => receipts.find(r => r.attemptId === report.target.round.attemptId).consumptionId);
    });
    expect(new Set(receipts).size).toBe(reports.length);
    await event(() => {
      expect(rows('occupancy.attempt').filter(row => !row.terminalSourceId)).toHaveLength(0);
    });
    const handoffs = rows('occupancy.sessionHandoff').filter(h => h.phase === 'committed');
    for (let i = 1; i < reports.length; i++) {
      const report = reports[i];
      const restored = handoffs.find(h => h.restored?.generation === report.target.vendorConnectionGeneration)?.restored;
      expect(restored).toMatchObject({ session: report.session, vendorSessionId: report.target.vendorSessionId });
      expect(restored.resumeEvidence).toEqual(report.resumeEvidence);
    }
    console.info('F06', JSON.stringify({ builds, originalTree: original.session.tree.launchId, native: inputs[0].thread,
      approval: [approvalId, action.binding.request.vendorRequestId, journal('old-effect')[0]], receipts,
      digests: reports.map(r => [r.runtime.configurationDigest, r.resumeEvidence?.executionDigest, r.resumeEvidence?.authorizationDigest]),
      rounds: reports.map(r => [r.openRequestId, r.target.vendorConnectionGeneration, r.runtime.actualHostBuild,
        r.runtime.actualDriverVersion, r.runtime.actualExecutableVersion, !!r.resumeEvidence]) }));
  } });
}
