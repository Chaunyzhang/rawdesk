import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ConversationSnapshot, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import type { ArtifactChunk, ArtifactVersion, AssignmentView, WorkerList, Worktree } from '@rawdesk/contracts/work';
import { expect, it } from 'vitest';
import { startSliceSupervisor } from './slice-harness.js';

const { loadWorldPresetDirectory } = await import(new URL('../../../../packages/domains/organization/src/preset.ts', import.meta.url).href);

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', ['-C', cwd, ...args], { timeout: 10_000 });
  return stdout.trim();
}

function asRoleMember(role: RoleAddress) {
  const { roleId, ...rest } = role;
  return { ...rest, kind: 'role' as const, subjectId: roleId };
}

it('runs zero-node exits 1-4 and 8 cleanly with real worktree/artifact digests, group routing, races, and zero transport residue across reopen', async () => {
  const h = await startSliceSupervisor({
    tag: 'znode',
    vendorEnv: { RAWDESK_FINISH_GATE: '1' },
    finalAnswerOnMail: true,
  });
  // Allow turns to finish immediately until Exit 2 holds analyst's d-msg-1 turn explicitly.
  const gateFile = join(h.officeDir, 'finish-replay');
  writeFileSync(gateFile, '');

  const repoDir = join(h.officeDir, 'workrepo');
  const wtDir = join(h.officeDir, 'wt-1');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  await git(repoDir, 'init');
  await git(repoDir, 'config', 'user.email', 'znode@example.com');
  await git(repoDir, 'config', 'user.name', 'ZeroNode');
  writeFileSync(join(repoDir, 'README.md'), '# Zero-Node Repo\n');
  await git(repoDir, 'add', 'README.md');
  await git(repoDir, 'commit', '-m', 'init');
  const baseRevision = await git(repoDir, 'rev-parse', 'HEAD');
  const repoRef = { ownerDeviceId: h.instance.deviceId, rootId: 'office', relativePath: 'workrepo' };
  const wtRef = { ownerDeviceId: h.instance.deviceId, rootId: 'office', relativePath: 'wt-1' };

  try {
    // Exit 1: Verify company preset has rawOverlay whereas pure minimal zero-node preset has ZERO rawOverlay, 0 nodes, 0 business rows, empty relations.
    const companyManifest = loadWorldPresetDirectory(join(h.repo, 'presets'), 'default');
    const minimalManifest = loadWorldPresetDirectory(h.zeroPresets, 'default');
    expect(companyManifest.rawOverlay).toBeTruthy();
    expect(minimalManifest.rawOverlay).toBeUndefined();
    expect(minimalManifest.nodes).toEqual([]);
    expect(minimalManifest.roles).toEqual([]);
    expect(minimalManifest.relations).toEqual([]);

    const created = await h.cmd<{
      world: WorldAddress;
      roles: { address: RoleAddress; displayName: string; provenance?: Record<string, unknown> }[];
      structure: { objects: { subject: { kind: string; id: string }; values?: { relations?: unknown[] }; provenance?: Record<string, unknown> }[] };
    }>('organization.create', h.instance, { presetId: 'default', workspace: h.workspace });
    const world = created.result.world;
    const raw = created.result.roles.find(r => r.displayName === 'RAW')!.address;
    expect(raw.roleId).toBe('raw');
    const rawObj = created.result.structure.objects.find(o => o.subject.kind === 'role' && o.subject.id === 'raw');
    expect(rawObj?.provenance?.rawOverlay).toBeUndefined();
    const worldObj = created.result.structure.objects.find(o => o.subject.kind === 'world');
    expect(worldObj?.values?.relations ?? []).toEqual([]);
    expect(created.result.structure.objects.filter(o => o.subject.kind === 'node' || o.subject.kind === 'business')).toEqual([]);
    {
      const db = h.openReadDb(world.worldId);
      try {
        expect(Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain IN ('organization.node','organization.business','privacy.grant')").get() as { n: number }).n)).toBe(0);
      } finally { db.close(); }
    }

    // Exit 1 cont.: Read initial RAW default settings, edit default prompt via reviseSettings; archiving raw fails; legacy 'ceo' address invalid.
    const initialRawRev = await h.query<{ state: { settings?: { prompt?: string }; values?: { responsibility?: string } } }>(
      'revisions.read', world, { subject: { kind: 'role', id: 'raw' }, version: 1 });
    expect(initialRawRev.state.values?.responsibility).toBeTruthy();
    const revisedRaw = await h.cmd<{ version: number }>('organization.reviseSettings', world, {
      subject: { kind: 'role', id: 'raw' },
      settings: { prompt: '零节点管家定制提示词', businessRules: '仅在零节点世界核对事实。' },
    }, 1);
    expect(revisedRaw.result.version).toBe(2);
    const archiveRaw = await h.tryCmd('organization.archive', world, { subject: { kind: 'role', id: 'raw' } }, 2);
    expect(archiveRaw).toMatchObject({ status: 'failed', error: { code: expect.any(String) } });
    const ceoSend = await h.tryCmd('conversation.send', world, {
      scope: 'world', worldId: world.worldId, conversationId: 'desk/ceo',
      recipients: [{ ...world, roleId: 'ceo' }], mentions: [], messageId: 'bad-ceo', body: '无效地址', workspace: h.workspace,
    });
    expect(ceoSend).toMatchObject({ status: 'failed' });

    // Create 2 ordinary world-scope roles (analyst, observer) & register account + test missing-account reminder clear on selectAgent.
    const scope = { scope: 'world' as const, worldId: world.worldId };
    await h.cmd('organization.create', world, { kind: 'role', id: 'analyst', displayName: 'Analyst', executionScope: scope }, 0);
    await h.cmd('organization.create', world, { kind: 'role', id: 'observer', displayName: 'Observer', executionScope: scope }, 0);
    const analyst: RoleAddress = { ...world, roleId: 'analyst' };
    const observer: RoleAddress = { ...world, roleId: 'observer' };
    await h.cmd('occupancy.registerAccount', world, { execution: h.instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription' });

    const bootRawCmd = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'boot-raw',
      body: '先查零节点世界清单', workspace: h.workspace,
    }, undefined, bootRawCmd);
    await h.until(async () => {
      const beforeRemind = await h.query<SystemMessagePage>('system.messages', world, {});
      expect(beforeRemind.messages.some(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"raw"') && m.state === 'active')).toBe(true);
    });

    for (const r of [raw, analyst, observer]) {
      await h.cmd('occupancy.selectAgent', r, { scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: h.instance }, model: 'fixture-model' }, 0);
    }
    const afterRemind = await h.query<SystemMessagePage>('system.messages', world, {});
    expect(afterRemind.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"raw"'))?.state).toBe('cleared');

    // Wait for boot-raw turn + get Role tokens for raw & analyst.
    await h.until(() => expect(h.vendorRounds().some((r: { body: { inputs: { messageId?: string }[] } }) =>
      r.body.inputs.some(i => i.messageId === 'boot-raw'))).toBe(true));
    const tokenOf = (roleId: string) => h.until(() => {
      const found = [...h.hosts.values()].find(item => item.seat.role.roleId === roleId);
      expect(found?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return found!.environment.RAWDESK_SESSION_TOKEN!;
    });
    const rawToken = await tokenOf('raw');

    // Open direct chat to wake analyst once so analyst has a live Role token before Exit 2 group chat.
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/analyst', recipients: [analyst], mentions: [analyst], messageId: 'boot-analyst',
      body: '初始化分析员', workspace: h.workspace,
    });
    const analystToken = await tokenOf('analyst');

    // Exit 2: 3-role group mentioning ONLY raw (observer stays unwoken); then a direct msg to analyst whose round is held open while
    // analyst posts to group/team. The round's final reply goes only to owner/analyst, the post only to the group, with no loopback.
    await h.cmd('conversation.open', world, {
      conversationId: 'group/team', members: [raw, analyst, observer].map(asRoleMember),
    });
    await h.cli(['conversation', 'send'], world, {
      kind: 'post', conversationId: 'group/team', messageId: 'g-msg-1', body: '三岗群内只点名 RAW 核对', mentions: [raw],
    }, { token: analystToken, role: analyst });
    await h.until(() => expect(h.vendorRounds().some((r: { body: { self: { roleId: string }; inputs: { messageId?: string }[] } }) =>
      r.body.self.roleId === 'raw' && r.body.inputs.some(i => i.messageId === 'g-msg-1'))).toBe(true));
    expect(h.vendorRounds().filter((r: { body: { self: { roleId: string } } }) => r.body.self.roleId === 'observer')).toEqual([]);

    // Hold analyst's d-msg-1 round at the vendor (finish-replay gate) and post g-msg-reply to the group from INSIDE that live round.
    const analystRounds = () => h.vendorRounds().filter((r: { body: { self: { roleId: string } } }) => r.body.self.roleId === 'analyst');
    const analystRoundsBefore = analystRounds().length;
    rmSync(gateFile, { force: true });
    await h.cli(['conversation', 'send'], world, {
      ...scope, conversationId: 'direct/' + JSON.stringify([analyst.roleId, raw.roleId].sort()),
      recipients: [analyst], mentions: [analyst], messageId: 'd-msg-1', body: '请同轮给群发进展，结果直接回给老板', workspace: h.workspace,
    }, { token: rawToken, role: raw });
    const analystPid = await h.until(() => {
      const input = analystRounds().find((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs.some(i => i.messageId === 'd-msg-1'));
      expect(input).toBeDefined();
      return (input as { pid: number }).pid;
    });
    const heldAttemptId = await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const intents = (db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent'").all() as { value_json: string }[])
          .map(r => JSON.parse(r.value_json) as { intentId: string; round: { attemptId: string; role: RoleAddress }; messageIds: string[] });
        const intent = intents.find(i => i.round.role.roleId === 'analyst' && i.messageIds.includes('d-msg-1'));
        expect(intent).toBeDefined();
        const attempt = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(intent!.round.attemptId) as
          { value_json: string } | undefined;
        expect(JSON.parse(attempt!.value_json)).toMatchObject({ state: 'inRound' });
        expect(JSON.parse(attempt!.value_json).terminalSourceId).toBeUndefined();
        return intent!.round.attemptId;
      } finally { db.close(); }
    });
    type RoundLog = { rounds: { round: { attemptId: string }; items: { messageId?: string; body?: string; activity?: { kind: string } }[] }[] };
    const heldRound = async () => (await h.query<RoundLog>('conversation.readRounds', analyst, {})).rounds.find(r => r.round.attemptId === heldAttemptId)!.items;
    await h.cli(['conversation', 'send'], world, {
      kind: 'post', conversationId: 'group/team', messageId: 'g-msg-reply', body: '乙同轮显式群内同步：已核对完成', mentions: [raw],
    }, { token: analystToken, role: analyst });
    // #26: a role cannot write into its owner conversation; the round's own reply is the only way to talk to the owner.
    const ownerSend = await h.tryCli(['conversation', 'send'], world, {
      ...scope, conversationId: 'owner/' + analyst.roleId, recipients: [], messageId: 'rep-owner-1',
      body: '乙同轮向老板显式汇报', workspace: h.workspace,
    }, { token: analystToken, role: analyst });
    expect(ownerSend.ok).toBe(false);
    expect(ownerSend.ok ? '' : ownerSend.stdout + ownerSend.stderr).toMatch(/INVALID_ARGUMENT[\s\S]*params\.recipients|params\.recipients[\s\S]*INVALID_ARGUMENT/);
    {
      const db = h.openReadDb(world.worldId);
      try {
        const attempt = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(heldAttemptId) as { value_json: string };
        expect(JSON.parse(attempt.value_json)).toMatchObject({ state: 'inRound' });
        expect(JSON.parse(attempt.value_json).terminalSourceId).toBeUndefined();
      } finally { db.close(); }
    }
    // Vendor-side proof of the hold: the analyst's vendor process has not completed the d-msg-1 turn after both sends.
    expect(h.openVendorTurns(analystPid)).toBe(1);
    expect((await heldRound()).some(i => i.activity?.kind === 'terminal')).toBe(false);
    writeFileSync(gateFile, '');
    await h.until(() => expect(h.openVendorTurns(analystPid)).toBe(0));
    await h.until(() => expect(h.vendorRounds().some((r: { body: { self: { roleId: string }; inputs: { messageId?: string }[] } }) =>
      r.body.self.roleId === 'raw' && r.body.inputs.some(i => i.messageId === 'g-msg-reply'))).toBe(true));
    type Entry = ConversationSnapshot['entries'][number];
    const isHeldReply = (e: Entry) => e.kind === 'roundReply' && e.value.round?.attemptId === heldAttemptId;
    const isMessage = (id: string) => (e: Entry) => e.kind === 'message' && e.value.messageId === id;
    await h.until(async () => {
      const ownerAnalystChat = await h.query<ConversationSnapshot>('conversation.read', analyst, { conversationId: 'owner/analyst' });
      expect(ownerAnalystChat.entries.filter(isHeldReply).map(e => (e.value as { body: string; conversationId: string })))
        .toEqual([expect.objectContaining({ body: 'reviewed', conversationId: 'owner/analyst' })]);
      expect(ownerAnalystChat.entries.some(isMessage('g-msg-reply'))).toBe(false);
      expect(ownerAnalystChat.entries.some(isMessage('rep-owner-1'))).toBe(false);
    });
    // The group post was made inside the held round: it is recorded in that round before the round's terminal.
    const heldItems = await heldRound();
    const postAt = heldItems.findIndex(i => i.messageId === 'g-msg-reply');
    const terminalAt = heldItems.findIndex(i => i.activity?.kind === 'terminal');
    expect(postAt).toBeGreaterThanOrEqual(0);
    expect(terminalAt).toBeGreaterThan(postAt);
    const teamChat = await h.query<ConversationSnapshot>('conversation.read', raw, { conversationId: 'group/team' });
    expect(teamChat.entries.filter(isMessage('g-msg-reply'))).toHaveLength(1);
    expect(teamChat.entries.some(isHeldReply)).toBe(false);
    expect(teamChat.entries.some(e => e.kind === 'roundReply')).toBe(false);
    // No loopback: analyst's own group post does not wake analyst again; only the single held round ran.
    expect(analystRounds().length).toBe(analystRoundsBefore + 1);

    // Finally wake observer explicitly -> observer's FIRST wake, and observer still reads g-msg-1!
    await h.cli(['conversation', 'send'], world, {
      ...scope, conversationId: 'desk/observer', recipients: [observer], mentions: [observer], messageId: 'd-obs-wake',
      body: '唤醒旁听岗查看群消息', workspace: h.workspace,
    }, { token: rawToken, role: raw });
    const observerToken = await tokenOf('observer');
    await h.until(() => expect(h.vendorRounds().some((r: { body: { self: { roleId: string }; inputs: { messageId?: string }[] } }) =>
      r.body.self.roleId === 'observer' && r.body.inputs.some(i => i.messageId === 'd-obs-wake'))).toBe(true));
    const obsTeamChat = await h.cli<ConversationSnapshot>(['conversation', 'read'], observer, { conversationId: 'group/team' },
      { token: observerToken, role: observer });
    expect(obsTeamChat.entries.some(e => e.kind === 'message' && e.value.messageId === 'g-msg-1')).toBe(true);

    // Exit 3: Open-offer claim race (1 applied + 1 WRITE_CONFLICT), directed offer + transfer, temp worker + third-role close!
    const openOffer = await h.cli<{ result: AssignmentView }>(['assignments', 'dispatch'], raw, {
      ...scope, conversationId: 'group/team', messageId: 'z-open-1', body: '公开招领：零节点对账', workspace: h.workspace,
    }, { token: rawToken, role: raw });
    const openId = openOffer.result.assignment.assignmentId;
    const [claimA, claimO] = await Promise.all([
      h.tryCli(['assignments', 'claim'], analyst, { assignmentId: openId }, { token: analystToken, role: analyst, expectedVersion: 1 }),
      h.tryCli(['assignments', 'claim'], observer, { assignmentId: openId }, { token: observerToken, role: observer, expectedVersion: 1 }),
    ]);
    const wins = [claimA, claimO].filter(c => c.ok && (c.value as { status: string }).status === 'applied');
    const conflicts = [claimA, claimO].filter(c => c.ok
      ? (c.value as { status?: string; error?: { code?: string } })?.error?.code === 'WRITE_CONFLICT'
      : c.stderr.includes('WRITE_CONFLICT') || c.stdout.includes('WRITE_CONFLICT'));
    expect(wins).toHaveLength(1);
    expect(conflicts).toHaveLength(1);

    const directed = await h.cli<{ result: AssignmentView }>(['assignments', 'dispatch'], raw, {
      offeredTo: analyst, messageId: 'z-dir-1', body: '定向派单后转交', workspace: h.workspace,
    }, { token: rawToken, role: raw });
    const dirId = directed.result.assignment.assignmentId;
    await h.cli(['assignments', 'transfer'], raw, {
      actionId: randomUUID(), assignmentId: dirId, stateVersion: 1, toRole: observer, reason: '转交观察岗实施交付',
    }, { token: rawToken, role: raw });
    const dirViewAfterTransfer = await h.query<AssignmentView>('assignments.read', world, { assignmentId: dirId });
    expect(dirViewAfterTransfer.state).toMatchObject({ status: 'claimed', assignee: observer, version: 2 });
    expect(dirViewAfterTransfer.actions?.some(a => a.kind === 'transfer')).toBe(true);

    const spawned = await h.cli<{ result: { role: RoleAddress } }>(['organization', 'spawn-worker'], analyst, {
      presetRoleKey: analyst.roleId, displayName: 'TempWorker',
    }, { token: analystToken, role: analyst });
    const tempRole = spawned.result.role;
    const closedByThird = await h.cli<{ status: string }>(['occupancy', 'close'], tempRole, { occupancyGeneration: 1 },
      { token: observerToken, role: observer, expectedVersion: 1 });
    expect(closedByThird.status).toBe('applied');
    const workers = await h.query<WorkerList>('organization.listWorkers', world, {});
    expect(workers.workers.find(w => w.worker.role.roleId === tempRole.roleId)).toMatchObject({
      worker: { initiatorRole: analyst, archived: true },
    });

    // Exit 4: Transfer already placed dirId in claimed status for observer; observer creates real git worktree, commits & registers artifact v1, delivers, RAW pauses -> rework -> v2 + replay!
    const wt = await h.cli<{ result: Worktree }>(['workspaces', 'create-worktree'], observer, {
      repository: repoRef, checkout: wtRef, baseRevision, assignmentId: dirId,
    }, { token: observerToken, role: observer });
    const worktreeId = wt.result.worktreeId;

    const v1Content = '零节点实测交付物 v1\n';
    writeFileSync(join(wtDir, 'deliverable.md'), v1Content);
    await git(wtDir, 'add', 'deliverable.md');
    await git(wtDir, 'commit', '-m', 'v1');
    const commitV1 = await git(wtDir, 'rev-parse', 'HEAD');
    const artV1 = await h.cli<{ result: ArtifactVersion }>(['artifacts', 'register'], observer, {
      assignmentId: dirId, worktreeId, artifactId: 'z-deliverable',
      file: { ownerDeviceId: h.instance.deviceId, rootId: 'office', relativePath: 'wt-1/deliverable.md' },
      commit: commitV1, tests: [{ command: 'pnpm test:unit', result: 'pass' }],
    }, { token: observerToken, role: observer });
    expect(artV1.result.ref.version).toBe(1);
    expect(artV1.result.ref.digest).toBe(createHash('sha256').update(v1Content).digest('hex'));

    await h.cli(['assignments', 'deliver'], observer, {
      assignmentId: dirId, messageId: 'z-del-1', body: '初版产物交付', artifacts: [artV1.result.ref],
    }, { token: observerToken, role: observer });

    // Return for rework + pause/resume check.
    await h.cli(['assignments', 'return-for-rework'], raw, {
      assignmentId: dirId, messageId: 'z-rework-1', body: '补充最终摘要与核对数据',
    }, { token: rawToken, role: raw, expectedVersion: 2 });
    const paused = await h.cli<{ result: { version: number; paused: boolean } }>(['occupancy', 'pause'], raw, {},
      { token: rawToken, role: raw, expectedVersion: 0 });
    expect(paused.result.paused).toBe(true);

    const v2Content = '零节点最终定稿 v2\n';
    writeFileSync(join(wtDir, 'deliverable.md'), v2Content);
    await git(wtDir, 'commit', '-am', 'v2');
    const commitV2 = await git(wtDir, 'rev-parse', 'HEAD');
    const artV2 = await h.cli<{ result: ArtifactVersion }>(['artifacts', 'register'], observer, {
      assignmentId: dirId, worktreeId, artifactId: 'z-deliverable',
      file: { ownerDeviceId: h.instance.deviceId, rootId: 'office', relativePath: 'wt-1/deliverable.md' },
      commit: commitV2, tests: [{ command: 'pnpm test:unit', result: 'pass' }],
    }, { token: observerToken, role: observer });
    expect(artV2.result.ref.version).toBe(2);
    const expectedV2Digest = createHash('sha256').update(v2Content).digest('hex');
    expect(artV2.result.ref.digest).toBe(expectedV2Digest);

    const cmdDelV2 = randomUUID();
    const delV2 = await h.cli(['assignments', 'deliver'], observer, {
      assignmentId: dirId, messageId: 'z-del-2', body: '最终定稿交付', artifacts: [artV2.result.ref],
    }, { token: observerToken, role: observer, commandId: cmdDelV2 });
    const delV2Replay = await h.cli(['assignments', 'deliver'], observer, {
      assignmentId: dirId, messageId: 'z-del-2', body: '最终定稿交付', artifacts: [artV2.result.ref],
    }, { token: observerToken, role: observer, commandId: cmdDelV2 });
    expect(delV2Replay).toEqual(delV2);

    // While paused, z-del-2 waits in mailbox; resume RAW so all deliveries consume & delete!
    await h.cli(['occupancy', 'resume'], raw, {}, { token: rawToken, role: raw, expectedVersion: paused.result.version });

    // Exit 8: Wait until EVERY consumed message across the entire DB has 0 transport residue!
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.roundDelivery'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='execution.mailInput'")).toBe(0);
      } finally { db.close(); }
    });
    expect(h.holderErrors).toEqual([]);

    // Reopen Engine 2 cleanly and verify persistence of revised RAW prompt, delivery status, assignment + artifact bytes & digests!
    await h.restartEngine();
    const revisedAfter = await h.query<{ state: { settings: { prompt: string } } }>('revisions.read', world, {
      subject: { kind: 'role', id: 'raw' }, version: 2,
    });
    expect(revisedAfter.state.settings.prompt).toBe('零节点管家定制提示词');

    const statusBoot = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: bootRawCmd });
    expect(statusBoot.processed).toMatchObject([{ messageId: 'boot-raw' }]);
    expect('roles' in statusBoot.processed[0]!).toBe(false);
    expect(statusBoot.messages).toEqual([]);

    const assignAfter = await h.query<AssignmentView>('assignments.read', world, { assignmentId: dirId });
    expect(assignAfter.worktrees.map(w => w.worktreeId)).toContain(worktreeId);
    expect(assignAfter.deliveries.map(d => d.artifacts[0]?.ref.digest)).toEqual([artV1.result.ref.digest, expectedV2Digest]);

    const chunk = await h.query<ArtifactChunk>('artifacts.read', world, { ref: artV2.result.ref });
    expect(chunk.complete).toBe(true);
    expect(chunk.artifact.ref.digest).toBe(expectedV2Digest);
    expect(Buffer.from(chunk.bytesBase64, 'base64').toString('utf8')).toBe(v2Content);
    expect(readFileSync(join(wtDir, 'deliverable.md'), 'utf8')).toBe(v2Content);
  } catch (error) {
    h.recordFailure(error);
  } finally {
    await h.dispose();
  }
}, 28_000);
