import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { CreatedOrganization, Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { BuildRef, UpdateStatus, VersionSelection } from '@rawdesk/contracts/update';
import {
  activeSelection, createRuntimeRoute, loadedBuild, mountRuntimeRoute, resumeFile, runtimeChannels,
  type ConnectSupervisor, type DeskResume, type RuntimeView, type SavedDesk, type SupervisorClient, type UpdateEnvelope,
} from '../../src/main/runtime-route.js';
import { sendRequest, type DesktopInstance } from '../../src/main/shell.js';
import { UpdateStatusBody, chatResume, resumedChat } from '../../src/renderer/runtime/UpdateStatus.js';
import { Rollback, rollbackCommand, rollbackFor } from '../../src/renderer/runtime/Rollback.js';
import { applySnapshot, emptyChat } from '../../src/renderer/ChatBody.js';

const instanceAddress = { deviceId: 'mac-1', instanceId: 'prod' };
const company = { ...instanceAddress, worldId: 'company-1' };
const ceo: RoleAddress = { ...company, roleId: 'ceo' };
const oldBuild: BuildRef = { buildId: 'b1', artifactDigest: 'a1'.repeat(32) };
const newBuild: BuildRef = { buildId: 'b2', artifactDigest: 'b2'.repeat(32) };
const writer = (build: BuildRef, writerEpoch: number) => ({ world: company, build, engineLaunchId: `launch-${writerEpoch}`, writerEpoch });

const selection: VersionSelection = { updateId: 'update-1', writer: writer(newBuild, 2), previousHealthyBuild: oldBuild };
const running = (build: BuildRef) => ({
  instance: instanceAddress, engineLaunchId: 'launch-2', buildId: `${build.buildId}-${build.artifactDigest}`,
  worlds: [{ world: company, commitSequence: 40 }],
});

// The same supervisor selection with three different activation facts in the company database.
const selected: UpdateStatus = {
  instance: instanceAddress, updateId: 'update-1', stage: 'selected', candidate: newBuild, selection, writer: writer(newBuild, 2),
  running: running(oldBuild),
};
const activated: UpdateStatus = {
  ...selected, stage: 'activated', running: running(newBuild),
  activation: { updateId: 'update-1', writer: writer(newBuild, 2), commitSequence: 41 },
};
const otherEpoch: UpdateStatus = {
  ...activated, activation: { updateId: 'update-1', writer: writer(newBuild, 3), commitSequence: 42 },
};
const rolledBack: UpdateStatus = {
  ...activated, stage: 'rolledBack', reason: 'probe.failed', running: running(oldBuild),
  selection: { updateId: 'update-1', writer: writer(oldBuild, 3), previousHealthyBuild: oldBuild },
  activation: { updateId: 'update-1', writer: writer(oldBuild, 3), commitSequence: 43 },
  observation: { updateId: 'update-1', writer: writer(newBuild, 2), outcome: 'rolledBack', observedAtMs: 1, reason: 'probe.failed', crashRef: 'crash-7' },
};

function desktopAt(root: string): DesktopInstance {
  return { instanceId: 'prod', instanceRoot: root, userData: join(root, 'desktop') };
}

const executableOf = (root: string, build: BuildRef) =>
  join(root, 'versions', `${build.buildId}-${build.artifactDigest}`, 'RawDesk.app', 'Contents', 'MacOS', 'RawDesk');

// A supervisor that answers from a queue of statuses and records every request it received.
function supervisor(statuses: (UpdateStatus | 'offline')[], rollbacks: (Receipt<UpdateStatus> | 'lost')[] = []) {
  const requests: UpdateEnvelope<'runtime.updateStatus' | 'runtime.rollback'>[] = [];
  let connects = 0;
  const client: SupervisorClient = {
    instance: instanceAddress,
    async query(request) {
      requests.push(request);
      const next = statuses.shift()!;
      if (next === 'offline') throw { error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'local', correlationId: request.commandId } };
      return next;
    },
    async command(request) {
      requests.push(request);
      const next = rollbacks.shift()!;
      if (next === 'lost') throw { error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: request.commandId } };
      return next;
    },
  };
  const connect: ConnectSupervisor = async () => {
    connects += 1;
    return client;
  };
  return { connect, requests, connects: () => connects };
}

