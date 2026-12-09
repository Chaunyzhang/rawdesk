import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ReadRoundsParams } from '@rawdesk/contracts/original';
import type { RoundActivity, ToolResult } from '@rawdesk/contracts/driver';
import type { ActivityDetail, ToolProgressReading } from '@rawdesk/contracts/round';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { readRoundActivity } from '../../src/execution/round-activity.js';
import { ingestReport } from '../../src/execution/ingest.js';
import { roleWorkspace } from '../../src/execution/wake.js';
import { ceo, fixture, global, host, office, owner as fixtureOwner } from '../stage-2/task-4/fixture.js';

const holder = { deviceId: 'mac', instanceId: 'instance' };
const world = { ...holder, worldId: 'world' };
const role = { ...world, roleId: 'leader' };
const owner = { principal: 'owner' as const, source: holder, sourceGeneration: 1, subjectId: 'owner' };

it('returns the original recorded tool input and result for each provider', () => {
  function recorded(path: string) {
    return readFileSync(new URL('../../../../fixtures/provider-streams/' + path, import.meta.url), 'utf8');
  }
  const claude = recorded('claude/control.jsonl').trim().split('\n').map(line => JSON.parse(line));
  const codex = recorded('codex/late-item.jsonl').trim().split('\n').map(line => JSON.parse(line));
  const agy = JSON.parse(recorded('agy/round.json'));
  const recordings = [
    { provider: 'claude', input: JSON.stringify(claude[4].message.content[0].input),
      output: claude[5].message.content[0].content, call: { kind: 'toolCall', toolCallId: 'read-use' },
      result: { kind: 'toolResult', toolCallId: 'read-use', vendorResult: JSON.stringify(claude[5].tool_use_result) } },
    { provider: 'codex', input: JSON.stringify(codex[0].params.item), output: JSON.stringify(codex[5].params.item),
      call: { kind: 'command', toolCallId: 'sample-1' },
      result: { kind: 'toolResult', toolCallId: 'sample-1', vendorResult: JSON.stringify(codex[5].params.item) } },
    { provider: 'agy', input: JSON.stringify(agy.tool.params), output: JSON.stringify(agy.completedTool.params),
      call: { kind: 'vendorEvent' }, result: { kind: 'vendorEvent' } },
  ] as const;
  for (const { provider, input, output, call, result } of recordings) {
    const f = fixture();
    try {
      expect(f.post(global, provider)).toMatchObject({ status: 'received' });
      const { frame, round } = f.open(ceo, global, office);
      f.accept(frame);
      const { header, tree } = frame;
      const link = { local: host, peer: host, ...header };
      const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
      const incoming = { target };
      const toolCall: RoundActivity = { ...incoming, kind: 'driver.activity', sourceRef: provider + '/input',
        header: { ...header, requestId: 'input' }, activity: call, body: input };
      const outputFrame = { ...incoming, sourceRef: provider + '/output', header: { ...header, requestId: 'output' },
        activity: result, body: output };
      const toolResult: ToolResult | RoundActivity = 'toolCallId' in result
        ? { ...outputFrame, kind: 'driver.toolResult', toolCallId: result.toolCallId }
        : { ...outputFrame, kind: 'driver.activity' };
      const read = (params: ReadRoundsParams) => readRoundActivity(f.db, { target: ceo, params, protocolMajor: 1,
        method: 'conversation.readRounds', commandId: 'read' }, fixtureOwner).rounds[0]!.items;
      for (const report of [toolCall, toolResult]) {
        const ack = f.write(tx => ingestReport(f.db, tx, f.budget, link, tree, report, 1));
        expect(ack.kind).toBe('driver.reportAck');
      }
      const items = read({});
      for (const report of [toolCall, toolResult]) {
        const kind = report.kind === 'driver.toolResult' ? 'result' : 'action';
        const sourceId = JSON.stringify([round.attemptId, kind, report.sourceRef, 'toolCallId' in report ? report.toolCallId : null]);
        const item = items.find(row => row.sourceId === sourceId);
        expect(item).toMatchObject({ body: report.body, activity: report.activity });
        expect(read({ sourceId })).toEqual([item]);
        if (provider === 'codex' && report === toolResult) expect(JSON.parse(item!.body).aggregatedOutput).toBeNull();
      }
    } finally { f.db.close(); }
  }
});

