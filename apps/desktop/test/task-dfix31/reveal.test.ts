import { afterEach, expect, it, vi } from 'vitest';

// 轻量忠实的 React Hook 运行器（按 React 顺序执行 render、render 期 setState 重跑、useLayoutEffect、useEffect 及依赖清理），
// 直接运行生产代码 ChatPage.tsx 导出的 useReveal，跨平台零墙钟等待。
type Cleanup = void | (() => void);
interface EffectSlot {
  kind: 'layout' | 'effect';
  deps: readonly unknown[] | undefined;
  fn: () => Cleanup;
  cleanup: Cleanup;
}

const runtime = vi.hoisted(() => {
  let slots: unknown[] = [];
  let cursor = 0;
  let dirty = false;
  let pendingLayout: { index: number; fn: () => Cleanup }[] = [];
  let pendingEffect: { index: number; fn: () => Cleanup }[] = [];

  const depsChanged = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };

  return {
    reset() {
      for (const s of slots) {
        if (s && typeof s === 'object' && 'cleanup' in s && typeof (s as EffectSlot).cleanup === 'function') {
          ((s as EffectSlot).cleanup as () => void)();
        }
      }
      slots = [];
      cursor = 0;
      dirty = false;
      pendingLayout = [];
      pendingEffect = [];
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const i = cursor++;
      if (i >= slots.length) {
        slots.push(typeof init === 'function' ? (init as () => T)() : init);
      }
      const set = (next: T | ((prev: T) => T)) => {
        const prev = slots[i] as T;
        const val = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, val)) {
          slots[i] = val;
          dirty = true;
        }
      };
      return [slots[i] as T, set];
    },
    useRef<T>(init: T): { current: T } {
      const i = cursor++;
      if (i >= slots.length) slots.push({ current: init });
      return slots[i] as { current: T };
    },
    registerEffect(kind: 'layout' | 'effect', fn: () => Cleanup, deps?: readonly unknown[]) {
      const i = cursor++;
      if (i >= slots.length) {
        slots.push({ kind, deps, fn, cleanup: undefined } satisfies EffectSlot);
        (kind === 'layout' ? pendingLayout : pendingEffect).push({ index: i, fn });
      } else {
        const slot = slots[i] as EffectSlot;
        if (depsChanged(slot.deps, deps)) {
          slot.deps = deps;
          slot.fn = fn;
          (kind === 'layout' ? pendingLayout : pendingEffect).push({ index: i, fn });
        }
      }
    },
    render<R>(fn: () => R): R {
      let result!: R;
      let passes = 0;
      do {
        dirty = false;
        cursor = 0;
        pendingLayout = [];
        pendingEffect = [];
        result = fn();
        passes++;
        if (passes > 20) throw new Error('Too many re-renders');
      } while (dirty);
      for (const item of [...pendingLayout, ...pendingEffect]) {
        const slot = slots[item.index] as EffectSlot;
        if (typeof slot.cleanup === 'function') slot.cleanup();
        slot.cleanup = item.fn();
      }
      return result;
    },
    isDirty: () => dirty,
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: runtime.useState,
    useRef: runtime.useRef,
    useLayoutEffect: (fn: () => Cleanup, deps?: readonly unknown[]) => runtime.registerEffect('layout', fn, deps),
    useEffect: (fn: () => Cleanup, deps?: readonly unknown[]) => runtime.registerEffect('effect', fn, deps),
  };
});

const { useReveal } = await import('../../src/ui/pages/ChatPage.js');

function setupRaf() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  let scheduled = 0;
  let cancelled = 0;
  const prevReq = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    scheduled++;
    const id = nextId++;
    queue.set(id, cb);
    return id;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number) => {
    if (queue.delete(id)) cancelled++;
  }) as typeof cancelAnimationFrame;

  return {
    step(render: () => string): string | undefined {
      const first = queue.entries().next();
      if (first.done) return undefined;
      const [id, cb] = first.value;
      queue.delete(id);
      cb(16);
      return runtime.isDirty() ? render() : undefined;
    },
    pending: () => queue.size,
    scheduled: () => scheduled,
    cancelled: () => cancelled,
    restore() {
      globalThis.requestAnimationFrame = prevReq;
      globalThis.cancelAnimationFrame = prevCancel;
    },
  };
}

let restoreRaf: (() => void) | undefined;
afterEach(() => {
  runtime.reset();
  restoreRaf?.();
  restoreRaf = undefined;
});