// Mounts the route on a fake shell and calls it through its channels, as the preload would.
function mount(instance: DesktopInstance, connect: ConnectSupervisor, executable: string) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  let quits = 0;
  const route = mountRuntimeRoute(
    { instance, handle: (channel, run) => { handlers.set(channel, run as never); } }, connect,
    { executable, quit: () => { quits += 1; } },
  );
  const call = <T,>(channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!({}, ...args)) as Promise<T>;
  return { route, call, quits: () => quits, channels: [...handlers.keys()] };
}

const markup = (view: RuntimeView) => renderToStaticMarkup(<UpdateStatusBody view={view} locale="zh" />);

it('shows each projection of one selection by its own activation, and only an activated one switches', async () => {
  expect(activeSelection(selected)).toBeUndefined();
  expect(activeSelection(activated)).toEqual(selection);
  expect(activeSelection(otherEpoch)).toBeUndefined();

  const desktopBuild = `${oldBuild.buildId}-${oldBuild.artifactDigest}`;
  const shownSelected = markup({ desktopBuild, status: { ok: true, value: selected } });
  const shownActivated = markup({ desktopBuild, status: { ok: true, value: activated } });
  const shownOther = markup({ desktopBuild, status: { ok: true, value: otherEpoch } });
  // Same selection line in all three.
  for (const shown of [shownSelected, shownActivated, shownOther]) {
    expect(shown).toContain(`b2-${'b2'.repeat(32)} · 写代次 2`);
    expect(shown).toContain(`本桌面实载构建</dt><dd>${desktopBuild}`);
  }
  expect(shownSelected).toContain('data-stage="selected"');
  expect(shownSelected).toContain('data-activated="false">还没有激活');
  expect(shownSelected).toContain(`后台实际运行构建</dt><dd>b1-${'a1'.repeat(32)}`);
  expect(shownActivated).toContain('data-stage="activated"');
  expect(shownActivated).toContain(`data-activated="true">b2-${'b2'.repeat(32)} · 写代次 2 · 提交序号 41`);
  expect(shownActivated).toContain(`后台实际运行构建</dt><dd>b2-${'b2'.repeat(32)}`);
  expect(shownActivated).not.toContain('role="alert"');
  expect(shownOther).toContain('写代次 3 · 提交序号 42');
  expect(shownOther).toContain('等核对后再切换');

  const shownRolledBack = markup({ desktopBuild, status: { ok: true, value: rolledBack } });
  expect(shownRolledBack).toContain('已退回');
  expect(shownRolledBack).toContain('失败原因</dt><dd>probe.failed');
  expect(shownRolledBack).toContain('崩溃记录</dt><dd>crash-7');

  // The same three facts through the route: the old desktop quits only for the activated one.
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const { connect } = supervisor([selected, otherEpoch, activated, activated]);
  const desk = mount(desktopAt(root), connect, executableOf(root, oldBuild));
  expect(desk.channels.sort()).toEqual(Object.values(runtimeChannels).sort());
  expect((await desk.call<RuntimeView>(runtimeChannels.status)).desktopBuild).toBe(desktopBuild);
  await desk.call(runtimeChannels.status);
  expect(desk.quits()).toBe(0);
  expect(existsSync(resumeFile(desktopAt(root)))).toBe(false);
  await desk.call(runtimeChannels.status);
  await desk.call(runtimeChannels.status);
  expect(desk.quits()).toBe(1);
});