it('pages stable history while deltas hydrate only the changed rounds, including older attempts', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const read = (params: ReadRoundsParams = {}) => readRoundActivity(db, { target: role, params, protocolMajor: 1,
      method: 'conversation.readRounds', commandId: 'read' }, owner);
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,?)');
    const round = (n: number) => ({ role, attemptId: 'a' + n, sessionId: 's', roundId: 'r' + n, occupancyGeneration: n });
    for (let n = 1; n <= 22; n++) {
      const r = round(n);
      put.run('occupancy.attempt', r.attemptId, JSON.stringify({ binding: { round: r }, state: 'idle', terminalSourceId: 'end' + n }), n);
      put.run('execution.finalEvidence', 'end' + n, JSON.stringify({ kind: 'result', sourceId: 'end' + n, holder, round: r,
        body: JSON.stringify({ kind: 'driver.terminal', activityVersion: 1, finalText: 'hello' }) }), n);
    }
    db.exec('UPDATE world_state SET commit_sequence=22');
    const page = read();
    expect(page.rounds.map(v => v.round.attemptId)).toEqual(Array.from({ length: 20 }, (_, i) => 'a' + (i + 3)));
    expect(page.position).toMatchObject({ watermark: 22, complete: false, nextCursor: 'a3' });
    expect(page.rounds.every(v => !v.unavailable.length)).toBe(true);
    const late = round(1);
    put.run('execution.toolProgress', 'task', JSON.stringify({ round: late, reading: { taskId: 'bg', body: 'working', sourceSequence: 7 } }), 23);
    db.exec('UPDATE world_state SET commit_sequence=23');
    const older = read({ cursor: page.position.nextCursor! });
    expect(older.rounds.map(v => v.round.attemptId)).toEqual(['a1', 'a2']);
    expect(older.position.complete).toBe(true);
    expect(older.position.nextCursor).toBeUndefined();
    const delta = read({ afterSequence: page.position.watermark });
    expect(delta.rounds).toEqual([older.rounds[0]]);
    expect(delta.rounds[0]?.latestProgress).toEqual([{ taskId: 'bg', body: 'working', sourceSequence: 7 }]);
    expect(read({ afterSequence: 23 }).rounds).toEqual([]);
    expect(read({ attemptId: 'a1' }).rounds).toEqual(delta.rounds);
    expect(() => read({ cursor: 'unknown' })).toThrow();
  } finally { db.close(); }
});

it('keeps background launch progress until notification and hides tools with final results', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const round = { role, attemptId: 'a1', sessionId: 's', roundId: 'r1', occupancyGeneration: 1 };
    const read = (params: ReadRoundsParams = {}) => readRoundActivity(db, { target: role, params, protocolMajor: 1,
      method: 'conversation.readRounds', commandId: 'read' }, owner);
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,?)');
    put.run('occupancy.attempt', round.attemptId, JSON.stringify({ binding: { round }, state: 'inRound' }), 1);
    const evidence = (seq: number, kind: 'action' | 'result', activity: ActivityDetail, body: string) => {
      const sourceId = 'source-' + seq;
      put.run('execution.finalEvidence', sourceId, JSON.stringify({ kind, round, holder, sourceId, activity, body }), seq);
    };
    evidence(2, 'result', { kind: 'toolResult', toolCallId: 'bg-call', taskId: 'bg' }, 'background task launched');
    const progress: ToolProgressReading[] = [
      { toolCallId: 'bash', body: 'running command', sourceSequence: 3 },
      { toolCallId: 'bg-call', taskId: 'bg', body: 'running task', sourceSequence: 4 },
      { taskId: 'still-running', body: 'running another task', sourceSequence: 5 },
    ];
    for (const reading of progress) {
      put.run('execution.toolProgress', reading.toolCallId ?? reading.taskId!, JSON.stringify({ round, reading }), reading.sourceSequence);
    }
    db.exec('UPDATE world_state SET commit_sequence=5');
    const before = read();
    expect(before.rounds[0]?.latestProgress).toEqual(progress);

    evidence(6, 'result', { kind: 'toolResult', toolCallId: 'bash' }, 'command output');
    evidence(7, 'action', { kind: 'backgroundTask', taskId: 'still-running' }, JSON.stringify({ subtype: 'task_updated' }));
    db.exec('UPDATE world_state SET commit_sequence=7');
    const delta = read({ afterSequence: before.position.watermark });
    expect(delta.rounds[0]?.latestProgress).toEqual([progress[1], progress[2]]);
    expect(delta.rounds[0]?.items.map(item => item.sourceId)).toEqual(['source-2', 'source-6', 'source-7']);
    expect(read().rounds).toEqual(delta.rounds);

    evidence(8, 'action', { kind: 'backgroundTask', toolCallId: 'bg-call', taskId: 'bg' }, JSON.stringify({ subtype: 'task_notification', status: 'completed' }));
    db.exec('UPDATE world_state SET commit_sequence=8');
    const backgroundFinished = read({ afterSequence: delta.position.watermark });
    expect(backgroundFinished.rounds[0]?.latestProgress).toEqual([progress[2]]);

    evidence(9, 'action', { kind: 'backgroundTask', taskId: 'still-running' }, JSON.stringify({ subtype: 'task_notification', status: 'completed' }));
    db.exec('UPDATE world_state SET commit_sequence=9');
    const finished = read({ afterSequence: backgroundFinished.position.watermark });
    expect(finished.rounds).toHaveLength(1);
    expect(finished.rounds[0]).not.toHaveProperty('latestProgress');
  } finally { db.close(); }
});

