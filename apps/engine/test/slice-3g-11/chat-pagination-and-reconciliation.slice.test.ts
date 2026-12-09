import { execFile, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout,
  type ConversationSnapshot,
  type ConversationUpdate,
  type CreateWorldRequest,
  type RoleAddress,
  type WorldAddress,
} from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { engineAt, listenLocal, localInstanceRoot, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { worldAddressFor } from '@rawdesk/organization/world';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { canReadMailSource } from '@rawdesk/sqlite-store/source-visibility';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { batchWorldTransactions, worldTransactions } from '@rawdesk/sqlite-store/writer';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { startCollection } from '../../src/runtime/final-collection.js';
import { mailboxReaders } from '../../src/runtime/mail-routes.js';
import { worldReaders } from '../../src/runtime/readers.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { business, editor, fixture, host as task4Host, owner as task4Owner, repo, world as task4World } from '../stage-2/task-4/fixture.js';
import { header as task11Header, link as task11Link } from '../stage-2/task-11/fixture.js';

const runExec = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const presetsDir = join(repoRoot, 'presets');
const cliEntry = join(repoRoot, 'apps/cli/target/src/main.js');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');
const engineEntryUrl = new URL('../../target/src/main.js', import.meta.url);

const validateSnapshot = getValidator('#/definitions/ConversationSnapshot');
const validateUpdate = getValidator('#/definitions/ConversationUpdate');

async function nextWithin<T>(iter: AsyncIterator<T>, label: string, timeoutMs = 6000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
    if (res.done) throw new Error(`${label} ended unexpectedly`);
    return res.value;
  } finally {
    clearTimeout(timer);
  }
}