it('reopens the original role and request ids in the desktop the supervisor starts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const instance = desktopAt(root);

  // The old desktop has the CEO chat open with an unsettled draft and an unsettled rollback.
  const chat = applySnapshot(emptyChat, {
    messages: [], deliveries: [], position: { watermark: 17, connectionGeneration: 1 },
  } as never);
  const draft = { body: '继续上次的事', commandId: 'command-1', messageId: 'message-1' };
  const lastReceipt: Receipt<never> = {
    commandId: 'command-1', status: 'needsReconciliation',
    error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: 'command-1' },
  };
  const remembered: DeskResume = {
    chat: chatResume(ceo, chat, draft, lastReceipt),
    item: { company, itemId: 'item-9' },
    rollback: { commandId: 'rollback-1', params: { updateId: 'update-0' } },
  };
  const old = mount(instance, supervisor([activated]).connect, executableOf(root, oldBuild));
  await old.call(runtimeChannels.remember, remembered);
  await old.call(runtimeChannels.status);
  expect(old.quits()).toBe(1);
  const written = JSON.parse(readFileSync(resumeFile(instance), 'utf8')) as SavedDesk;
  expect(written).toEqual({
    instanceId: 'prod', from: `b1-${'a1'.repeat(32)}`, selection, desk: remembered,
  });

  // The new desktop runs from the selected directory, reads the desk once and stays.
  const fresh = mount(instance, supervisor([activated]).connect, executableOf(root, newBuild));
  const saved = await fresh.call<SavedDesk | undefined>(runtimeChannels.resume);
  expect(saved).toEqual(written);
  expect(await fresh.call(runtimeChannels.resume)).toBeUndefined();
  const view = await fresh.call<RuntimeView>(runtimeChannels.status);
  expect(view.desktopBuild).toBe(`b2-${'b2'.repeat(32)}`);
  expect(fresh.quits()).toBe(0);

  // Same role, same watermark, same draft ids: resending repeats the original command.
  const reopened = resumedChat(saved, ceo)!;
  expect(reopened.chat.watermark).toBe(17);
  expect(reopened.draft).toEqual(draft);
  expect(reopened.lastReceipt).toEqual(lastReceipt);
  const organization = { world: company, workspace: { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' } } as CreatedOrganization;
  const resend = sendRequest(organization, { ...reopened.draft, recipient: ceo });
  expect(resend).toMatchObject({
    commandId: 'command-1', method: 'conversation.send',
    params: { conversationId: 'owner/ceo', messageId: 'message-1', body: '继续上次的事', recipients: [ceo] },
  });
  expect(resumedChat(saved, { ...ceo, roleId: 'leader' })).toBeUndefined();
  expect(saved!.desk.item).toEqual({ company, itemId: 'item-9' });
  // The carried rollback is reused only for its own update.
  expect(rollbackCommand(saved!.desk.rollback, { updateId: 'update-0' }).commandId).toBe('rollback-1');
  expect(rollbackCommand(saved!.desk.rollback, { updateId: 'update-1' }).commandId).not.toBe('rollback-1');
});

it('asks the supervisor to roll back with one command id, then returns to the previous build', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const target = rollbackFor(activated)!;
  expect(target).toEqual({ params: { updateId: 'update-1' }, build: `b1-${'a1'.repeat(32)}`, done: false });
  expect(rollbackFor({ instance: instanceAddress, stage: 'idle' })).toBeUndefined();

  const applied: Receipt<UpdateStatus> = { commandId: 'rollback-2', status: 'applied', commitSequence: 43, result: rolledBack };
  const { connect, requests } = supervisor([], ['lost', applied]);
  const desk = mount(desktopAt(root), connect, executableOf(root, newBuild));
  const command = rollbackCommand(undefined, target.params);
  // The renderer reports the rollback as in flight before sending it.
  const chat = chatResume(ceo, emptyChat, { body: '', commandId: 'command-2', messageId: 'message-2' });
  await desk.call(runtimeChannels.remember, { chat, rollback: command });
  const first = await desk.call<Receipt<UpdateStatus>>(runtimeChannels.rollback, command.commandId, command.params);
  expect(first.status).toBe('needsReconciliation');
  expect(desk.quits()).toBe(0);
  const again = rollbackCommand(command, target.params);
  const second = await desk.call<Receipt<UpdateStatus>>(runtimeChannels.rollback, again.commandId, again.params);
  expect(second.status).toBe('applied');
  expect(requests.map(request => [request.method, request.commandId, request.target, request.params])).toEqual([
    ['runtime.rollback', command.commandId, instanceAddress, { updateId: 'update-1' }],
    ['runtime.rollback', command.commandId, instanceAddress, { updateId: 'update-1' }],
  ]);
  // The rolled-back selection is activated on the previous build, so this desktop hands over to it.
  expect(desk.quits()).toBe(1);
  // The applied rollback is settled, so the new desktop does not get it back as in flight.
  const saved = JSON.parse(readFileSync(resumeFile(desktopAt(root)), 'utf8')) as SavedDesk;
  expect(saved.selection.writer.build).toEqual(oldBuild);
  expect(saved.desk).toEqual({ chat });
});

