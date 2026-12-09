import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { connectLocal } from '@rawdesk/device-transport/local';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { pair, repo, wire, withInstances, type Guardian, type Site } from '../stage-3/slice-5/instances.js';

const engine = createRequire(join(repo, 'apps/engine/package.json'));
const { issueSessionToken } = engine('@rawdesk/command-runtime/session-caller');
const workspace = (site: Site, relativePath = '.') => ({ ownerDeviceId: site.address.deviceId, rootId: 'docs', relativePath });

// Prepare only role identities. Both live writers create every message, assignment and receipt.
function staff(site: Site, names: string[]) {
  const db = new DatabaseSync(site.database);
  const tokens = new Map<string, { token: string; sessionId: string }>();
  try {
    worldTransactions(db, site.world).commit(wire(site.world, 'fixture.staff', {}, 'staff'),
      { principal: 'owner', subjectId: 'owner', source: site.address, sourceGeneration: 1 }, tx => {
        tx.apply({ rows: [{ ref: { domain: 'organization.world', id: site.id }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace(site), roleIds: names,
            organization: { archived: false, values: { executionScope: { scope: 'world', worldId: site.id }, office: workspace(site), relations: [] } } } } }] });
        for (const roleId of names) {
          const role = { ...site.world, roleId }, sessionId = randomUUID();
          const issued = issueSessionToken({ role, execution: site.address, occupancyGeneration: 1,
            sessionId, scope: 'world', worldId: site.id, tree: { treeId: sessionId, launchId: sessionId, treeGeneration: 1 } });
          tx.apply({ rows: [{ ref: { domain: 'organization.role', id: roleId }, expectedVersion: 0, next: { version: 1,
            value: { address: role, scope: 'world', displayName: roleId,
              organization: { archived: false, values: { displayName: roleId, executionScope: { scope: 'world', worldId: site.id } } } } } }, { ref: { domain: 'occupancy.current', id: roleId },
            expectedVersion: 0, next: { version: 1, value: { occupancyGeneration: 1, sessionId } } }] });
          tx.apply(issued.changes);
          tokens.set(roleId, { token: issued.secret, sessionId });
        }
        return { status: 'applied', commandId: 'staff', commitSequence: tx.commitSequence, result: {} };
      });
  } finally { db.close(); }
  return tokens;
}

