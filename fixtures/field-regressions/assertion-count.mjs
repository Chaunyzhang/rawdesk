// Record assertions only for the named field cases, including when a whole
// affected file runs. Two legacy organization cases use node:assert/strict.
import assert from 'node:assert/strict';
import { relative, sep } from 'node:path';
import { afterEach, beforeEach, expect, inject, vi } from 'vitest';

const root = inject('fieldRoot');
const fields = inject('fieldCases');
const probes = new WeakMap();
beforeEach(({ task }) => {
  const path = relative(root, task.file.filepath).split(sep).join('/');
  const entry = fields[path]?.find(entry => entry.name === task.fullTestName);
  if (!entry) return;
  const spies = (entry.nodeAssertMethods ?? []).map(method => vi.spyOn(assert, method));
  probes.set(task, spies);
});
afterEach(context => {
  const { task } = context;
  const spies = probes.get(task);
  if (!spies) return;
  task.meta.fieldAssertions = Math.max(expect.getState().assertionCalls, context.expect.getState().assertionCalls);
  for (const spy of spies) {
    task.meta.fieldAssertions += spy.mock.calls.length;
    spy.mockRestore();
  }
});
