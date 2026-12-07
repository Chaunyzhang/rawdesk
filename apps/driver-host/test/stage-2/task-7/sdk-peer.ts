import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ActionBinding, VendorInvocation } from '@rawdesk/contracts/approval';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import type { ExecutionFrame, LiveExecution } from '@rawdesk/contracts/harness';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { CheckpointFile } from '../../../src/checkpoint.js';
import type { EngineConnection } from '../../../src/engine-link.js';
import { openAttachedPipe } from '../../../src/reattach.js';
import { HostedSession } from '../../../src/session.js';
import { HostedSessions, claudeProtocol, type SessionEndpoint } from '../../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

export interface Request { id: string; method: string; name: string; generation: number; command?: ExecutionFrame }
export interface Reply { id: string; result?: unknown; error?: string }

// The old host really exits. The successor loads the same checkpoint and uses a
// new SDK object on the test tree owner's still-open stdin/stdout descriptors.
if (import.meta.main) {
  const [root, launch] = process.argv.slice(2) as [string, string];
  const pool = new HostedSessions('driver', claudeDriverVersion, launch);
  const contexts = new Map<string, { endpoint: SessionEndpoint; store: CheckpointFile; link?: EngineConnection;
    hold: () => Promise<void>; resume: () => void; logs: string[]; decision: { rejected: boolean; request: PromiseWithResolvers<VendorInvocation> }; allowed: Map<string, LiveExecution> }>();

  async function run({ method, name, generation, command }: Request) {
    const dir = join(root, name);
    const { seat, tree, permit, open, workspace } = setup(name, claudeDriverVersion);
    if (method === 'bind') {
      const store = await CheckpointFile.load(join(dir, 'state'), tree, 1);
      const pipe = await openAttachedPipe(dir, tree, id => header(id, generation));
      const logs: string[] = [];
      const decision = { rejected: false, request: Promise.withResolvers<VendorInvocation>() };
      const allowed = new Map<string, LiveExecution>();
      const cwd = await stat(dir, { bigint: true });
      const config = { executable: process.execPath, cwd: dir, configDir: dir,
        environment: {}, model: 'model', systemPrompt: 'Fixture', tree, grantVersion: 1,
        driverVersion: claudeDriverVersion, accountRef: permit.binding.accountRef,
        accountConfigVersion: '1', settingsVersion: 'config', workspaceIdentity: { workspace, volumeId: String(cwd.dev), fileId: String(cwd.ino) },
        ...(name === 'A' && { apiBudget: { remainingUsd: 0.1, scope: 'query' as const } }) };
      async function consume() {
        await appendFile(join(dir, 'consumed'), permit.permitId + '\n');
        return 'consumed' as const;
      }
      const hosted = new HostedSession(store, {
        proxy: { ...pipe, launch: options => {
          if (options.args.some(arg => arg.startsWith('--max-budget-usd'))) throw new Error('Per-open limit was applied to a shared query');
          return { events: new EventEmitter(), output: pipe.output, killed: false, exitCode: null, kill: () => false, endInput: () => pipe.detach() };
        } }, pipe,
        registration: async () => ({ ...device, engineLaunchId: 'engine' }), resolve: async () => config,
        opening: launchEvidence => ({ session: { tree, driverLaunchId: launch, vendorInstanceId: seat.vendorInstanceId }, launch: launchEvidence,
          runtime: { execution: device, driverId: 'claude', platform: process.platform + '-' + process.arch, authMode: 'subscription', configurationDigest: 'cfg' } }),
        rawdeskMcpUrl: async () => 'http://127.0.0.1/' + (await readFile(join(dir, 'token'), 'utf8')),
        consumePermit: consume, modelUsageDifferences, bindWrapperDispatch: undefined,
        async decide(_target, call) {
          logs.push('deciding ' + call.requestId);
          if (name === 'C' && (launch === 'old' || call.requestId === 'eof-C')) {
            await new Promise<never>((_, reject) => {
              call.signal.throwIfAborted();
              call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
            });
          }
          return name === 'C' ? { behavior: 'deny', message: 'Successor decision' } : { behavior: 'allow' };
        },
        async admit(action) {
          decision.request.resolve(action.request);
          const { actionId, request, parameterDigest } = action;
          const binding: ActionBinding = { actionId, request, parameterDigest, execution: device, expiresAtMs: action.deadlineMs,
            scope: 'node', worldId: seat.role.worldId, scopeId: name, grantVersion: 1, ruleVersion: 1, operation: action.tool, target: { kind: 'object', objectId: 'notes', version: '1' },
            originalAction: { round: request.target.round, scope: 'node', worldId: seat.role.worldId, scopeId: name, commandId: open.header.requestId, sourceId: 'source', causeId: 'source',
              holder: device, settingsVersion: config.settingsVersion, originalRef: 'raw/1' }, mailbox: { role: seat.role, messageId: 'mail', conversationId: name } };
          const approvalId = 'approval/' + actionId;
          return { kind: 'card', card: { version: 1, action: { binding, coverage: action.coverage,
            bindingDigest: createHash('sha256').update(canonicalJson(binding)).digest('hex') },
            approval: { actionId, approvalId, itemId: 'card', state: decision.rejected ? 'rejected' : 'pending' },
            ...(decision.rejected && { decision: { actionId, approvalId, decisionId: 'owner-reply', outcome: 'rejected', reason: 'Leave these notes here.' } }) } };
        },
      }, launch);
      const inventory: TreeIdentityReport = JSON.parse(await readFile(join(dir, 'tree.json'), 'utf8'));
      const endpoint = await pool.bind(store, seat, generation, claudeProtocol(hosted), {
        issuedOpen: async id => id === open.header.requestId ? { ...open, kind: 'driver.openRoundV2', originalRequestId: id } : undefined,
        consumePermit: consume, execution: id => allowed.get(id),
      }, generation === 1 ? undefined : {
        inventory, header: header('challenge', generation), processes: () => readProcessSnapshot(root),
        async challenge(request) {
          // The fixture owner answers on a separate control endpoint. The holder
          // then verifies both live kernel identities against the original inventory.
          const { createConnection } = await import('node:net');
          const socket = createConnection(join(dir, 'control.sock'));
          socket.end(JSON.stringify(request));
          let text = '';
          for await (const data of socket) text += data;
          return JSON.parse(text) as TreeIdentityReport;
        },
        attach: verified => hosted.reattach(verified, config, pipe),
      }).catch(async error => { await pipe.detach(); throw error; });
      const resume = Promise.withResolvers<void>();
      contexts.set(name, { endpoint, store, logs, decision, allowed, resume: resume.resolve,
        hold: () => hosted.io(() => { logs.push('holding IO'); return resume.promise; }) });
      return;
    }
    const c = contexts.get(name)!;
    if (method === 'handshake') {
      if (c.link) c.endpoint.disconnect(c.link);
      c.link = { peer: device, local: device, engineLaunchId: 'engine', generation,
        async deliver({ header, ...fact }) {
          if (fact.kind !== 'driver.checkpoint') {
            const db = new DatabaseSync(join(dir, 'engine.sqlite'));
            try {
              db.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fact TEXT NOT NULL)');
              const body = canonicalJson(fact);
              db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(header.requestId, body);
              if (db.prepare('SELECT fact FROM receipts WHERE id=?').get(header.requestId)?.fact !== body) throw new Error('Conflicting report replay');
            } finally { db.close(); }
          }
          c.logs.push(fact.kind + ' ' + header.requestId);
          if (fact.kind === 'driver.checkpoint' && name === 'A') return {};
        } };
      return c.endpoint.handshake(c.link, { kind: 'driver.handshake', header: header(randomUUID(), generation), tree, challenge: randomUUID() });
    }
    if (method === 'hold') return c.hold();
    if (method === 'resume') return c.resume();
    if (method === 'open') return c.endpoint.open(c.link!, { ...open, header: header(open.header.requestId, generation) });
    if (method === 'status') return { pending: pool.pendingPreToolUse, state: c.store.snapshot(), logs: c.logs };
    if (method === 'release') {
      const moving = c.endpoint.releaseAtSafePoint();
      c.logs.push('requested handoff');
      return moving;
    }
    if (method === 'decision') {
      c.decision.rejected = true;
      c.endpoint.approvalChanged(c.link!, header(randomUUID(), c.link!.generation), await c.decision.request.promise);
      return;
    }
    if (method === 'send' && command) {
      c.allowed.set(command.header.requestId, command);
      return c.endpoint.execute(c.link!, command);
    }
    throw new Error('Unknown fixture request');
  }
  process.on('message', (request: Request) => {
    void run(request).then(result => process.send!({ id: request.id, result }),
      error => process.send!({ id: request.id, error: String(error.stack ?? error) }));
  });
}