it('returns the original worker file and both claims to the owner after the other instance receives the same version', async () => {
  let seats: ReturnType<typeof staff>;
  const pids = new Set<number>(), roots: string[] = [];
  await withInstances('world', async (a, b, resources) => {
    for (const site of [a, b]) {
      roots.push(site.endpoint.instanceRoot);
      pids.add(site.pid);
      pids.add(Number(readFileSync(join(site.endpoint.instanceRoot, 'proof-engine.pid'), 'utf8')));
    }
    await pair(a, b);
    const role = (roleId: string): RoleAddress => ({ ...a.world, roleId });
    const raw = role('ceo'), pm = role('studio-pm'), worker = role('worker');
    const auditor = { ...b.world, roleId: 'archive' };
    const A = await connectLocal(a.endpoint), B = await connectLocal(b.endpoint);
    const loadSDK = createRequire(join(repo, 'packages/driver-claude/package.json'));
    const { query: startVendor } = await import(pathToFileURL(loadSDK.resolve('@anthropic-ai/claude-agent-sdk')).href);
    const program = fileURLToPath(new URL('vendor.cjs', import.meta.url));
    function vendor(sender: RoleAddress) {
      const input = new PassThrough({ objectMode: true });
      const config = join(a.endpoint.instanceRoot, 'fixture-' + sender.roleId);
      mkdirSync(config);
      const { token, sessionId } = seats.get(sender.roleId)!;
      let exited: Promise<void> | undefined;
      const session = startVendor({ prompt: input, options: { sessionId, cwd: a.workspace,
        pathToClaudeCodeExecutable: program, model: 'fixture-model',
        spawnClaudeCodeProcess: (options: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
          const child = spawn(process.execPath, [program, ...options.args], { cwd: options.cwd, env: options.env, signal: options.signal, stdio: 'pipe' });
          if (child.pid) pids.add(child.pid);
          exited = new Promise(resolve => child.once('close', () => resolve()));
          return child;
        },
        tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [], env: { ...a.env, CLAUDE_CONFIG_DIR: config,
          RAWDESK_FIXTURE_CLI: join(repo, 'apps/cli/target/src/main.js'), RAWDESK_ROLE: JSON.stringify(sender),
          RAWDESK_SESSION_TOKEN: token } } });
      const frames = session[Symbol.asyncIterator]();
      resources.defer(async () => { input.end(); session.close(); try { await frames.return?.(); } finally { await exited; } });
      return async (command: object) => {
        const id = randomUUID();
        input.write({ type: 'user', uuid: id, session_id: sessionId, parent_tool_use_id: null,
          message: { role: 'user', content: JSON.stringify(command) } });
        for (;;) {
          const next = await frames.next();
          if (next.done) throw Error(sender.roleId + ' 厂商已退出');
          if (next.value.type !== 'result') continue;
          const reply = JSON.parse(next.value.result);
          if (reply.fixtureError) throw Error(reply.fixtureError);
          return reply;
        }
      };
    }
    const actors = new Map([raw, pm, worker].map(who => [who.roleId, vendor(who)]));
    async function call(sender: RoleAddress, args: string[], params: object, id = randomUUID(), expectedVersion?: number) {
      const target = args[0] === 'conversation' && args[1] === 'send' ? a.world : sender;
      return actors.get(sender.roleId)!({ args: [...args, '--instance', a.id, '--target', JSON.stringify(target),
        '--params', JSON.stringify(params), '--command-id', id, ...(expectedVersion === undefined ? [] : ['--expected-version', String(expectedVersion)])] });
    }
    const query = (client: typeof A, target: RoleAddress | Site['world'], method: string, params = {}) =>
      (client.query as Guardian['call'])(wire(target, method, params));
    const start = '请建工作室，交付一份验收记录。';
    const opening = await query(A, a.world, 'budget.read', { scope: 'world', worldId: a.id });
    expect(await A.command(wire(a.world, 'conversation.send', { conversationId: 'owner/ceo', messageId: 'start',
      body: start, recipients: [raw], workspace: workspace(a) }) as never)).toMatchObject({ status: 'received' });
    const inbox = (who: RoleAddress) => call(who, ['conversation', 'read'], {});
    expect((await inbox(raw)).entries).toContainEqual(expect.objectContaining({
      kind: 'message', value: expect.objectContaining({ body: start }),
    }));
    async function assign(from: RoleAddress, to: RoleAddress, body: string, causeId?: string) {
      const sent = await call(from, ['assignments', 'dispatch'], { offeredTo: to, messageId: randomUUID(), workspace: workspace(a),
        body, ...(causeId && { causeId }) });
      const { assignment, version } = sent.result;
      expect((await inbox(to)).entries).toContainEqual(expect.objectContaining({
        kind: 'message', value: expect.objectContaining({ body, causeId: assignment.assignmentId, mentions: [to] }),
      }));
      const claim = await call(to, ['assignments', 'claim'], { assignmentId: assignment.assignmentId }, randomUUID(), version);
      expect(claim.result).toMatchObject({ assignmentId: assignment.assignmentId, claimant: { role: to }, commandId: claim.commandId });
      return { assignment, claim };
    }
    const parent = await assign(raw, pm, '请 PM 核对需求并安排执行。');
    const child = await assign(pm, worker, '请 Worker 核对样本甲。', parent.assignment.assignmentId);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: a.env, encoding: 'utf8' }).trim();
    git(a.workspace, 'init', '-q');
    git(a.workspace, '-c', 'user.name=Fixture', '-c', 'user.email=local@example.invalid', 'commit', '--allow-empty', '-qm', 'sample');
    const checkout = 'worker-copy';
    const tree = await call(worker, ['workspaces', 'create-worktree'], { assignmentId: child.assignment.assignmentId,
      repository: workspace(a), checkout: workspace(a, checkout), baseRevision: git(a.workspace, 'rev-parse', 'HEAD') });
    const text = '# 样本甲验收记录\n核对通过。\n子单 ' + child.assignment.assignmentId;
    const file = '验收记录.md', cwd = join(a.workspace, checkout);
    const written = await actors.get(worker.roleId)!({ document: text });
    const registered = await call(worker, ['artifacts', 'register'], { assignmentId: child.assignment.assignmentId, worktreeId: tree.result.worktreeId,
      file: workspace(a, checkout + '/' + file), commit: written.commit, tests: [] });
    const ref = registered.result.ref;
    expect(ref.digest).toBe(createHash('sha256').update(readFileSync(join(cwd, file))).digest('hex'));
    expect(ref.digest).toBe(written.digest);
    const asset = { scope: { scope: 'world', worldId: a.id }, version: ref };
    const commandId = randomUUID(), messageId = randomUUID();
    const posted = await call(worker, ['conversation', 'send'], { destination: b.world, message: {
      messageId, conversationId: '验收', body: text, workspace: workspace(a), recipients: [auditor] }, attachments: [asset] }, commandId);
    expect(posted.result).toMatchObject({ source: a.world, target: b.world, commandId });
    await vi.waitFor(async () => {
      const state = await query(A, worker, 'conversation.deliveryStatus', { commandId });
      expect(state.peerDeliveries).toMatchObject([{ mail: { targetCommitSequence: expect.any(Number) }, attachments: [{ state: 'ready' }] }]);
    }, { timeout: 4000 });
    const foreign = await query(B, auditor, 'conversation.read');
    expect(foreign.entries).toContainEqual(expect.objectContaining({
      kind: 'message', value: expect.objectContaining({ body: text, commandId }),
    }));
    const bytes = await query(B, b.world, 'artifacts.read', { asset });
    expect(Buffer.from(bytes.bytesBase64, 'base64').toString('utf8')).toBe(text);
    async function deliver(sender: RoleAddress, original: typeof child, body: string, artifacts: unknown[]) {
      const id = randomUUID(), messageId = randomUUID();
      const params = { assignmentId: original.assignment.assignmentId, claimVersion: original.claim.result.claimVersion, messageId, body, artifacts };
      const first = await call(sender, ['assignments', 'deliver'], params, id);
      expect(await call(sender, ['assignments', 'deliver'], params, id)).toEqual(first);
      const view = await query(A, a.world, 'assignments.read', { assignmentId: params.assignmentId });
      expect(view.claim.commandId).toBe(original.claim.commandId);
      expect(view.deliveries).toMatchObject([{ delivery: { deliveryId: first.result.deliveryId, commandId: id }, message: { messageId, body } }]);
      return first;
    }
    const sub = await deliver(worker, child, '样本甲核对通过。\n' + text, [ref]);
    expect((await inbox(pm)).entries).toContainEqual(expect.objectContaining({
      kind: 'message', value: expect.objectContaining({ causeId: child.assignment.assignmentId, commandId: sub.commandId }),
    }));
    const main = await deliver(pm, parent, 'PM 已验收样本甲。\n' + text + '\n子单回执 ' + sub.commandId, []);
    expect((await inbox(raw)).entries).toContainEqual(expect.objectContaining({
      kind: 'message', value: expect.objectContaining({ causeId: parent.assignment.assignmentId, commandId: main.commandId }),
    }));
    const report = '工作室已交付验收记录。\n' + text + '\n' + [ref.digest, commandId, sub.commandId, main.commandId].join('\n');
    await expect(call(raw, ['conversation', 'send'], { messageId: 'owner-record', body: report, recipients: [] }))
      .rejects.toThrow(/INVALID_ARGUMENT/);
    expect((await query(A, raw, 'conversation.read', { conversationId: 'owner/ceo' })).entries
      .filter((e: { kind: string }) => e.kind === 'message')
      .map((e: { value: { messageId: string } }) => e.value.messageId)).toEqual(['start']);
    const closing = await query(A, a.world, 'budget.read', { scope: 'world', worldId: a.id });
    expect(closing.world).toMatchObject({ used: opening.world.used, reserved: opening.world.reserved });
    if (process.env.RAWDESK_F07_PROOF === '1') {
      const status = await query(A, worker, 'conversation.deliveryStatus', { commandId });
      console.info(JSON.stringify({ source: a.world, receiver: b.world, start,
        pmBody: '请 PM 核对需求并安排执行。', workerBody: '请 Worker 核对样本甲。',
        parentId: parent.assignment.assignmentId, pmClaim: parent.claim.commandId, childId: child.assignment.assignmentId,
        workerClaim: child.claim.commandId, gitCommit: written.commit, asset, fileBody: Buffer.from(bytes.bytesBase64, 'base64').toString('utf8'),
        sourceReceipt: status.peerDeliveries[0].mail, subReceipt: sub.commandId, parentReceipt: main.commandId,
        openingBalance: opening.world, closingBalance: closing.world, ownerMessage: report }));
    }
  }, (a, b) => { seats = staff(a, ['ceo', 'studio-pm', 'worker']); staff(b, ['archive']); });
  for (const root of roots) expect(existsSync(root)).toBe(false);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  if (process.env.RAWDESK_F07_PROOF === '1') console.info(JSON.stringify({ removedRoots: roots, exitedPids: [...pids] }));
}, 29_000);