it('shrinks shown length when the same slot switches to a shorter draft and reveals subsequent growth smoothly', () => {
  const raf = setupRaf();
  restoreRaf = raf.restore;

  let text = '甲'.repeat(200);
  let live = true;
  const instant = false;
  const render = () => runtime.render(() => useReveal(text, live, instant));

  // 初次挂载在 200 字草稿上
  expect(render()).toHaveLength(200);

  // 同槽位换成更短的新段（6 字），再长到 40 字：shown 必须回缩到 6，然后逐帧平滑放出，不能整块蹦出 40 字
  text = '乙'.repeat(6);
  expect(render()).toHaveLength(6);

  text = '乙'.repeat(40);
  const rightAfterGrowth = render();
  expect(rightAfterGrowth).toHaveLength(6);

  const afterFrame1 = raf.step(render)!;
  expect(afterFrame1.length).toBeGreaterThan(6);
  expect(afterFrame1.length).toBeLessThan(40);
});

it('clamps target speed so large backlogs ramp up gently, decelerate promptly, and reset pace on catch-up', () => {
  const raf = setupRaf();
  restoreRaf = raf.restore;

  let text = '';
  const render = () => runtime.render(() => useReveal(text, true, false));
  expect(render()).toBe('');

  // 一下推来 1200 字积压
  text = '字'.repeat(1200);
  expect(render()).toHaveLength(0);

  const steps: { backlog: number; step: number }[] = [];
  let prevLen = 0;
  let guard = 0;
  while (raf.pending() > 0 && guard++ < 400) {
    const backlog = text.length - prevLen;
    const out = raf.step(render);
    if (out !== undefined) {
      steps.push({ backlog, step: out.length - prevLen });
      prevLen = out.length;
    }
  }
  expect(prevLen).toBe(1200);
  // 目标速度限幅到 [1, 8]：大积压第一帧应温和提速（<= 3 字），而不是因 target=100 直接顶满 8 字
  expect(steps[0]!.step).toBeLessThanOrEqual(3);
  // 每帧步长绝不超过 8
  expect(Math.max(...steps.map((s) => s.step))).toBeLessThanOrEqual(8);
  // 剩余积压降到 70~95 字区间时，限幅后的速度已开始减速（出现 < 8 字的帧），不会因速度冲到 80+ 迟迟不减速
  const decelWindow = steps.filter((s) => s.backlog >= 70 && s.backlog <= 95);
  expect(decelWindow.some((s) => s.step < 8)).toBe(true);

  // 追平后停顿再来 12 字短块：pace 已重置，第一帧温和起步（<= 2 字）
  text = '字'.repeat(1212);
  render();
  const nextOut = raf.step(render)!;
  expect(nextOut.length - 1200).toBeLessThanOrEqual(2);
});

it('does not repeatedly cancel requestAnimationFrame during high-frequency chunk pushes', () => {
  const raf = setupRaf();
  restoreRaf = raf.restore;

  let text = '开头';
  const render = () => runtime.render(() => useReveal(text, true, false));
  expect(render()).toBe('开头');

  // 16ms 内连续推送 5 包新文字（帧尚未触发）
  for (let k = 1; k <= 5; k++) {
    text = `开头${'新'.repeat(k * 10)}`;
    render();
  }
  // 整个高频推送期间只预约了 1 帧，且 cancelAnimationFrame 调用次数为 0
  expect(raf.scheduled()).toBe(1);
  expect(raf.cancelled()).toBe(0);
  expect(raf.pending()).toBe(1);

  const afterFrame = raf.step(render)!;
  expect(afterFrame.length).toBeGreaterThan(2);
});

it('does not replay a finished reply when toggling reduced-motion off', () => {
  const raf = setupRaf();
  restoreRaf = raf.restore;

  let text = '先说十个字吧哈哈哈哈';
  let live = true;
  let instant = true; // 开启“减少动态”
  const render = () => runtime.render(() => useReveal(text, live, instant));

  expect(render()).toBe(text);

  // 流式输出在减少动态下继续增长并结束
  text = '先说十个字吧哈哈哈哈' + '完'.repeat(180);
  expect(render()).toBe(text);
  live = false;
  expect(render()).toBe(text);

  // 结束后用户把动效切回“标准”（instant = false）：绝不能从旧长度 10 重新打字
  instant = false;
  const afterToggle = render();
  expect(afterToggle).toBe(text);
  expect(raf.pending()).toBe(0);
});
