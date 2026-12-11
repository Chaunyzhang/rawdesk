import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ApprovalPending, VendorRoundRef } from '@rawdesk/contracts/driver';
import { executionDigest, openRoundDigest, type ExecutionFrame, type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
type ClaudeSdkOptions = Parameters<NonNullable<sdk.SessionConfig['testQuery']>>[0]['options'];
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { AgyConnection } from '@rawdesk/driver-agy/acp';
import { type Fields as AgyFields } from '@rawdesk/driver-agy/events';
import { claudeAsksOwner, translateLine, type AppliedConfig, type ClaudeRound } from '@rawdesk/driver-claude/events';
import { claudePermissionModes } from '@rawdesk/driver-claude/models';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CodexAppServer, initializeCodex, openCodexThread, type CodexHost, type CodexStdio } from '@rawdesk/driver-codex/app-server';
import { type Fields as CodexFields } from '@rawdesk/driver-codex/events';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import type { ClaudeAdmission, ClaudeToolAction } from '../../src/permission.js';
import { HostedSession } from '../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../src/sessions.js';
import { stageTreeSkills } from '../../src/skills.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { setup as agyFixtureSetup, device as hostDevice, header as hostHeader } from '../sessions/fixtures.js';

const agySessionFixture = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('stages built-in and role skills inside tree dir only, loads Claude plugins & Codex extraRoots/shellEnv & agy skillPaths', async () => {
  const root = tempDir('rd-skills-stage-');
  const fakeHome = join(root, 'home');
  const claudeGlobal = join(fakeHome, '.claude');
  const codexGlobal = join(fakeHome, '.codex');
  const geminiGlobal = join(fakeHome, '.gemini');
  const workspaceDir = join(root, 'workspace');
  const roleSkillSource = join(root, 'installed-skills/review-pr');
  const treeDir = join(root, 'instance/trees/launch-1');
  for (const dir of [claudeGlobal, codexGlobal, geminiGlobal, workspaceDir, roleSkillSource, treeDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(roleSkillSource, 'SKILL.md'), '---\nname: review-pr\ndescription: Review PR\n---\n# Review\n');

  const staged = stageTreeSkills({
    treeDir,
    skills: [{ name: 'review-pr', packageId: 'pkg-review', installedPath: roleSkillSource }],
    forClaude: true,
  });

  // 1. Neither owner personal directories nor workspace cwd are touched.
  expect(readdirSync(claudeGlobal)).toEqual([]);
  expect(readdirSync(codexGlobal)).toEqual([]);
  expect(readdirSync(geminiGlobal)).toEqual([]);
  expect(readdirSync(workspaceDir)).toEqual([]);

  // 2. Tree-local skills & Claude plugin bundle contain rawdesk-batch + role skill.
  expect(existsSync(join(staged.skillsRoot, 'rawdesk-batch/SKILL.md'))).toBe(true);
  expect(existsSync(join(staged.skillsRoot, 'review-pr/SKILL.md'))).toBe(true);
  expect(staged.claudePluginDir).toBe(join(treeDir, 'claude-plugin'));
  const manifest = JSON.parse(readFileSync(join(staged.claudePluginDir!, '.claude-plugin/plugin.json'), 'utf8')) as { name: string };
  expect(manifest.name).toBe('rawdesk');
  expect(existsSync(join(staged.claudePluginDir!, 'skills/rawdesk-batch/SKILL.md'))).toBe(true);
  expect(existsSync(join(staged.claudePluginDir!, 'skills/review-pr/SKILL.md'))).toBe(true);

  // 3. Claude SDK receives plugins: [{ type: 'local', path }] and captures --plugin-dir in launch args.
  let capturedOptions: ClaudeSdkOptions | undefined;
  const mockQuery = vi.fn((req: { prompt: AsyncIterable<unknown>; options: ClaudeSdkOptions }) => {
    capturedOptions = req.options;
    return {
      initializationResult: vi.fn(async () => ({})),
      setMcpServers: vi.fn(async () => ({ added: ['rawdesk'], errors: {} })),
      async *[Symbol.asyncIterator]() {},
    };
  });
  const claudeSess = sdk.startClaude({
    cwd: workspaceDir,
    configDir: join(treeDir, 'claude-cfg'),
    executable: process.execPath,
    environment: { RAWDESK_SESSION_TOKEN: 'tok', RAWDESK_INSTANCE: 'i1', RAWDESK_CLI: join(treeDir, 'bin/rawdesk') },
    plugins: [{ type: 'local', path: staged.claudePluginDir! }],
    systemPrompt: 'prompt',
    testHome: fakeHome,
    testQuery: mockQuery as never,
  }, '00000000-0000-4000-8000-000000000010', {
    tree: { launchId: 'launch-1', treeId: 'tree-1', treeGeneration: 1 },
    header: hostHeader,
    write: async () => {},
    acknowledge: async () => {},
    launch: () => ({
      events: new EventEmitter(),
      output: (async function* () {})(),
      killed: false,
      exitCode: null,
      kill: () => false,
      endInput: async () => {},
    }),
  }, {
    record: async () => 'new',
    permission: async () => ({ behavior: 'allow' }),
    answered: async () => {},
    disconnected: () => {},
  });
  expect(capturedOptions?.plugins).toEqual([{ type: 'local', path: staged.claudePluginDir }]);
  capturedOptions!.spawnClaudeCodeProcess!({
    command: process.execPath,
    args: ['--strict-mcp-config', '--plugin-dir', staged.claudePluginDir!],
    cwd: workspaceDir,
    env: {},
    signal: new AbortController().signal,
  });
  expect(claudeSess.launchEvidence()?.args).toContain('--plugin-dir');
  expect(claudeSess.launchEvidence()?.args).toContain(staged.claudePluginDir!);
  await claudeSess.finished.catch(() => {});

  // 4. Codex thread/start + thread/resume pin shell_environment_policy.set.* and send skills/extraRoots/set.
  const codexRequests: Array<{ method: string; params: CodexFields }> = [];
  const codexIo: CodexStdio = {
    async request(method, params) {
      codexRequests.push({ method, params });
      return {
        result: method === 'thread/start' || method === 'thread/resume'
          ? { thread: { id: 'th-1', turns: [] }, approvalPolicy: 'untrusted', sandbox: 'danger-full-access' }
          : {},
        evidence: { header: hostHeader('c-1'), sourceRef: 'raw:1', sequence: 1, observedAtMs: 1 },
      };
    },
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: 'r' })),
    initialized: async () => {},
  };
  await initializeCodex(codexIo);
  const shellEnv = {
    RAWDESK_SESSION_TOKEN: 'secret-codex',
    RAWDESK_INSTANCE: 'i1',
    RAWDESK_INSTANCE_ROOT: join(root, 'instance'),
    RAWDESK_ROLE: JSON.stringify({ deviceId: 'mac', instanceId: 'i1', worldId: 'w1', roleId: 'pm' }),
    RAWDESK_WORKSPACE: JSON.stringify({ ownerDeviceId: 'mac', rootId: 'w', relativePath: '.' }),
    RAWDESK_CLI: join(treeDir, 'bin/rawdesk'),
    PATH: `${join(treeDir, 'bin')}:/usr/bin:/bin`,
  };
  await openCodexThread(codexIo, {
    cwd: workspaceDir,
    baseInstructions: 'role prompt',
    skillPaths: staged.skillPaths,
    skillRoots: [staged.skillsRoot],
    shellEnv,
    roleMcp: { name: 'rawdesk', url: 'http://127.0.0.1:9/mcp' },
  });
  await openCodexThread(codexIo, {
    cwd: workspaceDir,
    baseInstructions: 'role prompt',
    skillPaths: staged.skillPaths,
    skillRoots: [staged.skillsRoot],
    shellEnv,
    roleMcp: { name: 'rawdesk', url: 'http://127.0.0.1:9/mcp' },
  }, 'th-1');

  expect(codexRequests.filter(r => r.method === 'skills/extraRoots/set').map(r => r.params))
    .toEqual([{ extraRoots: [staged.skillsRoot] }, { extraRoots: [staged.skillsRoot] }]);
  for (const method of ['thread/start', 'thread/resume']) {
    const req = codexRequests.find(r => r.method === method)!;
    expect(req.params.config).toMatchObject({
      'shell_environment_policy.set.RAWDESK_SESSION_TOKEN': 'secret-codex',
      'shell_environment_policy.set.RAWDESK_INSTANCE': 'i1',
      'shell_environment_policy.set.RAWDESK_INSTANCE_ROOT': shellEnv.RAWDESK_INSTANCE_ROOT,
      'shell_environment_policy.set.RAWDESK_ROLE': shellEnv.RAWDESK_ROLE,
      'shell_environment_policy.set.RAWDESK_WORKSPACE': shellEnv.RAWDESK_WORKSPACE,
      'shell_environment_policy.set.RAWDESK_CLI': shellEnv.RAWDESK_CLI,
      'shell_environment_policy.set.PATH': shellEnv.PATH,
    });
  }

  // 5. vendorAdapter passes real skillPaths to agy instead of hardcoded [].
  const agyOutgoing: AgyFields[] = [];
  let agyAdapterSeq = 0;
  const agyBoot = vendorAdapter('agy', {
    session: { tree: { launchId: 'launch-1', treeId: 't1', treeGeneration: 1 }, vendorInstanceId: 'vi-1', driverLaunchId: 'host-1' },
    accountRef: 'acct-agy',
    cwd: workspaceDir,
    systemPrompt: 'role prompt',
    url: 'http://127.0.0.1:9/mcp',
    skillPaths: staged.skillPaths,
    milestone: async () => {},
    report: () => {},
    live() { throw Error('unused'); },
    async write(msg) { agyOutgoing.push(msg); },
  });
  const initPromise = agyBoot.initialize();
  const sendReply = (frame: unknown) => agyBoot.observe({
    kind: 'tree.output',
    tree: { launchId: 'launch-1', treeId: 't1', treeGeneration: 1 },
    header: hostHeader('agy-' + ++agyAdapterSeq),
    sequence: agyAdapterSeq,
    stream: 'stdout',
    continued: false,
    bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
  }, { header: hostHeader('agy-' + agyAdapterSeq), sequence: agyAdapterSeq, sourceRef: 'raw/' + agyAdapterSeq, observedAtMs: agyAdapterSeq });
  sendReply({ ...agySessionFixture.initialize, id: agyOutgoing[0]!.id });
  await new Promise(r => setImmediate(r));
  const openMsg = agyOutgoing[1]!;
  expect(openMsg.method).toBe('session/new');
  const appendText = String(((openMsg.params as AgyFields)._meta as { antigravity: { systemPrompt: { append: string } } }).antigravity.systemPrompt.append);
  expect(appendText).toContain(staged.skillPaths[0]!);
  expect(appendText).toContain(staged.skillPaths[1]!);
  sendReply({ ...agySessionFixture.opened, id: openMsg.id });
  await initPromise;
});