it('uses a permanent seat’s registered worktree or business root even after it received a dispatch elsewhere', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,1)');
    const workspace = (relativePath: string) => ({ ownerDeviceId: 'mac', rootId: 'root', relativePath });
    put.run('assignments.assignment', 'dispatch', JSON.stringify({ assignmentId: 'dispatch', offeredTo: role,
      scope: 'node', worldId: world.worldId, scopeId: 'business', dispatchCommandId: 'dispatch-mail', origin: { role, conversationId: 'leader', messageId: 'mail' }, workspace: workspace('dispatched') }));
    put.run('execution.mailInput', JSON.stringify(['mail', role.roleId]), JSON.stringify({ attemptId: 'taken' }));
    const businessRoots = { preferredRoot: workspace('business'), roots: [{ kind: 'folder', workspace: workspace('business') }] };
    put.run('organization.node', 'business', JSON.stringify({
      roots: businessRoots,
      organization: {
        archived: false,
        kind: 'node',
        carriesBudget: true,
        carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'business' }, roots: businessRoots },
      },
    }));
    const get = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
    const tx: TransactionReader = { world, commitSequence: 1, findReceipt: () => undefined, readRow(ref) {
      const row = get.get(ref.domain, ref.id);
      return row && { version: 1, value: JSON.parse(String(row.value_json)) };
    } };
    expect(roleWorkspace(db, tx, role, { scope: 'node', worldId: world.worldId, scopeId: 'business' })).toEqual(workspace('business'));
    const resolved = (path: string) => ({ workspace: workspace(path), fileId: path, volumeId: 'disk' });
    put.run('workspaces.worktree', 'registered', JSON.stringify({ worktreeId: 'registered', version: 1, worker: role,
      holder, state: 'active', baseCommit: 'a'.repeat(40), repository: resolved('business'), checkout: resolved('own-tree') }));
    expect(roleWorkspace(db, tx, role, { scope: 'node', worldId: world.worldId, scopeId: 'business' })).toEqual(workspace('own-tree'));
  } finally { db.close(); }
});

