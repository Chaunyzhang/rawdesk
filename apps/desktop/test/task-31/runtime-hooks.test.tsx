import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import type { Receipt } from '@rawdesk/contracts/base';
import type { BuildRef, UpdateStatus as Status } from '@rawdesk/contracts/update';
import type { RuntimeView } from '../../src/main/runtime-route.js';
import { Rollback } from '../../src/renderer/runtime/Rollback.js';
import { UpdateStatus, type RuntimeApi } from '../../src/renderer/runtime/UpdateStatus.js';

// The desktop tests run without a DOM. These hooks keep state by call order across calls of one
// component, and run an effect whenever its dependencies change, as React does after a commit.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], index: 0, effects: [] as (() => void)[] }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = <T,>(create: () => T): [T, number] => {
    const at = hooks.index++;
    if (!(at in hooks.slots)) hooks.slots[at] = create();
    return [hooks.slots[at] as T, at];
  };
  const changed = (at: number, deps: unknown[]) => {
    const previous = hooks.slots[at] as { deps: unknown[] } | undefined;
    return !previous || deps.some((dep, index) => dep !== previous.deps[index]);
  };
  return {
    ...actual,
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[0],
    useState: (initial: unknown) => {
      const [state, at] = slot(() => ({ value: initial }));
      return [state.value, (next: unknown) => {
        (hooks.slots[at] as { value: unknown }).value = typeof next === 'function' ? (next as (v: unknown) => unknown)(state.value) : next;
      }];
    },
    useCallback: (run: unknown, deps: unknown[]) => {
      const at = hooks.index++;
      if (changed(at, deps)) hooks.slots[at] = { deps, run };
      return (hooks.slots[at] as { run: unknown }).run;
    },
    useEffect: (run: () => void, deps: unknown[]) => {
      const at = hooks.index++;
      if (changed(at, deps)) {
        hooks.slots[at] = { deps };
        hooks.effects.push(run);
      }
    },
  };
});

function render<P>(component: (props: P) => ReactNode, props: P): ReactNode {
  hooks.index = 0;
  hooks.effects = [];
  const output = component(props);
  for (const effect of hooks.effects) effect();
  return output;
}

function buttons(node: ReactNode): ReactElement<{ onClick: () => void; children: ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; action?: ReactNode }>(node)) return [];
  const inner = [...buttons(node.props.children), ...buttons(node.props.action)];
  return node.type === 'button' ? [node as ReactElement<{ onClick: () => void; children: ReactNode }>, ...inner] : inner;
}

const instance = { deviceId: 'mac-1', instanceId: 'prod' };
const company = { ...instance, worldId: 'company-1' };
const oldBuild: BuildRef = { buildId: 'b1', artifactDigest: 'a1'.repeat(32) };
const newBuild: BuildRef = { buildId: 'b2', artifactDigest: 'b2'.repeat(32) };
const writer = { world: company, build: newBuild, engineLaunchId: 'launch-2', writerEpoch: 2 };
const activated: Status = {
  instance, updateId: 'update-1', stage: 'activated',
  selection: { updateId: 'update-1', writer, previousHealthyBuild: oldBuild },
  activation: { updateId: 'update-1', writer, commitSequence: 41 },
};

it('uses a carried rollback that arrives after the button mounted', async () => {
  hooks.slots = [];
  const sent: string[] = [];
  const api = {
    rollback: async (commandId: string) => {
      sent.push(commandId);
      return { commandId, status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: commandId } } as Receipt<Status>;
    },
  };
  const props = { api, status: activated, locale: 'zh' as const, onApplied: () => {} };
  // Mounted before RuntimeApi.resume() answered.
  render(Rollback, { ...props, pending: undefined });
  const carried = { commandId: 'rollback-1', params: { updateId: 'update-1' } };
  const [button] = buttons(render(Rollback, { ...props, pending: carried }));
  button!.props.onClick();
  await vi.waitFor(() => expect(sent).toEqual(['rollback-1']));
});

it('keeps the newest status when an older read answers later', async () => {
  hooks.slots = [];
  const answers: ((view: RuntimeView) => void)[] = [];
  const api = { status: () => new Promise<RuntimeView>(resolve => answers.push(resolve)) } as unknown as RuntimeApi;
  const view = (stage: Status['stage']): RuntimeView => ({ status: { ok: true, value: { ...activated, stage } } });

  render(UpdateStatus, { api, locale: 'zh' });
  expect(answers).toHaveLength(1);
  // Still loading, so this render has no buttons yet. The first read answers, then a reread starts.
  answers[0]!(view('selected'));
  await Promise.resolve();
  const [reread] = buttons(render(UpdateStatus, { api, locale: 'zh' }));
  reread!.props.onClick();
  expect(answers).toHaveLength(2);
  const [again] = buttons(render(UpdateStatus, { api, locale: 'zh' }));
  again!.props.onClick();
  answers[2]!(view('healthy'));
  answers[1]!(view('observing'));
  await Promise.resolve();
  // The view state is the component's first hook.
  expect((hooks.slots[0] as { value: RuntimeView }).value.status).toMatchObject({ ok: true, value: { stage: 'healthy' } });
});