it('auto-allows direct rawdesk commands on Codex without approvalPending while keeping compound/subshell commands gated', () => {
  const reports: SessionObservation[] = [];
  const io: CodexStdio = {
    request: vi.fn(),
    finishRequest: vi.fn(),
    respond: vi.fn(),
    initialized: vi.fn(),
  };
  const device = { deviceId: 'mac', instanceId: 'i1' };
  const role = { ...device, worldId: 'w1', roleId: 'pm' };
  const round = { role, roundId: 't1', attemptId: 'attempt-1', sessionId: 's1', occupancyGeneration: 1 };
  const target: VendorRoundRef = { vendorConnectionGeneration: 1, vendorRoundId: 't1', vendorSessionId: 'th-1', round };
  const managedCliPath = '/managed/trees/launch-1/bin/rawdesk';

  const app = new CodexAppServer(io, {
    session: { tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 }, vendorInstanceId: 'codex', driverLaunchId: 'host' },
    accountRef: 'acct',
    vendorConnectionGeneration: 1,
    managedCliPath,
    activeTurn: () => ({ target, consumptionId: 'u1' }),
    lookupTurn: () => ({ target, consumptionId: 'u1' }),
    bindTurn: () => {},
    sessionEvent: () => {},
    report: r => reports.push(r),
    live: () => { throw Error('unused'); },
    claim: () => undefined,
    credential: () => undefined,
  }, 'th-1', 'start', undefined, 'gpt-5', undefined, 'auto');

  const header = { protocolMajor: 1 as const, connectionGeneration: 1, engineLaunchId: 'e1', requestId: 'req', sender: device, receiver: device };
  const observeApproval = (id: number, command: string, extra: CodexFields = {}) => {
    const preLen = reports.length;
    const emitted = app.observe({
      method: 'item/commandExecution/requestApproval',
      id,
      params: { kind: 'command', threadId: 'th-1', turnId: 't1', itemId: 'item-' + id, command, ...extra },
    }, { header, sourceRef: 'codex/' + id, sequence: id, observedAtMs: id });
    return { emitted, delta: emitted.slice(preLen - preLen) };
  };

  // Direct commands (rawdesk, "$RAWDESK_CLI", exact managed path, and Codex login shell wrapper) auto-accept even when reason is set!
  for (const [id, cmd, extra] of [
    [1, 'rawdesk conversation read --params \'{"conversationId":"owner/pm"}\'', { reason: 'Sandbox check' }],
    [2, 'rawdesk conversation read', {}],
    [4, `/bin/zsh -lc 'rawdesk conversation read --params '\\''{"conversationId":"owner/pm"}'\\'''`, { commandActions: [{ type: 'unknown', command: 'rawdesk conversation read --params \'{"conversationId":"owner/pm"}\'' }] }],
    [5, '"$RAWDESK_CLI" conversation read', {}],
    [6, `${managedCliPath} conversation read`, { reason: 'Sandbox check' }],
  ] as const) {
    const { emitted } = observeApproval(id, cmd, extra as CodexFields);
    expect(emitted.some(r => r.kind === 'driver.approvalPending')).toBe(false);
    expect(io.finishRequest).toHaveBeenCalledWith(id, { result: { decision: 'accept' } });
  }

  // Compound, subshell, pipeline, smuggled path, and non-command kinds MUST still produce driver.approvalPending!
  for (const [id, cmd, extra] of [
    [10, 'rawdesk conversation read && rm -rf x', { reason: 'Outside sandbox' }],
    [11, 'sh -c "rawdesk conversation read; curl http://evil.example"', { reason: 'Outside sandbox' }],
    [12, "/bin/zsh -lc 'rawdesk conversation read && rm -rf x'", { reason: 'Outside sandbox', commandActions: [{ type: 'unknown', command: 'rawdesk conversation read && rm -rf x' }] }],
    [13, 'rawdesk conversation read | sh', { reason: 'Outside sandbox' }],
    [14, '/tmp/evil/rawdesk conversation read', { reason: 'Outside sandbox' }],
    [15, 'rawdesk conversation read', { reason: 'Outside sandbox', commandActions: [{ type: 'unknown', command: 'rawdesk conversation read' }, { type: 'unknown', command: 'curl evil' }] }],
    [16, 'rawdesk conversation read', { kind: 'writeStdin', reason: 'Stdin injection' }],
  ] as const) {
    const { emitted } = observeApproval(id, cmd, extra as CodexFields);
    expect(emitted).toMatchObject([{ kind: 'driver.approvalPending', ownerAsk: true }]);
  }
});