it('folds long UTF-8 output, pages the complete view, and reads both originals of one tool call', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const round = { role, attemptId: 'attempt', sessionId: 's', roundId: 'r', occupancyGeneration: 1 };
    const read = (params: ReadRoundsParams) => readRoundActivity(db, { target: role, params, protocolMajor: 1,
      method: 'conversation.readRounds', commandId: 'read' }, owner);
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,?)');
    put.run('occupancy.attempt', round.attemptId, JSON.stringify({ binding: { round }, state: 'inRound' }), 1);
    const driver = JSON.stringify({ kind: 'driver.toolRequest', toolName: 'Bash', toolCallId: 'bash', input: { command: 'ls' } });
    const long = '整个工作现场。🛠️"\\\n'.repeat(4500);
    const add = (id: string, seq: number, body: string, activity?: ActivityDetail) => put.run('execution.finalEvidence', id,
      JSON.stringify({ kind: 'action', round, holder, sourceId: id, activity, body }), seq);
    add('driver', 2, driver);
    add('vendor', 3, '{"command":"ls"}', { kind: 'command', toolName: 'Bash', toolCallId: 'bash' });
    add('output', 4, long, { kind: 'toolResult', toolCallId: 'bash', vendorResult: long });
    for (let i = 0; i < 40; i++) add('speech-' + i, 5 + i, 'hello', { kind: 'speech' });
    const full = read({}).rounds[0]!;
    expect(full.items[0]).toMatchObject({ sourceId: 'vendor', body: '{"command":"ls"}', relatedSourceIds: ['driver'] });
    expect(full.items[1]!.body).toBe(long);
    const collected = [];
    let part: number | undefined;
    do {
      const page = read({ maxBytes: 2048, ...(part !== undefined && { part }) });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);
      collected.push(...page.rounds.flatMap(r => r.items));
      part = page.nextPart;
    } while (part !== undefined);
    expect(collected.map(i => i.sourceId)).toEqual(full.items.map(i => i.sourceId));
    expect(collected[1]!.body).toContain(String(Buffer.byteLength(long)));
    for (const [sourceId, body] of [['output', long], ['driver', driver], ['vendor', '{"command":"ls"}']] as const) {
      const [item] = read({ sourceId }).rounds[0]!.items;
      expect(item?.body).toBe(body);
      if (sourceId === 'output') expect(item?.activity.vendorResult).toBe(long);
    }
    const fragments: string[] = [];
    let byteOffset = 0;
    do {
      const page = read({ sourceId: 'output', maxBytes: 2048, part: byteOffset });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);
      const chunk = page.sourceChunk!;
      expect(chunk).toMatchObject({ sourceId: 'output', bodyBytes: Buffer.byteLength(long), vendorResultBytes: Buffer.byteLength(long), offsetBytes: byteOffset });
      fragments.push(chunk.text);
      byteOffset += Buffer.byteLength(chunk.text);
      if (!page.nextPart) { expect(byteOffset).toBe(chunk.totalBytes); break; }
      expect(page.nextPart).toBe(byteOffset);
    } while (true);
    const restored = JSON.parse(fragments.join(''));
    expect(restored).toEqual(full.items[1]);
  } finally { db.close(); }
});

it('continues after the last delivered source across unrelated writes and new round activity', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const round = { role, attemptId: 'active', sessionId: 's', roundId: 'r', occupancyGeneration: 1 };
    const read = (params: ReadRoundsParams) => readRoundActivity(db, { target: role, params, protocolMajor: 1,
      method: 'conversation.readRounds', commandId: 'pages' }, owner);
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,?)');
    put.run('occupancy.attempt', round.attemptId, JSON.stringify({ binding: { round }, state: 'inRound' }), 1);
    const speech = (sourceId: string, sourceSequence: number, commit: number) => put.run('execution.finalEvidence', sourceId,
      JSON.stringify({ kind: 'action', round, holder, sourceId, sourceSequence, activity: { kind: 'speech' }, body: 'speaking '.repeat(15) }), commit);
    for (let n = 1; n <= 40; n++) speech('speech-' + n, 2 * n, 2 * n);
    db.exec('UPDATE world_state SET commit_sequence=80');
    const first = read({ maxBytes: 2048 });
    expect(first.nextPart).toBeDefined();
    const items = [...first.rounds[0]!.items];
    put.run('organization.note', 'another-role', '{}', 81);
    db.exec('UPDATE world_state SET commit_sequence=81');
    const second = read({ maxBytes: 2048, part: first.nextPart! });
    items.push(...second.rounds[0]!.items);
    // A late original lands immediately after the last delivered entry.
    speech('late-original', items.at(-1)!.commitSequence + 1, 82);
    speech('new-speech', 83, 83);
    db.exec('UPDATE world_state SET commit_sequence=83');
    let part = second.nextPart;
    expect(part).toBeDefined();
    while (part !== undefined) {
      const page = read({ maxBytes: 2048, part });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);
      items.push(...page.rounds.flatMap(r => r.items));
      part = page.nextPart;
    }
    expect(items.map(i => i.sourceId)).toEqual(read({}).rounds[0]!.items.map(i => i.sourceId));
    expect(items).toHaveLength(42);

    // An original inserted behind the cursor is visible to the delta poll
    // and doesn't repeat an already delivered item on the next page.
    const restart = read({ maxBytes: 2048 });
    const nextId = items[restart.rounds[0]!.items.length]!.sourceId;
    speech('backfilled', 1, 84);
    db.exec('UPDATE world_state SET commit_sequence=84');
    expect(read({ maxBytes: 2048, part: restart.nextPart! }).rounds[0]!.items[0]!.sourceId).toBe(nextId);
    expect(read({ afterSequence: restart.position.watermark }).rounds[0]!.items[0]!.sourceId).toBe('backfilled');

    for (let n = 0; n < 20; n++) {
      const newer = { ...round, attemptId: 'new' + n };
      put.run('occupancy.attempt', newer.attemptId, JSON.stringify({ binding: { round: newer }, state: 'idle', terminalSourceId: 'end' + n }), 85 + n);
    }
    db.exec('UPDATE world_state SET commit_sequence=104');
    expect(() => read({ maxBytes: 2048, part: first.nextPart! })).toThrow(expect.objectContaining({
      error: { code: 'WRITE_CONFLICT', correlationId: 'pages', location: 'part', retry: 'reconcileFirst' },
    }));
  } finally { db.close(); }
});

