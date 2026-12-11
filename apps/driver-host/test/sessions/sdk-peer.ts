import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ActionBinding, VendorInvocation } from '@rawdesk/contracts/approval';
import type { ApprovalPending } from '@rawdesk/contracts/driver';
import type { ExecutionFrame, LiveExecution } from '@rawdesk/contracts/harness';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import { openAttachedPipe } from '../../src/reattach.js';
import { HostedSession } from '../../src/session.js';
import { HostedSessions, claudeProtocol, type SessionEndpoint } from '../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

export interface Request { id: string; method: string; name: string; generation: number; command?: ExecutionFrame; requestId?: string; decision?: 'allow' | 'deny' }
export interface Reply { id: string; result?: unknown; error?: string }
export type PeerEvent =
  | { event: 'log'; name: string; entry: string }
  | { event: 'receipt'; name: string; requestId: string; fact: Record<string, unknown> }
  | { event: 'drained'; name: string };

// The old host really exits. The successor loads the same checkpoint and uses a
// new SDK object on the test tree owner's still-open stdin/stdout descriptors.
if (import.meta.main) {
  const [root, launch] = process.argv.slice(2) as [string, string];
  const pool = new HostedSessions('driver', claudeDriverVersion, launch);
  const emitLog = (name: string, logs: string[], entry: string) => {
    logs.push(entry);
    process.send!({ event: 'log', name, entry } satisfies PeerEvent);
  };
  const readReceipts = (dir: string): { id: string; fact: Record<string, unknown> }[] => {
    const file = join(dir, 'engine.sqlite');
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return (db.prepare('SELECT id, fact FROM receipts ORDER BY id').all() as { id: string; fact: string }[])
        .map(row => ({ id: row.id, fact: JSON.parse(row.fact) as Record<string, unknown> }));
    } finally { db.close(); }
  };

  const contexts = new Map<string, { endpoint: SessionEndpoint; store: CheckpointFile; link?: EngineConnection;
    hold: () => Promise<void>; resume: () => void; logs: string[]; decision: { rejected: boolean; request: PromiseWithResolvers<VendorInvocation> };
    allowed: Map<string, LiveExecution>; pendingApprovals: Map<string, ApprovalPending> }>();

  async function run({ method, name, generation, command, requestId, decision: replyDecision }: Request) {
    const dir = join(root, name);
    const { seat, tree, permit, open, workspace } = setup(name, claudeDriverVersion);
    if (method === 'bind') {
      const store = await CheckpointFile.load(join(dir, 'state'), tree, 1);
      const pipe = await openAttachedPipe(dir, tree, id => header(id, generation));
      const logs: string[] = [];
      const decision = { rejected: false, request: Promise.withResolvers<VendorInvocation>() };
      const allowed = new Map<string, LiveExecution>();
      const pendingApprovals = new Map<string, ApprovalPending>();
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
        async admit(action) {
          emitLog(name, logs, 'admitting ' + action.request.vendorRequestId);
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
      contexts.set(name, { endpoint, store, logs, decision, allowed, pendingApprovals, resume: resume.resolve,
        hold: () => hosted.io(() => { emitLog(name, logs, 'holding IO'); return resume.promise; }) });
      return;
    }
    const c = contexts.get(name)!;
    if (method === 'handshake') {
      if (c.link) c.endpoint.disconnect(c.link);
      c.link = { peer: device, local: device, engineLaunchId: 'engine', generation,
        async deliver({ header, ...fact }) {
          if (fact.kind === 'driver.approvalPending') c.pendingApprovals.set(fact.vendorRequestId, { header, ...fact });
          if (fact.kind !== 'driver.checkpoint') {
            const db = new DatabaseSync(join(dir, 'engine.sqlite'));
            try {
              db.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fact TEXT NOT NULL)');
              const body = canonicalJson(fact);
              db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(header.requestId, body);
              if (db.prepare('SELECT fact FROM receipts WHERE id=?').get(header.requestId)?.fact !== body) throw new Error('Conflicting report replay');
            } finally { db.close(); }
            process.send!({ event: 'receipt', name, requestId: header.requestId, fact: fact as Record<string, unknown> } satisfies PeerEvent);
          }
          emitLog(name, c.logs, fact.kind + ' ' + header.requestId);
          if (fact.kind === 'driver.checkpoint' && name === 'A') return {};
        },
        drained() {
          process.send!({ event: 'drained', name } satisfies PeerEvent);
        } };
      return c.endpoint.handshake(c.link, { kind: 'driver.handshake', header: header(randomUUID(), generation), tree, challenge: randomUUID() });
    }
    if (method === 'hold') return c.hold();
    if (method === 'resume') return c.resume();
    if (method === 'open') return c.endpoint.open(c.link!, { ...open, header: header(open.header.requestId, generation) });
    if (method === 'status') return { pending: pool.pendingPreToolUse, state: c.store.snapshot(), logs: c.logs, receipts: readReceipts(dir) };
    if (method === 'release') {
      const moving = c.endpoint.releaseAtSafePoint();
      emitLog(name, c.logs, 'requested handoff');
      return moving;
    }
    if (method === 'decision') {
      c.decision.rejected = true;
      c.endpoint.approvalChanged(c.link!, header(randomUUID(), c.link!.generation), await c.decision.request.promise);
      return;
    }
    if (method === 'answerOwner') {
      const id = command ? command.originalRequestId : (requestId ?? 'handoff-C');
      const live = c.store.snapshot().active?.live;
      const fromLive = live?.pendingRequests.find(item => item.vendorRequestId === id);
      const pending: ApprovalPending = c.pendingApprovals.get(id) ?? {
        kind: 'driver.approvalPending',
        header: header('replayed-' + id, generation),
        sourceRef: 'checkpoint',
        target: live!.target,
        vendorRequestId: fromLive!.vendorRequestId,
        toolCallId: fromLive!.toolCallId!,
        parameterDigest: fromLive!.parameterDigest!,
        ownerAsk: true,
      };
      const answerId = command ? command.header.requestId : 'answer-' + pending.vendorRequestId;
      const decision = replyDecision ?? 'deny';
      const frame: ExecutionFrame = command ?? {
        kind: 'harness.execute',
        header: header(answerId, generation),
        originalRequestId: pending.vendorRequestId,
        parameterDigest: pending.parameterDigest,
        permit: c.store.snapshot().admission!.permit,
        session: { tree, driverLaunchId: launch, vendorInstanceId: seat.vendorInstanceId },
        target: pending.target,
        intent: { kind: 'permissionReply', actionId: 'act-' + pending.vendorRequestId, toolCallId: pending.toolCallId, decision, basis: 'ownerAnswer' },
      };
      c.allowed.set(frame.header.requestId, { ...frame, permission: { basis: 'ownerAnswer', request: pending } });
      return c.endpoint.execute(c.link!, frame);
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