it('shows the rollback button only while there is something to roll back to', () => {
  const button = renderToStaticMarkup(<Rollback api={{ rollback: async () => { throw new Error('unused'); } }} status={activated} locale="zh" onApplied={() => {}} />);
  expect(button).toContain(`<button type="button">退回到上一健康构建 b1-${'a1'.repeat(32)}</button>`);
  expect(rollbackFor(rolledBack)!.done).toBe(true);
  const done = renderToStaticMarkup(<Rollback api={{ rollback: async () => { throw new Error('unused'); } }} status={rolledBack} locale="zh" onApplied={() => {}} />);
  expect(done).toContain(`已退回到上一健康构建 b1-${'a1'.repeat(32)}`);
  expect(done).not.toContain('<button');
  const none = renderToStaticMarkup(<Rollback api={{ rollback: async () => { throw new Error('unused'); } }} status={{ instance: instanceAddress, stage: 'idle' }} locale="zh" onApplied={() => {}} />);
  expect(none).toContain('没有可退回的构建');
});

it('drops an earlier unsettled rollback once the supervisor reports that update rolled back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const desk = mount(desktopAt(root), supervisor([rolledBack]).connect, executableOf(root, newBuild));
  await desk.call(runtimeChannels.remember, { rollback: { commandId: 'rollback-1', params: { updateId: 'update-1' } } });
  await desk.call(runtimeChannels.status);
  expect(desk.quits()).toBe(1);
  expect((JSON.parse(readFileSync(resumeFile(desktopAt(root)), 'utf8')) as SavedDesk).desk).toEqual({});
});

it('finds its build through /var and the current link, as the supervisor resolves it', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const directory = join(root, 'versions', `b1-${'a1'.repeat(32)}`);
  mkdirSync(join(directory, 'RawDesk.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(directory, 'RawDesk.app', 'Contents', 'MacOS', 'RawDesk'), '');
  symlinkSync(directory, join(root, 'current'));
  const viaCurrent = join(root, 'current', 'RawDesk.app', 'Contents', 'MacOS', 'RawDesk');
  const real = realpathSync(root);
  // On macOS the temporary folder is /var/… while its real path is /private/var/….
  expect(real === root).toBe(process.platform !== 'darwin');
  expect(loadedBuild(viaCurrent, root)).toBe(`b1-${'a1'.repeat(32)}`);
  expect(loadedBuild(viaCurrent, real)).toBe(`b1-${'a1'.repeat(32)}`);
  expect(loadedBuild(join(real, 'current', 'RawDesk.app', 'Contents', 'MacOS', 'RawDesk'), root)).toBe(`b1-${'a1'.repeat(32)}`);
  // A path that does not exist yet still resolves below its existing parent.
  expect(loadedBuild(executableOf(root, newBuild), real)).toBe(`b2-${'b2'.repeat(32)}`);
});

it('connects again after an offline or unknown answer from the supervisor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const unknown: Receipt<UpdateStatus> = {
    commandId: 'rollback-3', status: 'needsReconciliation',
    error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'local', correlationId: 'rollback-3' },
  };
  const fake = supervisor(['offline', selected, selected], [unknown]);
  const desk = mount(desktopAt(root), fake.connect, executableOf(root, oldBuild));
  expect((await desk.call<RuntimeView>(runtimeChannels.status)).status).toMatchObject({ ok: false, error: { code: 'HOST_OFFLINE' } });
  expect((await desk.call<RuntimeView>(runtimeChannels.status)).status).toEqual({ ok: true, value: selected });
  expect(fake.connects()).toBe(2);
  expect((await desk.call<Receipt<UpdateStatus>>(runtimeChannels.rollback, 'rollback-3', { updateId: 'update-1' })).status).toBe('needsReconciliation');
  await desk.call(runtimeChannels.status);
  expect(fake.connects()).toBe(3);
});