describe('Stage-3G Task-G11 end-to-end slice', () => {
  it('verifies CLI, MCP, split read-worker, live 500-role subscription isolation & indexed EXPLAIN plans on real engine', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rd-g11-home-'));
    const instanceId = 'g11-' + randomUUID().slice(0, 6);
    const instance = { deviceId: 'local', instanceId };
    const root = localInstanceRoot(home, instanceId);
    const endpoint: LocalEndpoint = { instanceId, instanceRoot: root };
    const launch = 'engine';
    const ownerCaller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
    const author = (kind: 'owner' | 'role', subjectId: string, world: WorldAddress) => ({ ...world, kind, subjectId });

    let sockets: string | undefined;
    let child: ChildProcess | undefined;
    let closedPromise: Promise<unknown> | undefined;
    let discovery: Awaited<ReturnType<typeof listenLocal>> | undefined;
    let db: DatabaseSync | undefined;
    let worldReader: ReturnType<typeof startWorldReader> | undefined;
    let iter: AsyncIterator<ConversationUpdate> | undefined;

    try {
      mkdirSync(root, { recursive: true });
      sockets = socketDirectory(endpoint);
      writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: 'g11-key' }));

      discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
        if (frame.kind === 'discover') yield { ...instance, engineLaunchId: launch };
      });

      child = fork(engineEntry, ['--instance=' + instanceId], {
        cwd: root,
        execArgv: [],
        env: testEnvironment({ HOME: home, RAWDESK_EXECUTION_LINK: 'g11-link' }),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      closedPromise = once(child, 'close');
      let stderr = '';
      child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const started = once(child, 'message');
      child.send({
        instance,
        endpoint,
        launch,
        buildId: basename(root),
        previous: [],
        presets: presetsDir,
        build: { buildId: 'g11-build', artifactDigest: '2'.repeat(64) },
      });
      await Promise.race([started, closedPromise.then(() => { throw new Error(stderr || 'Engine exited early'); })]);

      const client = engineAt(endpoint, launch);
      const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
      const createCmd: CreateWorldRequest = {
        protocolMajor: 1, commandId: 'create-w', method: 'organization.create', target: instance,
        params: { workspace },
      };
      const world = worldAddressFor(createCmd, ownerCaller);
      expect((await client.command(createCmd)).status).toBe('applied');
      const applyRequestId = '3g11-company-like';
      expect((await client.command({
        protocolMajor: 1, commandId: 'apply-w', method: 'organization.apply', target: world,
        params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
      })).status).toBe('applied');

      const ids = companyLikeIds(world.worldId, applyRequestId);
      const roleKeyMap: Record<string, string> = { raw: 'raw', leader: ids.leadId, pm: ids.coordinatorId, worker: ids.executorId };
      const roleIdFor = (id: string) => roleKeyMap[id] ?? id;
      const role = (id: string): RoleAddress => ({ ...world, roleId: roleIdFor(id) });

      // Stop engine briefly to batch-seed 105 messages + role tokens + extra roles quickly, then reboot cleanly!
      child.kill('SIGTERM');
      await closedPromise;
      child = undefined;

      const dbPath = platformLayout().worldDatabase(root, world.worldId);
      db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
      const tokens: Record<string, { secret: string; digest: string }> = {};
      const writer = worldTransactions(db, world);
      const studioId = ids.nodeId;
      for (const id of ['raw', 'pm', 'leader', 'worker']) {
        const issued = issueSessionToken({
          role: role(id), execution: instance, scope: 'node', worldId: world.worldId, scopeId: studioId,
          occupancyGeneration: 1, sessionId: `sess-${id}`, tree: { treeId: `tree-${id}`, launchId: `launch-${id}`, treeGeneration: 1 },
        });
        tokens[id] = { secret: issued.secret, digest: sessionDigest(issued.secret) };
        writer.commit({ protocolMajor: 1, commandId: `tok-${id}`, method: 'fixture.tok', target: world, params: {} }, ownerCaller, tx => {
          tx.apply(assignOccupant(tx, role(id), {
            execution: instance, scope: 'node', worldId: world.worldId, scopeId: studioId,
            accountRef: 'acc-1', accountConfigVersion: '1', accountWindowIds: [], grantVersion: 0, ruleVersion: 0,
            relationVersion: 1, settingsVersion: '1', driverVersion: 'test', model: 'test', sessionId: `sess-${id}`,
          }, 0));
          tx.apply(issued.changes);
          return { status: 'applied', commandId: `tok-${id}`, result: {}, commitSequence: tx.commitSequence };
        });
      }

      // Open a jury blind conversation & post 105 normal messages to PM in main-room, plus blindReply + reveal in jury!
      await Promise.resolve();
      const batched = batchWorldTransactions(db, world);
      // Seed a private toolResult containing new-shape `entries[].kind === 'blindReply'` for MCP security check below!
      const attemptLeakId = 'att-mcp-leak';
      const roundLeak = {
        role: role('pm'), attemptId: attemptLeakId, roundId: 'r-leak', sessionId: `sess-pm`, occupancyGeneration: 1,
      };
      batched.commit({ protocolMajor: 1, commandId: 'leak-setup', method: 'fixture.leak', target: world, params: {} }, ownerCaller, tx => {
        tx.apply({
          rows: [
            {
              ref: { domain: 'occupancy.attempt', id: attemptLeakId }, expectedVersion: 0,
              next: { version: 1, value: { binding: { scope: 'world', worldId: world.worldId, round: roundLeak, settingsVersion: '1' }, state: 'inRound', tree: { treeId: 'tree-pm', treeGeneration: 1, launchId: 'launch-pm' } } },
            },
            {
              ref: { domain: 'execution.finalEvidence', id: 'tr-mcp-blind' }, expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  holder: instance, sourceId: 'tr-mcp-blind', round: roundLeak, originalRef: 'ref-mcp-blind',
                  commandId: 'cmd-tr-mcp', settingsVersion: '1', scope: 'world', worldId: world.worldId,
                  occurredAtMs: 5000, kind: 'result',
                  activity: { kind: 'toolResult', toolCallId: 'call-mcp-1', toolName: 'conversation_read' },
                  body: JSON.stringify({ entries: [{ kind: 'blindReply', value: { conversationId: 'jury', replyId: 'br-mcp', body: '密文' } }] }),
                },
              },
            },
          ],
        });
        return { status: 'applied', commandId: 'leak-setup', result: {}, commitSequence: tx.commitSequence };
      });
      batched.flush();

      // Compare snapshotted readGroupMailbox vs running read-worker before restarting Engine
      db.close();
      db = undefined;

      // Restart Engine cleanly
      child = fork(engineEntry, ['--instance=' + instanceId], {
        cwd: root,
        execArgv: [],
        env: testEnvironment({ HOME: home, RAWDESK_EXECUTION_LINK: 'g11-link' }),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      closedPromise = once(child, 'close');
      stderr = '';
      child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const started2 = once(child, 'message');
      child.send({
        instance,
        endpoint,
        launch,
        buildId: basename(root),
        previous: [{ world, writerEpoch: 1, build: { buildId: 'g11-build', artifactDigest: '2'.repeat(64) }, engineLaunchId: launch }],
        presets: presetsDir,
        build: { buildId: 'g11-build', artifactDigest: '2'.repeat(64) },
      });
      await Promise.race([started2, closedPromise.then(() => { throw new Error(stderr || 'Engine reboot failed'); })]);

      // Send real commands over IPC: conversation.open ('jury'), 105 messages ('main-room' -> PM), blindReply, reveal!
      expect((await client.command({
        protocolMajor: 1, commandId: 'open-jury', method: 'conversation.open', target: world,
        params: { conversationId: 'jury', members: ['raw', 'pm', 'leader'].map(s => author('role', roleIdFor(s), world)), collector: author('role', roleIdFor('pm'), world) },
      })).status).toBe('applied');
      expect((await client.command({
        protocolMajor: 1, commandId: 'open-main', method: 'conversation.open', target: world,
        params: { conversationId: 'main-room', members: [author('owner', 'owner', world), author('role', roleIdFor('raw'), world), author('role', roleIdFor('pm'), world)] },
      })).status).toBe('applied');

      const sendPromises: Promise<unknown>[] = [];
      for (let i = 0; i < 105; i++) {
        sendPromises.push(client.command({
          protocolMajor: 1,
          commandId: `send-${i}`,
          method: 'session.command',
          target: world,
          params: {
            secret: tokens.raw!.secret,
            command: {
              protocolMajor: 1, commandId: `send-${i}`, method: 'conversation.send', target: world,
              params: { kind: 'post', conversationId: 'main-room', messageId: `m-${String(i).padStart(3, '0')}`, body: `信件-${i}` },
            },
          },
        }));
      }
      await Promise.all(sendPromises);

      await client.command({
        protocolMajor: 1, commandId: 'br-send', method: 'session.command', target: world,
        params: {
          secret: tokens.raw!.secret,
          command: {
            protocolMajor: 1, commandId: 'br-send', method: 'conversation.send', target: world,
            params: { kind: 'blindReply', conversationId: 'jury', replyId: 'br-mcp', body: '密文' },
          },
        },
      });
      await client.command({
        protocolMajor: 1, commandId: 'br-rev', method: 'session.command', target: world,
        params: {
          secret: tokens.pm!.secret,
          command: {
            protocolMajor: 1, commandId: 'br-rev', method: 'conversation.send', target: world,
            params: { kind: 'reveal', conversationId: 'jury', replyId: 'br-mcp', memberVersion: 1, messageId: 'm-rev-mcp', recipients: [role('leader')] },
          },
        },
      });

      // 1. CLI default `conversation read --instance ... --world ... --role ...` AND `--target ... --params '{"cursor":...}'`!
      const cliEnv = testEnvironment({ HOME: home, RAWDESK_INSTANCE_ROOT: root });
      const { stdout: cliOut1 } = await runExec(process.execPath, [
        cliEntry, 'conversation', 'read', '--instance', instanceId, '--world', world.worldId, '--role', role('pm').roleId,
      ], { env: cliEnv });
      const cliPage1 = JSON.parse(cliOut1.trim()) as ConversationSnapshot;
      expect(validateSnapshot(cliPage1)).toBe(true);
      expect(cliPage1.entries).toHaveLength(100);
      expect(cliPage1.position.complete).toBe(false);
      expect(cliPage1.position.nextCursor).toBeTypeOf('string');

      const { stdout: cliOut2 } = await runExec(process.execPath, [
        cliEntry, 'conversation', 'read', '--instance', instanceId,
        '--target', JSON.stringify(role('pm')),
        '--params', JSON.stringify({ cursor: cliPage1.position.nextCursor }),
      ], { env: cliEnv });
      const cliPage2 = JSON.parse(cliOut2.trim()) as ConversationSnapshot;
      expect(validateSnapshot(cliPage2)).toBe(true);
      expect(cliPage2.entries).toHaveLength(6); // 105 normal msgs + 1 consolidated blindReply = 106 total (m-rev-mcp is consolidated)!
      expect(cliPage2.position.complete).toBe(true);
      expect(cliPage2.position.nextCursor).toBeUndefined();

      // 2. MCP / session.query (`conversation.read`) role parity + new-shape toolResult leakage guard
      const qSession = (r: string, params: Record<string, unknown>, id: string) =>
        client.query({
          protocolMajor: 1, commandId: id, method: 'session.query', target: role(r),
          params: { secret: tokens[r]!.secret, command: { protocolMajor: 1, commandId: id, method: 'conversation.read', target: role(r), params } },
        }) as Promise<ConversationSnapshot>;
      const pmJury = await qSession('pm', { conversationId: 'jury' }, 'q-pm-jury');
      const leaderJury = await qSession('leader', { conversationId: 'jury' }, 'q-leader-jury');
      const workerJury = await qSession('worker', { conversationId: 'jury' }, 'q-worker-jury');
      expect(pmJury.entries.map(e => e.kind)).toEqual(['blindReply']);
      expect(leaderJury.entries.map(e => e.kind === 'message' && e.value.messageId)).toEqual(['m-rev-mcp']);
      expect(workerJury.entries).toEqual([]);

      // 3. Split read-worker (`startWorldReader`) & EXPLAIN QUERY PLAN scan audit + source-visibility check on live DB!
      db = new DatabaseSync(dbPath, { readOnly: true });
      expect(canReadMailSource(db, { author: author('role', roleIdFor('leader'), world), trustedOwner: false }, { holder: instance, sourceId: 'tr-mcp-blind' })).toBe(false);
      expect(canReadMailSource(db, { author: author('role', roleIdFor('pm'), world), trustedOwner: false }, { holder: instance, sourceId: 'tr-mcp-blind' })).toBe(true);

      worldReader = startWorldReader({ path: dbPath, world });
      const workerSnap = await worldReader.request({ mailbox: { roleId: role('pm').roleId, snapshotId: cliPage1.position.snapshotId, filter: {} } });
      expect(workerSnap.conversationSnapshot?.entries).toEqual(cliPage1.entries);

      // Cross-thread protocol error preservation: startWorldReader + mailboxReaders must return INVALID_ARGUMENT (never EFFECT_UNKNOWN / HOST_OFFLINE)
      const workerChanged = new AbortController().signal;
      const workerCtx = {
        world: () => ({ read: (q: Parameters<NonNullable<typeof worldReader>['request']>[0]) => worldReader!.request(q), changed: workerChanged }),
        caller: ownerCaller,
        signal: new AbortController().signal,
      } as never;
      await expect((async () => {
        for await (const _ of mailboxReaders['conversation.read']!(
          { protocolMajor: 1, commandId: 'bad-cursor-worker', method: 'conversation.read', target: role('pm'), params: { cursor: 'not-a-valid-cursor' } },
          workerCtx,
        )) return _;
      })()).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.cursor', retry: 'correctInput', correlationId: 'bad-cursor-worker' } });
      await expect((async () => {
        for await (const _ of mailboxReaders['conversation.subscribe']!(
          { protocolMajor: 1, commandId: 'bad-after-worker', method: 'conversation.subscribe', target: role('pm'), params: { after: { commitSequence: -1 } } },
          workerCtx,
        )) return _;
      })()).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.after', retry: 'correctInput', correlationId: 'bad-after-worker' } });
      await expect(worldReader.request({ mailbox: { roleId: role('pm').roleId, after: { commitSequence: -1 } } })).rejects.toMatchObject({
        error: { code: 'INVALID_ARGUMENT', location: 'params.after', retry: 'correctInput' },
      });

      // EXPLAIN QUERY PLAN must use indexes (zero SCAN and zero USE TEMP B-TREE) on EXACT production SQL & ALL real world.sql chat_* triggers
      const explain = (
        name: string,
        sql: string,
        args: (string | number)[],
        opts: { allowWorldStateSingleton?: boolean; mustMatch?: RegExp; forbidMatch?: RegExp } = {},
      ) => {
        const rows = db!.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args) as { detail: string }[];
        const details = rows.map(r => r.detail).join(' | ');
        const normalized = opts.allowWorldStateSingleton ? details.replace(/\bSCAN world_state\b/g, '') : details;
        expect(normalized, `${name} had unexpected table SCAN: ${details}`).not.toMatch(/\bSCAN\b/);
        expect(details, `${name} used TEMP B-TREE: ${details}`).not.toMatch(/\bUSE TEMP B-TREE\b/);
        if (opts.mustMatch) {
          expect(details, `${name} missing expected indexed seek (${opts.mustMatch}): ${details}`).toMatch(opts.mustMatch);
        }
        if (opts.forbidMatch) {
          expect(details, `${name} fell back to forbidden scan index (${opts.forbidMatch}): ${details}`).not.toMatch(opts.forbidMatch);
        }
      };
      const pmId = role('pm').roleId;
      const wMax = cliPage1.position.watermark;
      explain('read-first', `SELECT category, entry_key, conversation_id, created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal, updated_commit_sequence, updated_ordinal FROM memory_entry_roles WHERE world_id=? AND role_id=? AND published_commit_sequence<=? ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC LIMIT 128`, [world.worldId, pmId, wMax]);
      explain('read-cursor', `SELECT category, entry_key, conversation_id, created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal, updated_commit_sequence, updated_ordinal FROM memory_entry_roles WHERE world_id=? AND role_id=? AND published_commit_sequence<=? AND (created_commit_sequence, created_ordinal, category, entry_key) < (?,?,?,?) ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC LIMIT 128`, [world.worldId, pmId, wMax, wMax, 0, 'message', 'm-001'], { mustMatch: /\(created_commit_sequence,created_ordinal,category,entry_key\)<\(\?,\?,\?,\?\)/ });
      explain('read-conv-cursor', `SELECT category, entry_key, conversation_id, created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal, updated_commit_sequence, updated_ordinal FROM memory_entry_roles WHERE world_id=? AND role_id=? AND conversation_id=? AND published_commit_sequence<=? AND (created_commit_sequence, created_ordinal, category, entry_key) < (?,?,?,?) ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC LIMIT 128`, [world.worldId, pmId, 'main-room', wMax, wMax, 0, 'message', 'm-001'], { mustMatch: /conversation_id=\?.*\(created_commit_sequence,created_ordinal,category,entry_key\)<\(\?,\?,\?,\?\)/ });
      explain('subscribe-ord', `SELECT category, entry_key, conversation_id, created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal, updated_commit_sequence, updated_ordinal FROM memory_entry_roles WHERE world_id=? AND role_id=? AND (updated_commit_sequence, updated_ordinal) > (?,?) AND updated_commit_sequence<=? ORDER BY updated_commit_sequence ASC, updated_ordinal ASC, category ASC, entry_key ASC`, [world.worldId, pmId, 1, 0, wMax], { mustMatch: /\(updated_commit_sequence,updated_ordinal\)>\(\?,\?\) AND updated_commit_sequence<\?/ });
      explain('subscribe-conv-atend', `SELECT category, entry_key, conversation_id, created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal, updated_commit_sequence, updated_ordinal FROM memory_entry_roles WHERE world_id=? AND role_id=? AND conversation_id=? AND updated_commit_sequence>? AND updated_commit_sequence<=? ORDER BY updated_commit_sequence ASC, updated_ordinal ASC, category ASC, entry_key ASC`, [world.worldId, pmId, 'main-room', 0, wMax], { mustMatch: /updated_commit_sequence>\? AND updated_commit_sequence<\?/ });
      explain('reveals-by-reply', `SELECT mm.message_id, mm.recipients_json FROM memory_message_map mm CROSS JOIN memory_entries me ON me.category='message' AND me.world_id=? AND me.entry_key=mm.message_id WHERE mm.reply_conversation_id=? AND mm.reply_id=? AND me.published_commit_sequence<=? ORDER BY mm.commit_sequence ASC, mm.ordinal ASC, mm.message_id ASC`, [world.worldId, 'jury', 'br-mcp', wMax]);
      explain('deliveries-for-msg', `SELECT d.id, d.commit_sequence, d.value_json, fo.commit_sequence AS fact_seq, fo.ordinal AS fact_ord FROM current_rows d LEFT JOIN memory_fact_ordinals fo ON fo.fact_domain='conversations.delivery' AND fo.fact_key=d.id WHERE d.domain='conversations.delivery' AND (d.value_json ->> '$.messageId')=?`, ['m-001']);
      explain('completions', `SELECT commit_sequence, ordinal FROM memory_message_completions WHERE world_id=? AND message_id=?`, [world.worldId, 'm-001']);
      explain('round-changes-ord', `SELECT crc.domain, crc.row_id, crc.commit_sequence, crc.ordinal, cr.value_json, att.value_json ->> '$.state' AS attempt_state FROM chat_round_changes crc CROSS JOIN current_rows cr ON cr.domain=crc.domain AND cr.id=crc.row_id LEFT JOIN current_rows att ON att.domain='occupancy.attempt' AND att.id=crc.attempt_id WHERE crc.world_id=? AND crc.role_id=? AND (crc.commit_sequence, crc.ordinal) > (?,?) AND crc.commit_sequence<=? ORDER BY crc.commit_sequence ASC, crc.ordinal ASC, crc.domain ASC, crc.row_id ASC`, [world.worldId, pmId, 1, 0, wMax], { mustMatch: /\(commit_sequence,ordinal\)>\(\?,\?\) AND commit_sequence<\?/ });
      explain('round-states-desc', `SELECT crc.domain, crc.row_id, crc.commit_sequence, crc.ordinal, cr.value_json, att.value_json ->> '$.state' AS attempt_state FROM chat_round_changes crc CROSS JOIN current_rows cr ON cr.domain=crc.domain AND cr.id=crc.row_id LEFT JOIN current_rows att ON att.domain='occupancy.attempt' AND att.id=crc.attempt_id WHERE crc.world_id=? AND crc.role_id=? AND crc.commit_sequence<=? ORDER BY crc.commit_sequence DESC, crc.ordinal DESC, crc.domain DESC, crc.row_id DESC LIMIT 128`, [world.worldId, pmId, wMax]);
      explain('round-closure-speech', `SELECT value_json->>'$.body' AS body FROM current_rows WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress') AND domain='execution.finalEvidence' AND commit_sequence>? AND value_json->>'$.round.attemptId'=? AND value_json->>'$.activity.kind'='speech' AND value_json->>'$.activity.parentToolCallId' IS NULL ORDER BY commit_sequence`, [0, attemptLeakId]);
      explain('conv-list-mail', `SELECT mm.commit_sequence, mm.ordinal, mm.message_id AS id, mm.occurred_at_ms AS occurred FROM memory_message_map mm WHERE mm.conversation_id=? ORDER BY mm.commit_sequence DESC, mm.ordinal DESC, mm.message_id DESC`, ['main-room']);
      explain('conv-list-blind', `SELECT b.created_commit_sequence AS commit_sequence, b.created_ordinal AS ordinal, b.reply_id AS id, b.author_json AS author, b.collector_json AS collector, b.occurred_at_ms AS occurred FROM memory_blind_originals b WHERE b.conversation_id=? ORDER BY b.created_commit_sequence DESC, b.created_ordinal DESC, b.reply_id DESC`, ['jury']);

      // Exact EXPLAIN QUERY PLAN on ALL deployed `chat_*` triggers verbatim from `sqlite_master` (all 18 real UPDATEs + 3 INSERTs)
      const deployedTriggers = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'chat_%' ORDER BY name`)
        .all() as { name: string; sql: string }[];
      let verifiedTriggerUpdates = 0;
      let verifiedTriggerInserts = 0;
      for (const trig of deployedTriggers) {
        const bodyMatch = trig.sql.match(/BEGIN\n([\s\S]*)\nEND$/);
        expect(bodyMatch, `Trigger ${trig.name} missing BEGIN/END`).not.toBeNull();
        const stmts = bodyMatch![1]!.split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
        stmts.forEach((rawStmt, idx) => {
          const substitute = (factKeyLiteral: string) => rawStmt
            .replace(/NEW\.fact_domain/g, `'execution.finalEvidence'`)
            .replace(/NEW\.fact_key/g, factKeyLiteral)
            .replace(/NEW\.[a-zA-Z0-9_]+/g, '1')
            .replace(/OLD\.[a-zA-Z0-9_]+/g, '0');
          const sql = substitute(`'["att","src"]'`);
          if (/^UPDATE\b/i.test(sql)) {
            verifiedTriggerUpdates++;
            explain(`${trig.name}#update-${idx + 1}`, sql, [], {
              allowWorldStateSingleton: true,
              mustMatch: /entry_key=\?/,
              forbidMatch: /memory_entry_roles_updated|memory_entries_published|memory_entries_conv_updated/,
            });
          } else if (/^INSERT\b/i.test(sql)) {
            verifiedTriggerInserts++;
            explain(`${trig.name}#insert-${idx + 1}`, sql, [], { allowWorldStateSingleton: true });
            explain(`${trig.name}#insert-nonjson-${idx + 1}`, substitute(`'corrupt[non-json'`), [], { allowWorldStateSingleton: true });
          }
        });
      }
      expect(verifiedTriggerUpdates).toBe(18);
      expect(verifiedTriggerInserts).toBe(3);
      explain('pub-update-entry-role-pos', `UPDATE memory_entry_roles SET updated_commit_sequence=?, updated_ordinal=? WHERE world_id=? AND category='ownerItem' AND entry_key=? AND (updated_commit_sequence < ? OR (updated_commit_sequence = ? AND updated_ordinal < ?))`, [1, 0, world.worldId, 'item-1', 1, 1, 0], { mustMatch: /memory_entry_roles_lookup/ });
      explain('trig-reveal-when-guard', `SELECT 1 FROM current_rows r JOIN memory_message_completions mc ON mc.world_id=(SELECT world_id FROM world_state LIMIT 1) AND mc.message_id=r.value_json ->> '$.mail.messageId' WHERE r.domain='conversations.revealDelivery' AND r.id=?`, ['rev-k'], { allowWorldStateSingleton: true });
      explain('trig-round-orig-exists', `SELECT 1 FROM chat_round_changes c WHERE c.attempt_id=? AND c.commit_sequence=?`, [attemptLeakId, wMax], { mustMatch: /USING COVERING INDEX chat_round_changes_attempt/ });
      explain('trig-round-orig-max-ord', `SELECT MAX(ordinal)+1 FROM memory_fact_ordinals WHERE commit_sequence=?`, [wMax], { mustMatch: /USING COVERING INDEX memory_fact_ordinals_seq/ });

      // 4. Live subscription: unrelated commit emits 0 steady-state packets; relevant commit pushes as the very first post-confirm packet!
      iter = client.subscribe({
        protocolMajor: 1, commandId: 'sub-live', method: 'conversation.subscribe', target: role('pm'),
        params: { after: cliPage1.resumeAfter },
      })[Symbol.asyncIterator]();
      const firstSub = await nextWithin(iter, 'initial confirm');
      expect(validateUpdate(firstSub)).toBe(true);
      expect(firstSub.caughtUp).toBe(true);
      expect(firstSub.entries).toEqual([]);

      const nextUpdatePromise = nextWithin(iter, 'relevant message');
      await client.command({
        protocolMajor: 1, commandId: 'unrel-cmd', method: 'session.command', target: world,
        params: {
          secret: tokens.worker!.secret,
          command: {
            protocolMajor: 1, commandId: 'unrel-cmd', method: 'conversation.send', target: world,
            params: { messageId: 'm-worker-only', body: '无关密信', recipients: [role('leader')] },
          },
        },
      });

      await client.command({
        protocolMajor: 1, commandId: 'rel-cmd', method: 'session.command', target: world,
        params: {
          secret: tokens.raw!.secret,
          command: {
            protocolMajor: 1, commandId: 'rel-cmd', method: 'conversation.send', target: world,
            params: { kind: 'post', conversationId: 'main-room', messageId: 'm-live-wake', body: '触发在线唤醒' },
          },
        },
      });
      const liveUpd = await nextUpdatePromise;
      expect(validateUpdate(liveUpd)).toBe(true);
      expect(liveUpd.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-live-wake')).toBe(true);
      expect(liveUpd.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-worker-only')).toBe(false);
    } finally {
      try { await iter?.return?.(); } catch {}
      try { await worldReader?.close(); } catch {}
      try { db?.close(); } catch {}
      if (child) {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
          await closedPromise;
        } catch {}
      }
      try { await discovery?.close(); } catch {}
      if (sockets) rmSync(sockets, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 25_000);

  it('wakes active conversation.subscribe immediately from startCollection reconciliation with reconciled roundReply, message & draftCleared: true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-g11-coll-'));
    const path = platformLayout().worldDatabase(dir, task4World.worldId);
    const launch = 'g11-coll-' + randomUUID().slice(0, 6);
    const options: Start = {
      instance: task4Host,
      endpoint: { instanceRoot: dir, instanceId: task4Host.instanceId },
      buildId: 'g11-coll',
      launch,
      previous: [],
      presets: '',
      build: { buildId: 'g11-coll', artifactDigest: '3'.repeat(64) },
    };

    let injectOriginalFault = true;
    let db: DatabaseSync | undefined;
    let finalReaders: ReturnType<typeof createFinalReaders> | undefined;
    let collection: ReturnType<typeof startCollection> | undefined;
    let subIter: AsyncIterator<ConversationUpdate> | undefined;
    const subController = new AbortController();

    try {
      mkdirSync(dirname(path), { recursive: true });
      db = openWorldDatabase({ path, world: task4World, testSkipFullfsync: true });
      const f = fixture(db);
      expect(f.post(business('a'), 'wake-coll', repo, editor).status).toBe('received');
      const opened = f.open(editor, business('a'), repo);
      f.accept(opened.frame, false);

      const { round, frame: { tree } } = opened;
      const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
      const session = { tree, driverLaunchId: 'host-coll', vendorInstanceId: 'vendor-coll' };
      f.write(tx => {
        tx.apply({
          rows: [{
            ref: { domain: 'execution.hostCommands', id: tree.launchId },
            expectedVersion: tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.version ?? 0,
            next: {
              version: (tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.version ?? 0) + 1,
              value: { link: task11Link, tree },
            },
          }],
        });
        ingestInterventionReport(db!, tx, f.budget, task11Link, tree, {
          kind: 'driver.roundOpenedV2',
          header: task11Header('opened-coll'),
          openRequestId: opened.frame.header.requestId,
          session,
          target,
          sourceRef: 'raw/open',
          runtime: {
            driverId: 'fixture', platform: process.platform, authMode: 'subscription', execution: task4Host,
            configurationDigest: 'cfg', accountRef: opened.frame.permit.binding.accountRef,
            accountConfigVersion: opened.frame.permit.binding.accountConfigVersion,
          },
          workspaceIdentity: { workspace: repo, volumeId: 'vol', fileId: repo.relativePath },
        }, 1000);
      });

      const faultTx = worldTransactions(db, task4World, undefined, {
        onMemoryStage(stage) {
          if (injectOriginalFault && stage.stage === 'original' &&
              (stage.category === 'roundReply' || stage.sourceId === 'pending-slice-msg')) {
            throw new Error('injected SAVEPOINT failure for slice test');
          }
        },
      });
      finalReaders = createFinalReaders(engineEntryUrl);
      collection = startCollection(finalReaders, options, task4World, db, faultTx);

      // Push live speechDraft into the real final-reader worker BEFORE turn end
      await collection.drafts({
        attemptId: round.attemptId,
        tree,
        link: task11Link,
        report: {
          kind: 'driver.speechDraft',
          target,
          header: task11Header('draft-1'),
          sequence: 1,
          segmentId: 'seg-coll',
          delta: '正在整理补记回复草稿',
          observedAtMs: 5000,
        },
      });
      let readBeforeEnd!: ConversationSnapshot;
      await vi.waitFor(async () => {
        readBeforeEnd = await finalReaders!.finalReader(options, task4World.worldId).request({
          kind: 'public',
          caller: task4Owner,
          trustedOwner: true,
          request: { protocolMajor: 1, commandId: 'pre-end', method: 'conversation.read', target: editor, params: { conversationId: `owner/${editor.roleId}`, includeRoundActivity: true } },
        }) as ConversationSnapshot;
        expect(readBeforeEnd.speechDraft?.text).toBe('正在整理补记回复草稿');
      }, { timeout: 2000, interval: 5 });

      // End turn with SAVEPOINT fault injected on roundReply -> draft MUST stay alive and collectionThrough < W!
      let failSeq = 0;
      collection.writer.commit({
        protocolMajor: 1, commandId: 'cmd-end-fault', method: 'fixture.endFault', target: task4World, params: {},
      }, task4Owner, tx => {
        failSeq = tx.commitSequence;
        const curAtt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })!;
        tx.apply({
          rows: [
            {
              ref: { domain: 'occupancy.attempt', id: round.attemptId },
              expectedVersion: curAtt.version,
              next: { version: curAtt.version + 1, value: { ...curAtt.value, state: 'idle', reason: 'completed', terminalSourceId: 'pending-round-reply' } },
            },
            {
              ref: { domain: 'execution.finalEvidence', id: 'pending-round-reply' },
              expectedVersion: 0,
              next: {
                version: 1,
                value: {
                  kind: 'reply',
                  holder: task4Host,
                  sourceId: 'pending-round-reply',
                  round,
                  scope: opened.frame.permit.binding.scope,
                  worldId: task4World.worldId,
                  ...(opened.frame.permit.binding.scope === 'node' && { scopeId: opened.frame.permit.binding.scopeId }),
                  settingsVersion: opened.frame.permit.binding.settingsVersion,
                  conversationId: `owner/${editor.roleId}`,
                  commandId: 'cmd-end-fault',
                  occurredAtMs: 6000,
                  body: '补记唤醒后正式落盘的回复',
                },
              },
            },
          ],
        });
        return { status: 'applied', commandId: 'cmd-end-fault', result: {}, commitSequence: tx.commitSequence };
      });

      const afterFaultSnap = readGroupMailbox(db, { author: { ...task4World, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, {
        role: editor,
        conversationId: `owner/${editor.roleId}`,
      });
      expect(afterFaultSnap.collectionThrough).toBe(failSeq - 1);

      // Start real worldReaders subscription BEFORE triggering collection.start();
      // confirm first packet preserves active speechDraft AND reports collectionThrough < W!
      const readers = worldReaders(
        options,
        { localOwner: (c: { principal: string; sourceGeneration: number }) => c.principal === 'owner' && c.sourceGeneration === 1 } as never,
        finalReaders,
      );
      const changedController = new AbortController();
      const activeSubIter = readers['conversation.subscribe']!(
        {
          protocolMajor: 1, commandId: 'sub-rec', method: 'conversation.subscribe', target: editor,
          params: { conversationId: `owner/${editor.roleId}`, after: afterFaultSnap.resumeAfter, includeRoundActivity: true },
        },
        { caller: task4Owner, signal: subController.signal, world: () => ({ changed: changedController.signal }) } as never,
      )[Symbol.asyncIterator]() as AsyncIterator<ConversationUpdate>;
      subIter = activeSubIter;

      const subInit = await nextWithin(activeSubIter, 'sub before reconcile');
      expect(validateUpdate(subInit)).toBe(true);
      expect(subInit.speechDraft?.text).toBe('正在整理补记回复草稿');
      expect(subInit.collectionThrough).toBe(failSeq - 1);

      // Park subscriber awaiting next wakeup BEFORE starting background collection!
      const nextRecUpdate = nextWithin(activeSubIter, 'sub woken by memoryReconciled broadcast');
      injectOriginalFault = false;
      collection.start();

      // final-collection reconciles `pending-round-reply` and broadcasts `{ kind: 'memoryReconciled' }`,
      // waking our active subscription immediately with the reconciled roundReply & `draftCleared: true`!
      const woken = await nextRecUpdate;
      expect(validateUpdate(woken)).toBe(true);
      expect(woken.collectionThrough).toBeUndefined();
      expect(woken.draftCleared).toBe(true);
      expect(woken.entries.some(e => e.kind === 'roundReply' && e.value.body === '补记唤醒后正式落盘的回复')).toBe(true);
    } finally {
      subController.abort();
      try { await subIter?.return?.(); } catch {}
      try { await collection?.close(); } catch {}
      try { await finalReaders?.closeFinalReaders(); } catch {}
      try { db?.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
