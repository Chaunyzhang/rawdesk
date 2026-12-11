import { EventEmitter, once } from 'node:events';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { FormPending } from '@rawdesk/contracts/driver';
import { openRoundDigest, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import { expect, it, onTestFinished, vi } from 'vitest';
import { serveSharedHost } from '../../src/shared-host.js';
import type { VendorBoot } from '../../src/vendor-session.js';
import { device, header, setup } from './fixtures.js';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('node:net', async original => ({ ...await original<typeof import('node:net')>(), createConnection: connect }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fd = await actual.open(...args);
      fd.sync = async () => {};
      return fd;
    },
  };
});
vi.mock('@rawdesk/process-platform/files', () => ({
  replaceFile: (from: string, to: string) => rename(from, to),
  syncDirectory: async () => {},
}));

it.each(['disconnect', 'reattach', 'open', 'report failure'])('releases an unanswered credential query on %s', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-form-link-'));
  const { tree, open, workspace } = setup('editor', 'fixture');
  const boot: VendorBoot = { open, registration: { ...device, engineLaunchId: 'engine' }, cwd: dir, sockets: dir,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' }, checkpoint: join(dir, 'driver.json'),
    workspaceIdentity: { workspace, volumeId: 'd', fileId: 'f' }, config: { executable: '/fixture', configDir: dir,
      model: 'model', settingsVersion: 'config', systemPrompt: '', driverVersion: 'fixture',
      account: { version: 1, accountRef: open.permit.binding.accountRef,
        registration: { execution: device, authMode: 'apiKey', driverId: 'codex', configRef: 'fixture' } } } };

  // The proxy transports complete JSON lines in both directions. Keep the real Codex
  // encoder, shared-host RPC table, session queue and checkpoint in the call path.
  let output: Duplex, sequence = 0;
  const vendorReplies: unknown[] = [];
  function vendor(frame: object) {
    output.push(JSON.stringify({ kind: 'tree.output', header: header('raw'), tree, sequence: ++sequence, stream: 'stdout',
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'), continued: false }) + '\n');
  }
  connect.mockImplementation((path: string) => {
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) {
      const packet = JSON.parse(chunk.toString());
      if (packet.kind === 'tree.stdin') {
        const message = JSON.parse(Buffer.from(packet.bytesBase64, 'base64').toString());
        if (message.method === 'initialize') vendor({ id: message.id, result: {} });
        else if (message.method === 'skills/extraRoots/set') vendor({ id: message.id, error: { code: -32601, message: 'Method not found' } });
        else if (message.method === 'thread/start') vendor({ id: message.id, result: { thread: { id: 'thread' } } });
        else if (message.method === 'turn/start') vendor({ id: message.id, result: { turn: { id: 'turn' } } });
        else if (!message.method) vendorReplies.push(message);
      }
      done();
    } });
    if (path.endsWith('output.sock')) output = socket;
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });

  const carrier = new EventEmitter(), observed = new EventEmitter();
  const deliver = (message: object) => carrier.emit('message', { treeId: tree.launchId, message });
  const formReport = Promise.withResolvers<FormPending>();
  const waiting = Promise.withResolvers<string>();
  let reportId: string, generation = 1;
  const issued = new Map<string, LiveExecution>();
  type Message = { id: string; method: string; params: any; error?: string; result?: unknown };
  function send({ message, closed }: { message?: Message; closed?: boolean }) {
    if (closed) { observed.emit('closed'); return; }
    const { method, id, params } = message!;
    const respond = (result: unknown) => deliver({ id, result });
    if (method === 'report' || method === 'handoffReport') {
      if (params.kind === 'driver.checkpoint') {
        const negotiated = { ...open, header: header(open.header.requestId, generation), kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(open) };
        return respond({ open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } });
      }
      if (params.kind === 'driver.formPending' && generation === 1) {
        formReport.resolve(params);
        reportId = id;
        if (mode === 'report failure') return; // Release this delivery with an error during lookup.
      }
      return respond({});
    }
    if (method === 'issuedIntervention') {
      if (typeof params === 'string') return respond(issued.get(params));
      if (params.requestId === 'first') { waiting.resolve(id); return; }
      return respond({ authority: issued.get(params.requestId), credentials: [['ref', 'fixture-value']] });
    }
    if (method === 'consume') return respond('consumed');
    if (method === 'launch') return respond('http://localhost/fixture');
    if (method === 'resource' || method === 'credentials') return respond({});
    observed.emit(method, message);
  }
  vi.stubGlobal('process', Object.create(process, { send: { value: send }, connected: { value: true },
    on: { value: carrier.on.bind(carrier) }, once: { value: carrier.once.bind(carrier) } }));
  serveSharedHost('host', device.instanceId);
  onTestFinished(async () => {
    const closed = once(observed, 'closed');
    deliver({ method: 'releaseSession' });
    try { await closed; }
    finally { vi.unstubAllGlobals(); await rm(dir, { recursive: true, force: true }); }
  });

  const opened = once(observed, 'opened');
  deliver({ ...boot, method: 'open' });
  await opened;
  vendor({ id: 310, method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn',
    questions: [{ id: 'key', isSecret: true, question: 'Key' }] } });
  const form = await formReport.promise;
  function execute(id: string) {
    const frame: ExecutionFrame = { kind: 'harness.execute', header: header(id, generation), session: form.session,
      permit: open.permit, target: form.target, originalRequestId: form.vendorRequestId, parameterDigest: form.parameterDigest,
      intent: { kind: 'formReply', answers: [{ fieldId: 'key', credentialRef: 'ref' }] } };
    issued.set(id, { ...frame, form });
    const controlled = once(observed, 'controlled');
    deliver({ method: 'execute', id, frame });
    return controlled.then(([message]) => message);
  }
  const first = execute('first');
  const pendingId = await waiting.promise;
  generation = 2;
  const replacement = header('reattach', generation);
  const reattach = () => deliver({ method: 'reattach', registration: boot.registration,
    challenge: { ...boot.challenge, kind: 'driver.handshake', header: replacement } });
  const ready = once(observed, mode === 'open' ? 'opened' : 'attached');
  if (mode === 'reattach') reattach();
  else if (mode === 'open') deliver({ ...boot, method: 'open', open: { ...open, header: header(open.header.requestId, generation) },
    challenge: { ...boot.challenge, header: replacement } });
  else if (mode === 'disconnect') deliver({ method: 'disconnect' });
  else deliver({ id: reportId!, error: 'writer disconnected' });

  expect(await first).toMatchObject({ id: 'first', result: { state: 'notSent', sourceRef: 'first' } });
  expect(vendorReplies).toEqual([]);
  if (mode === 'disconnect' || mode === 'report failure') reattach();
  const [ack] = await ready;
  expect(ack.error).toBeUndefined();
  deliver({ id: pendingId, result: { authority: issued.get('first'), credentials: [['ref', 'stale-value']] } });
  expect(await execute('second')).toMatchObject({ id: 'second', result: { state: 'possiblySent' } });
  expect(vendorReplies).toEqual([{ id: 310, result: { answers: { key: { answers: ['fixture-value'] } } } }]);
});
