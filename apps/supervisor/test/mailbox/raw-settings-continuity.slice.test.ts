import { type RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { BUILTIN_RAW_EMPTY_WORLD_PROMPT, BUILTIN_RAW_ROLE_ID } from '../../../../packages/domains/organization/src/world.js';
import { argValue, isAlive, withRealStack } from '../support/settings-resume-harness.js';
import { expect, it } from 'vitest';

const macTest = it.runIf(process.platform === 'darwin');

macTest('keeps RAW session, promptDigest, empty-world prompt, CLI flags, token retirement, and per-round billing across org creation and engine restart', async () => {
  await withRealStack(['claude'], async f => {
    const raw: RoleAddress = { ...f.world, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.world.worldId };
    expect(await f.cmd('occupancy.selectAgent', raw, {
      agent: { execution: f.local, driverId: 'claude' }, loginRef: f.accounts.claude, scope: worldScope, occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied' });

    const sendMail = async (id: string) => {
      expect(await f.cmd('conversation.send', f.world, {
        ...worldScope, workspace: f.office, recipients: [raw], mentions: [raw],
        messageId: id, conversationId: 'owner/raw', body: id,
      })).toMatchObject({ status: 'received' });
    };
    const readRawRounds = async () => ((await f.query('conversation.readRounds', raw, {})) as { rounds: any[] }).rounds;
    const readCurrentInput = (attemptId: string) => {
      const row = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.submittedSettings' AND id=?").get(attemptId) as { value_json: string } | undefined;
      return row && JSON.parse(row.value_json);
    };

    // Round 1: empty world (no organization yet).
    await sendMail('raw-empty-r1');
    const r1 = await f.waitUntil('RAW empty-world round 1 terminal', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(1);
      expect(rounds[0].terminalSourceId).toBeTruthy();
      return rounds[0];
    });
    const sid1 = r1.round.sessionId;
    const vr1 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json));
    const sub1 = readCurrentInput(r1.round.attemptId);
    expect(sub1.promptDigest).toBeTruthy();
    const launch1 = f.launches('claude')[0]!;
    expect(argValue(launch1.argv, '--session-id')).toBe(vr1.vendorSessionId);
    expect(argValue(launch1.argv, '--system-prompt-snapshot')).toBe('off');
    const init1 = f.frames('claude').find(m => m.kind === 'initialize' && m.pid === launch1.pid)!;
    expect(String(init1.appendSystemPrompt)).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);

    // Apply org with a relation pointing to RAW -> Round 2 stays on warm PID 1 with identical promptDigest.
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'raw-org-1', steps: companyLikeApplySteps({ includeRawLink: true }),
    })).toMatchObject({ status: 'applied' });

    await sendMail('raw-with-org-r2');
    const r2 = await f.waitUntil('RAW round 2 terminal after org apply', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(2);
      const second = rounds.find(r => r.round.attemptId !== r1.round.attemptId)!;
      expect(second.terminalSourceId).toBeTruthy();
      return second;
    });
    expect(r2.round.sessionId).toBe(sid1);
    expect(f.launches('claude')).toHaveLength(1);
    expect(readCurrentInput(r2.round.attemptId).promptDigest).toBe(sub1.promptDigest);
    const tree1LaunchId = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(r1.round.attemptId) as { value_json: string }).value_json)).tree.launchId as string;

    // Add a second business org + Leader relation to RAW, genuinely restart engine (empty idle Map), then run Round 3.
    expect(await f.cmd('organization.apply', f.world, {
      requestId: 'raw-org-2',
      steps: [
        { op: 'org', key: 'biz-org', displayName: 'SecondBiz' },
        { op: 'node', key: 'biz-node', org: { key: 'biz-org' }, displayName: 'BizNode', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: { key: 'biz-node' } },
        { op: 'role', key: 'biz-lead', org: { key: 'biz-org' }, displayName: 'BizLead', executionScope: { key: 'biz-node' }, responsibility: 'Handle new business.', prompt: 'Handle new business prompt.' },
        { op: 'link', org: { key: 'biz-org' }, kind: 'link', from: { id: 'raw' }, to: { key: 'biz-lead' }, responsibility: 'SecondOrgRawRelationShouldNotAppear' },
      ],
    })).toMatchObject({ status: 'applied' });

    await f.restartEngine();
    expect(isAlive(launch1.pid)).toBe(true);

    await sendMail('raw-after-restart-r3');
    const r3 = await f.waitUntil('RAW round 3 resumed after engine restart', async () => {
      const rounds = await readRawRounds();
      expect(rounds).toHaveLength(3);
      const third = rounds.find(r => r.round.attemptId !== r1.round.attemptId && r.round.attemptId !== r2.round.attemptId)!;
      expect(third.terminalSourceId).toBeTruthy();
      return third;
    });
    // Cold engine restart retired live tree1 via resume.sourceTree before spawning gen 2, and revoked old tree tokens.
    expect(isAlive(launch1.pid)).toBe(false);
    const activeOldTokens = f.db.prepare("SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.tree.launchId'=? AND value_json->>'$.revoked'=0").all(tree1LaunchId);
    expect(activeOldTokens).toHaveLength(0);

    expect(r3.round.sessionId).toBe(sid1);
    const vr3 = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.vendorRound' AND id=?").get(r3.round.attemptId) as { value_json: string }).value_json));
    expect(vr3.vendorSessionId).toBe(vr1.vendorSessionId);
    expect(vr3.vendorConnectionGeneration).toBe(2);
    expect(readCurrentInput(r3.round.attemptId).promptDigest).toBe(sub1.promptDigest);

    const launch2 = f.launches('claude')[1]!;
    expect(launch2.pid).not.toBe(launch1.pid);
    expect(argValue(launch2.argv, '--resume')).toBe(vr1.vendorSessionId);
    expect(argValue(launch2.argv, '--session-id')).toBeUndefined();
    expect(argValue(launch2.argv, '--system-prompt-snapshot')).toBe('off');
    const init2 = f.frames('claude').find(m => m.kind === 'initialize' && m.pid === launch2.pid)!;
    const append3 = String(init2.appendSystemPrompt ?? '');
    expect(append3).toContain(BUILTIN_RAW_EMPTY_WORLD_PROMPT);
    expect(append3).not.toContain('世界统筹协作衔接');
    expect(append3).not.toContain('SecondOrgRawRelationShouldNotAppear');

    // Gen-2 resumed round receives cumulative transcript modelUsage=33/9/6/15 (3 rounds * 11/3/2/5)
    // and must bill ONLY single-turn assistantUsage (11/3/2/5), never double-billing prior rounds.
    const usages3 = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?").all('round/' + r3.round.attemptId) as { value_json: string }[];
    expect(usages3).toHaveLength(1);
    expect(JSON.parse(usages3[0]!.value_json)).toMatchObject({ reading: { tokens: { input: 11, cacheRead: 3, cacheCreation: 2, output: 5 } } });
  });
}, 20_000);