it('continues progress chunks until that same reading gets a new sourceSequence', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const round = { role, attemptId: 'progress', sessionId: 's', roundId: 'r', occupancyGeneration: 1 };
    const sourceId = JSON.stringify([round.attemptId, 'tool', 'running']);
    const read = (params: ReadRoundsParams) => readRoundActivity(db, { target: role,
      params: { sourceId, maxBytes: 2048, ...params }, protocolMajor: 1, method: 'conversation.readRounds', commandId: 'chunks' }, owner);
    const put = db.prepare('INSERT INTO current_rows VALUES(?,?,1,?,?)');
    put.run('occupancy.attempt', round.attemptId, JSON.stringify({ binding: { round }, state: 'inRound' }), 1);
    const reading = { toolCallId: 'running', body: '检查进度📂'.repeat(800), sourceSequence: 7 };
    put.run('execution.toolProgress', sourceId, JSON.stringify({ round, reading }), 48);
    db.exec('UPDATE world_state SET commit_sequence=50');
    const first = read({});
    expect(first.position.filter.atSourceSequence).toBe(reading.sourceSequence);
    const resume = { part: first.nextPart!, atSourceSequence: Number(first.position.filter.atSourceSequence) };
    const legacy = { part: first.nextPart!, atWatermark: first.position.watermark };
    put.run('execution.toolProgress', 'other', JSON.stringify({ round, reading: { ...reading, toolCallId: 'other' } }), 51);
    db.exec('UPDATE world_state SET commit_sequence=51');
    for (const guard of [resume, legacy]) {
      let text = first.sourceChunk!.text, part = first.nextPart;
      while (part !== undefined) {
        const page = read({ ...guard, part });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2048);
        expect(page.sourceChunk?.offsetBytes).toBe(part);
        text += page.sourceChunk!.text;
        part = page.nextPart;
      }
      expect(JSON.parse(text)).toEqual(reading);
    }
    db.prepare("UPDATE current_rows SET version=2, value_json=?, commit_sequence=52 WHERE domain='execution.toolProgress' AND id=?")
      .run(JSON.stringify({ round, reading: { ...reading, body: 'done', sourceSequence: 8 } }), sourceId);
    db.exec('UPDATE world_state SET commit_sequence=52');
    for (const [params, location] of [[resume, 'atSourceSequence'], [legacy, 'atWatermark']] as const) {
      expect(() => read(params)).toThrow(expect.objectContaining({
        error: { code: 'WRITE_CONFLICT', correlationId: 'chunks', location, retry: 'reconcileFirst' },
      }));
    }
    expect(read({}).rounds[0]?.latestProgress?.[0]?.body).toBe('done');
  } finally { db.close(); }
});