it('checks the whole writer and the instance before it shows or switches', async () => {
  expect(activeSelection({ ...activated, activation: { ...activated.activation!, writer: { ...writer(newBuild, 2), engineLaunchId: 'launch-9' } } })).toBeUndefined();
  expect(activeSelection({ ...activated, activation: { ...activated.activation!, writer: { ...writer(newBuild, 2), world: { ...company, worldId: 'company-2' } } } })).toBeUndefined();
  const elsewhere = { ...writer(newBuild, 2), world: { ...company, instanceId: 'dev_1' } };
  expect(activeSelection({ ...activated, selection: { ...selection, writer: elsewhere }, activation: { ...activated.activation!, writer: elsewhere } })).toBeUndefined();
  const otherLaunch: UpdateStatus = { ...activated, activation: { ...activated.activation!, writer: { ...writer(newBuild, 2), engineLaunchId: 'launch-9' } } };
  expect(markup({ status: { ok: true, value: otherLaunch } })).toContain('等核对后再切换');

  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const wrong = mount(desktopAt(root), supervisor([{ ...activated, instance: { deviceId: 'mac-1', instanceId: 'dev_1' } }]).connect, executableOf(root, oldBuild));
  expect((await wrong.call<RuntimeView>(runtimeChannels.status)).status).toMatchObject({ ok: false, error: { code: 'INSTANCE_MISMATCH' } });
  expect(wrong.quits()).toBe(0);

  // A failed save keeps the old desktop running, and a later notification can still switch it.
  writeFileSync(join(root, 'blocked'), '');
  const instance = { ...desktopAt(root), userData: join(root, 'blocked', 'desktop') };
  let quits = 0;
  const route = createRuntimeRoute(instance, supervisor([]).connect, { executable: executableOf(root, oldBuild), quit: () => { quits += 1; } });
  expect(() => route.observe(activated)).toThrow();
  expect(quits).toBe(0);
  instance.userData = join(root, 'desktop');
  route.observe(activated);
  expect(quits).toBe(1);
});

it('keeps renderer runtime files free of main-process, Node and Electron code', () => {
  const allowed = new Set([
    'react', '@rawdesk/contracts/base', '@rawdesk/contracts/update', '../../main/runtime-route.js',
    '../ChatBody.js', '../errors.js', './Rollback.js', './UpdateStatus.js',
  ]);
  for (const file of ['UpdateStatus.tsx', 'Rollback.tsx']) {
    const source = readFileSync(join(import.meta.dirname, '../../src/renderer/runtime', file), 'utf8');
    const imports = [...source.matchAll(/^import (.*?) from '([^']+)';$/gms)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, statement = '', from = ''] of imports) {
      expect(allowed, `${file} imports ${from}`).toContain(from);
      if (from.startsWith('@rawdesk/') || from.includes('/main/')) expect(statement, `${file} imports ${from}`).toMatch(/^type /);
    }
  }
});

it('reports its own build when the supervisor is unreachable and never switches outside the versions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-task31-'));
  const offline: ConnectSupervisor = async () => { throw new Error('ECONNREFUSED'); };
  const installed = mount(desktopAt(root), offline, executableOf(root, oldBuild));
  const view = await installed.call<RuntimeView>(runtimeChannels.status);
  expect(view.desktopBuild).toBe(`b1-${'a1'.repeat(32)}`);
  expect(view.status).toMatchObject({ ok: false, error: { code: 'HOST_OFFLINE' } });
  expect(markup(view)).toContain('连不上后台');

  const development = mount(desktopAt(root), supervisor([activated]).connect, '/Applications/Electron.app/Contents/MacOS/Electron');
  const dev = await development.call<RuntimeView>(runtimeChannels.status);
  expect(dev.desktopBuild).toBeUndefined();
  expect(markup(dev)).toContain('不在本实例的版本目录里运行');
  expect(development.quits()).toBe(0);
});