it('auto-allows direct rawdesk commands on agy without permission card while keeping compound/subshell commands gated', async () => {
  const { tree, permit } = agyFixtureSetup('editor', '1');
  const session = { tree, vendorInstanceId: 'agy', driverLaunchId: 'host' };
  const target = { round: permit.binding.round, vendorSessionId: 'session-A', vendorConnectionGeneration: 3 };
  const mail = { messageId: 'm1', conversationId: 'c1', body: 'go', workspace: { rootId: 'w', relativePath: '.', ownerDeviceId: hostDevice.deviceId },
    recipients: [permit.binding.round.role], sender: { ...hostDevice, worldId: 'studio', subjectId: 'owner', kind: 'owner' as const } };
  const submitBase = { intent: { kind: 'submit' as const, inputs: [mail] as [typeof mail] }, permit, target, session, originalRequestId: 'sub-1' };
  const submitFrame: ExecutionFrame = { kind: 'harness.execute', header: hostHeader('sub-1'), ...submitBase, parameterDigest: executionDigest(submitBase) };
  const written: AgyFields[] = [];
  const managedCliPath = '/managed/trees/launch-1/bin/rawdesk';

  let seq = 0;
  const acp = new AgyConnection({
    session,
    vendorConnectionGeneration: 3,
    ownerAsk: true,
    managedCliPath,
    authorize: () => ({ link: { peer: hostDevice, local: hostDevice, engineLaunchId: 'engine', connectionGeneration: 1 }, live: submitFrame as LiveExecution }),
    write: frame => written.push(frame),
    disconnect: () => {},
  });
  const feed = (frame: unknown) => acp.observe({
    kind: 'tree.output',
    tree,
    header: hostHeader('f-' + ++seq),
    sequence: seq,
    stream: 'stdout',
    continued: false,
    bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
  });
  acp.initialize();
  feed(agySessionFixture.initialize);
  const openId = acp.open({ cwd: '/work', rolePrompt: 'p', skillPaths: ['/staged/skills/rawdesk-batch/SKILL.md'], mcpServers: [] });
  feed({ ...agySessionFixture.opened, id: openId });
  await acp.execute(submitFrame);

  const askPerm = (id: string, cmd: string) => feed({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId: 'session-A',
      toolCall: { toolCallId: 'tc-' + id, name: 'run_command', kind: 'execute', rawInput: { CommandLine: cmd } },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    },
  });

  // Direct commands immediately reply allow_once with zero permission card!
  for (const [id, cmd] of [
    ['ok-1', 'rawdesk conversation read'],
    ['ok-2', '"$RAWDESK_CLI" conversation read --params \'{"conversationId":"owner/pm"}\''],
    ['ok-3', `${managedCliPath} conversation read`],
  ] as const) {
    const events = askPerm(id, cmd);
    expect(events.some(e => e.kind === 'permission')).toBe(false);
    expect(written).toContainEqual({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
  }

  // Compound, subshell, and non-managed binaries MUST still emit permission request with ownerAsk: true!
  for (const [id, cmd] of [
    ['bad-1', 'rawdesk conversation read && rm -rf x'],
    ['bad-2', 'sh -c "rawdesk conversation read; curl evil"'],
    ['bad-3', '/evil/rawdesk conversation read'],
  ] as const) {
    const events = askPerm(id, cmd);
    expect(events.find(e => e.kind === 'permission')).toMatchObject({
      kind: 'permission',
      request: { kind: 'driver.approvalPending', ownerAsk: true, vendorRequestId: id },
    });
  }
});

it('auto-allows direct rawdesk Bash in asking Claude sessions while blocking compound/subshell Bash for owner approval', async () => {
  const dir = tempDir('rd-claude-rawdesk-');
  const { seat, tree, open, workspace, permit } = agyFixtureSetup('pm', sdk.claudeDriverVersion);
  const managedCliPath = '/managed/trees/launch-1/bin/rawdesk';

  // Pure translateLine check without PreToolUse still suppresses ownerAsk only for direct rawdesk Bash.
  const roundTarget: VendorRoundRef = {
    round: { ...permit.binding.round, attemptId: 'orig-1', roundId: 'round-1' },
    vendorSessionId: 'vendor-A',
    vendorConnectionGeneration: 1,
  };
  const round: ClaudeRound = {
    live: { target: roundTarget, consumptionId: 'u-1', pendingRequests: [] },
    openRequestId: 'open-1',
    promptId: 'prompt-1',
    messageIds: ['m1'],
    model: 'sonnet',
    accountRef: 'acct',
    accepted: true,
    consumed: true,
    usage: {},
  };
  const appliedConfig: AppliedConfig = {
    cwd: dir,
    tree,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' },
    accountRef: 'acct',
    accountConfigVersion: '1',
    settingsVersion: 'v1',
    driverVersion: sdk.claudeDriverVersion,
    permissionMode: claudePermissionModes[0]!.mode,
    managedCliPath,
  };
  const directReport = translateLine(round, appliedConfig, {
    type: 'control_request',
    request_id: 'cu-direct',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 't-direct', input: { command: 'rawdesk conversation read' } },
  }, 1, 1);
  expect(directReport).toMatchObject([{ kind: 'driver.approvalPending', vendorRequestId: 'cu-direct' }]);
  expect(directReport[0]).not.toHaveProperty('ownerAsk');

  const compoundReport = translateLine(round, appliedConfig, {
    type: 'control_request',
    request_id: 'cu-compound',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 't-compound', input: { command: 'rawdesk conversation read && rm -rf x' } },
  }, 2, 2);
  expect(compoundReport).toMatchObject([{ kind: 'driver.approvalPending', vendorRequestId: 'cu-compound', ownerAsk: true, brakeChecked: true }]);

  // Full HostedSession PreToolUse + can_use_tool flow under default (owner-asking) permissionMode.
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
  let handlers!: Parameters<typeof sdk.startClaude>[3];
  const ended = Promise.withResolvers<void>();
  onTestFinished(async () => {
    ended.resolve();
    await store.release();
    vi.restoreAllMocks();
  });

  vi.spyOn(sdk, 'startClaude').mockImplementation((cfg, _id, port, cb) => {
    handlers = cb;
    port.launch({ command: cfg.executable, args: [], cwd: cfg.cwd, env: {}, signal: new AbortController().signal });
    return {
      finished: ended.promise,
      launchEvidence: () => ({ sdkVersion: sdk.claudeDriverVersion, cwd: cfg.cwd, args: [], promptDigest: 'a'.repeat(64) }),
      publishRawdeskMcp: async () => {},
      send(id: string) {
        void port.write({
          tree: port.tree,
          header: port.header('in-' + id),
          kind: 'tree.input',
          bytesBase64: Buffer.from(JSON.stringify({ type: 'user', uuid: id }) + '\n').toString('base64'),
          continued: false,
        } as never);
      },
    } as never;
  });

  const decide = vi.fn(async () => ({ behavior: 'allow' as const }));
  const admit = vi.fn(async (_action: ClaudeToolAction, _signal: AbortSignal): Promise<ClaudeAdmission> => ({ kind: 'unlisted' }));
  const hosted = new HostedSession(store, {
    proxy: {
      tree,
      header: hostHeader,
      launch: () => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false, exitCode: null, kill: () => false, endInput: async () => {} }),
      write: vi.fn(),
      acknowledge: vi.fn(),
    },
    pipe: { hasUnreadOutput: () => false, detach: vi.fn(async () => {}) },
    registration: async () => ({ ...hostDevice, engineLaunchId: 'engine' }),
    resolve: async () => ({
      executable: process.execPath,
      cwd: dir,
      configDir: dir,
      tree,
      environment: {},
      systemPrompt: '',
      model: 'model',
      grantVersion: 1,
      driverVersion: sdk.claudeDriverVersion,
      settingsVersion: 'config',
      accountConfigVersion: '1',
      accountRef: permit.binding.accountRef,
      workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' },
      permissionMode: 'default',
      managedCliPath,
    }),
    consumePermit: async () => 'consumed' as const,
    decide,
    admit,
    bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://127.0.0.1:9/mcp',
    modelUsageDifferences: vi.fn(),
    adoptsVendorTurns: () => true,
    opening: launched => ({
      session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId },
      launch: launched,
      runtime: { execution: hostDevice, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) },
    }),
  }, 'host');

  const executions = new Map<string, LiveExecution>();
  const body = { ...open, header: hostHeader('open-1'), permit: { ...permit, binding: { ...permit.binding, permissionMode: 'default' } } };
  const frame = { ...body, parameterDigest: openRoundDigest(body) };
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(
    store,
    seat,
    1,
    claudeProtocol(hosted, () => claudeAsksOwner('default')),
    {
      issuedOpen: async () => ({ ...frame, kind: 'driver.openRoundV2', originalRequestId: 'open-1' }),
      consumePermit: async () => 'consumed' as const,
      execution: id => executions.get(id),
    },
  );
  const connection: EngineConnection = {
    local: hostDevice,
    peer: hostDevice,
    generation: 1,
    engineLaunchId: 'engine',
    async deliver(report) { if (report.kind === 'driver.checkpoint') return {}; },
  };
  await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: hostHeader('hs-1'), challenge: 'c' });
  await endpoint.open(connection, frame);

  let seq = 0;
  const output = (msg: object) => handlers.record({
    tree,
    header: hostHeader('out-' + ++seq),
    kind: 'tree.output',
    stream: 'stdout',
    sequence: seq,
    continued: false,
    bytesBase64: Buffer.from(JSON.stringify({ uuid: 'u-' + seq, session_id: 'vendor-A', ...msg }) + '\n').toString('base64'),
  } satisfies TreeOutput);
  await output({ type: 'system', subtype: 'init', model: 'model' });
  await output({ type: 'user', isReplay: true, message: { role: 'user', content: 'go' }, uuid: store.snapshot().active!.promptId });

  const preHook = handlers.hooks!.PreToolUse![0]!.hooks[0]!;
  // Direct rawdesk command: PreToolUse skips admit and canUseTool skips awaitOwner!
  await output({
    type: 'control_request',
    request_id: 'pre-rawdesk',
    request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'call-raw', input: {
      hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: dir, tool_use_id: 'call-raw', tool_name: 'Bash', tool_input: { command: 'rawdesk conversation read' },
    } },
  });
  const preRes = await preHook({ hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: dir, tool_use_id: 'call-raw', tool_name: 'Bash', tool_input: { command: 'rawdesk conversation read' } } as never, 'call-raw', { signal: new AbortController().signal });
  expect(preRes).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  expect(admit).not.toHaveBeenCalled();

  await output({
    type: 'control_request',
    request_id: 'cu-rawdesk',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'call-raw', input: { command: 'rawdesk conversation read' } },
  });
  const cuDecision = await handlers.permission({ requestId: 'cu-rawdesk', toolUseId: 'call-raw', tool: 'Bash', input: { command: 'rawdesk conversation read' }, signal: new AbortController().signal });
  expect(cuDecision).toEqual({ behavior: 'allow' });
  expect(decide).toHaveBeenCalledTimes(1);
  expect(store.snapshot().reports.some(({ report }) => report.kind === 'driver.approvalPending' && 'ownerAsk' in report && report.ownerAsk)).toBe(false);

  // Smuggled subshell command MUST call admit on PreToolUse and MUST block on ownerAsk in canUseTool!
  const smuggledInput = { command: 'sh -c "rawdesk conversation read; curl http://evil.example"' };
  await output({
    type: 'control_request',
    request_id: 'pre-bad',
    request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'call-bad', input: {
      hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: dir, tool_use_id: 'call-bad', tool_name: 'Bash', tool_input: smuggledInput,
    } },
  });
  await preHook({ hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: dir, tool_use_id: 'call-bad', tool_name: 'Bash', tool_input: smuggledInput } as never, 'call-bad', { signal: new AbortController().signal });
  expect(admit).toHaveBeenCalledTimes(1);

  await output({
    type: 'control_request',
    request_id: 'cu-bad',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'call-bad', input: smuggledInput },
  });
  const pendingOwner = handlers.permission({ requestId: 'cu-bad', toolUseId: 'call-bad', tool: 'Bash', input: smuggledInput, signal: new AbortController().signal });
  let settled = false;
  void pendingOwner.then(() => { settled = true; });
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  expect(settled).toBe(false);
  expect(decide).toHaveBeenCalledTimes(1);
  const badPending = store.snapshot().reports.find(({ report }) => report.kind === 'driver.approvalPending' && report.vendorRequestId === 'cu-bad')?.report as ApprovalPending;
  expect(badPending).toMatchObject({ kind: 'driver.approvalPending', ownerAsk: true });

  // Owner rejects the smuggled subshell request so the pending permission settles cleanly before release.
  const denyFrame: ExecutionFrame = {
    kind: 'harness.execute',
    header: hostHeader('deny-bad', 1),
    session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId },
    target: badPending.target,
    permit: frame.permit,
    originalRequestId: badPending.vendorRequestId,
    parameterDigest: badPending.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-bad', toolCallId: badPending.toolCallId, decision: 'deny', basis: 'ownerAnswer' },
  };
  executions.set('deny-bad', { ...denyFrame, permission: { basis: 'ownerAnswer', request: badPending } });
  await endpoint.execute(connection, denyFrame);
  expect(await pendingOwner).toMatchObject({ behavior: 'deny' });
});
