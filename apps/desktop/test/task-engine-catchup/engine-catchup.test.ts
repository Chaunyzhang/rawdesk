import { expect, it } from 'vitest';
import type { OrganizationObject } from '@rawdesk/contracts/base';
import { item, message, roundRef, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { businessSettingsView, chatView, rolePanelView } from '../../src/ui/features/desk/view.js';

// 桌面端跟上开源仓新引擎（2026-12-09）：处理完的话只在 processed 里、Agent 和模型存在岗位选的 Agent 上、业务规则在业务上
const base = worlds.typical;
const roleId = base.chat.roleId;
const conversationId = `owner/${roleId}`;

it('draws a processed message in the round it was delivered into, though the engine dropped its delivery', () => {
  const ref = roundRef(roleId, 71);
  const asked = message('m-done', conversationId, '图片里写的是什么字？', roleId);
  const w: World = {
    ...base,
    chat: {
      ...base.chat,
      conversation: { ...base.chat.conversation, messages: [asked] },
      deliveries: {
        ...base.chat.deliveries,
        messages: [],
        processed: [{ messageId: 'm-done', conversationId, completedPosition: { commitSequence: 9_000, ordinal: 0 } }],
      },
      rounds: {
        ...base.chat.rounds,
        rounds: [{
          round: ref,
          state: 'released',
          unavailable: [],
          items: [
            item(ref, 0, 'intervention', JSON.stringify({ state: 'vendorAccepted', messageId: 'm-done' })),
            item(ref, 1, 'speech', 'MANGO-417', { speechSource: 'reply' }),
          ],
        }],
      },
    },
  };
  const view = chatView(w);
  const round = view.rounds.find((r) => r.id === ref.roundId)!;
  expect(round.segments.flatMap((s) => s.asks.map((a) => a.text))).toEqual(['图片里写的是什么字？']);
  // 只画一次，不再排到最后
  expect(view.queued.map((a) => a.id)).not.toContain('m-done');
});

it('reads the model, effort and Agent from the role selected Agent, not from role settings', () => {
  const objects = base.organization.worlds[0]!.structure!.objects;
  const id = objects.find((o) => o.subject.kind === 'role' && !base.workers.workers.some((x) => x.worker.role.roleId === o.subject.id))!.subject.id;
  const seats = new Map(base.seats);
  seats.set(id, { bindingVersion: 3, occupancyGeneration: 1, scope: { scope: 'world', worldId: 'company-1' }, driverId: 'agy', model: 'gemini-3-pro', reasoningEffort: 'high' });
  const w: World = { ...base, seats, chat: { ...base.chat, roleId: id } };
  expect(chatView(w).model).toEqual({ harness: 'agy', model: 'gemini-3-pro', effort: 'high' });
  expect(rolePanelView(w, id).agent).toMatchObject({ driverId: 'agy', model: 'gemini-3-pro', reasoningEffort: 'high' });
  // 还没连接 Agent 的岗位没有 agent
  seats.delete(id);
  expect(rolePanelView({ ...w, seats }, id).agent).toBeUndefined();
});

it('reads business rules from the business itself', () => {
  const structure = base.organization.worlds[0]!.structure!;
  const node = structure.objects.find((o) => o.subject.kind === 'node')!;
  const ruled: OrganizationObject = { ...node, settings: { rules: '对外报价先给 Leader 看' }, settingsVersion: 4 };
  const w: World = {
    ...base,
    organization: { worlds: [{ ...base.organization.worlds[0]!, structure: { ...structure, objects: structure.objects.map((o) => (o === node ? ruled : o)) } }] },
  };
  const view = businessSettingsView(w, node.subject.id);
  expect(view.rules).toBe('对外报价先给 Leader 看');
  expect(view.settingsVersion).toBe(4);
  expect(businessSettingsView(base, node.subject.id).rules).toBe('');
});
