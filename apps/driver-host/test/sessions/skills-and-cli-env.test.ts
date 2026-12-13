import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoundInput, VendorRoundRef } from '@rawdesk/contracts/driver';
import { executionDigest, type ExecutionFrame, type LiveExecution, type SessionObservation } from '@rawdesk/contracts/harness';
type ClaudeSdkOptions = Parameters<NonNullable<sdk.SessionConfig['testQuery']>>[0]['options'];
import { AgyConnection } from '@rawdesk/driver-agy/acp';
import { type Fields as AgyFields } from '@rawdesk/driver-agy/events';
import { translateLine, type AppliedConfig, type ClaudeRound } from '@rawdesk/driver-claude/events';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CodexAppServer, initializeCodex, openCodexThread, type CodexStdio } from '@rawdesk/driver-codex/app-server';
import { type Fields as CodexFields } from '@rawdesk/driver-codex/events';
import { managedCliPathFromSearchPath } from '@rawdesk/process-platform/managed-cli';
import { claudeConfigurationDigest } from '../../src/claude-host.js';
import { codexBatchSkillPath, instanceSkillsRoot, stageInstanceSkills, stageTreeSkills } from '../../src/skills.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { setup as agyFixtureSetup, device as hostDevice, header as hostHeader } from './fixtures.js';

const agySessionFixture = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

const tempRoots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

it('stages built-in and role skills inside tree dir only, keeps Claude configurationDigest tree-stable, and wires Codex/agy', async () => {
  const root = tempDir('rd-skills-stage-');
  tempRoots.push(root);
  const fakeHome = join(root, 'home');
  const claudeGlobal = join(fakeHome, '.claude');
  const codexGlobal = join(fakeHome, '.codex');
  const geminiGlobal = join(fakeHome, '.gemini');
  const workspaceDir = join(root, 'workspace');
  const roleSkillSource = join(root, 'installed-skills/review-pr');
  const tree1 = join(root, 'instance/trees/launch-1111');
  const tree2 = join(root, 'instance/trees/launch-2222');
  for (const dir of [claudeGlobal, codexGlobal, geminiGlobal, workspaceDir, roleSkillSource, tree1, tree2]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(roleSkillSource, 'SKILL.md'), '---\nname: review-pr\ndescription: Review PR\n---\n# Review\n');
  vi.stubEnv('HOME', fakeHome);

  const staged1 = stageTreeSkills({
    treeDir: tree1,
    skills: [{ name: 'review-pr', packageId: 'pkg-review', installedPath: roleSkillSource }],
    forClaude: true,
  });
  const staged2 = stageTreeSkills({
    treeDir: tree2,
    skills: [{ name: 'review-pr', packageId: 'pkg-review', installedPath: roleSkillSource }],
    forClaude: true,
  });

  // 1. Neither HOME vendor dirs nor workspace cwd are touched.
  expect(readdirSync(claudeGlobal)).toEqual([]);
  expect(readdirSync(codexGlobal)).toEqual([]);
  expect(readdirSync(geminiGlobal)).toEqual([]);
  expect(readdirSync(workspaceDir)).toEqual([]);

  // 2. Tree-local skills & Claude plugin bundle contain rawdesk-batch + role skill.
  expect(existsSync(join(staged1.skillsRoot, 'rawdesk-batch/SKILL.md'))).toBe(true);
  expect(existsSync(join(staged1.skillsRoot, 'review-pr/SKILL.md'))).toBe(true);
  expect(staged1.claudePluginDir).toBe(join(tree1, 'claude-plugin'));
  const manifest = JSON.parse(readFileSync(join(staged1.claudePluginDir!, '.claude-plugin/plugin.json'), 'utf8')) as { name: string };
  expect(manifest.name).toBe('rawdesk');
  expect(existsSync(join(staged1.claudePluginDir!, 'skills/rawdesk-batch/SKILL.md'))).toBe(true);
  expect(existsSync(join(staged1.claudePluginDir!, 'skills/review-pr/SKILL.md'))).toBe(true);

  // 3. Claude SDK receives plugins: [{ type: 'local', path }] while excluding volatile --plugin-dir path from launch.args & configurationDigest.
  const launchDigests: string[] = [];
  for (const [idx, [treeDir, staged]] of ([[tree1, staged1], [tree2, staged2]] as const).entries()) {
    let capturedOptions: ClaudeSdkOptions | undefined;
    const mockQuery = vi.fn((req: { prompt: AsyncIterable<unknown>; options: ClaudeSdkOptions }) => {
      capturedOptions = req.options;
      return {
        initializationResult: vi.fn(async () => ({})),
        setMcpServers: vi.fn(async () => ({ added: ['rawdesk'], errors: {} })),
        async *[Symbol.asyncIterator]() {},
      };
    });
    const cfg = {
      accountRef: 'acct-1',
      accountConfigVersion: '1',
      executable: process.execPath,
      configDir: join(root, 'shared-claude-cfg'),
      model: 'claude-sonnet',
      authMode: 'subscription' as const,
      systemPrompt: 'prompt',
      settingsVersion: 'v1',
    };
    const claudeSess = sdk.startClaude({
      cwd: workspaceDir,
      configDir: cfg.configDir,
      executable: cfg.executable,
      environment: { RAWDESK_SESSION_TOKEN: 'tok', RAWDESK_INSTANCE: 'i1', RAWDESK_CLI: join(treeDir, 'bin/rawdesk') },
      plugins: [{ type: 'local', path: staged.claudePluginDir! }],
      systemPrompt: cfg.systemPrompt,
      testHome: fakeHome,
      testQuery: mockQuery as never,
    }, `00000000-0000-4000-8000-00000000001${idx}`, {
      tree: { launchId: `launch-${idx + 1}`, treeId: 'tree-1', treeGeneration: 1 },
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
    const args = claudeSess.launchEvidence()?.args ?? [];
    expect(args).toEqual(['--strict-mcp-config']);
    expect(args).not.toContain('--plugin-dir');
    expect(args).not.toContain(staged.claudePluginDir!);
    launchDigests.push(claudeConfigurationDigest(cfg, 'claude-sonnet', args));
    await claudeSess.finished.catch(() => {});
  }
  expect(launchDigests[0]).toBe(launchDigests[1]);

  // 4. Codex thread/start + thread/resume pin shell_environment_policy.set.* and send skills/extraRoots/set (tolerating -32601).
  const codexRequests: Array<{ method: string; params: CodexFields }> = [];
  let rejectExtraRoots = false;
  const codexIo: CodexStdio = {
    async request(method, params) {
      codexRequests.push({ method, params });
      if (method === 'skills/extraRoots/set' && rejectExtraRoots) {
        throw Error('{"code":-32601,"message":"Method not found"}');
      }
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
    RAWDESK_CLI: join(tree1, 'bin/rawdesk'),
    PATH: `${join(tree1, 'bin')}:/usr/bin:/bin`,
  };
  await openCodexThread(codexIo, {
    cwd: workspaceDir,
    developerInstructions: 'role prompt',
    skillRoots: [staged1.skillsRoot],
    shellEnv,
    roleMcp: { name: 'rawdesk', url: 'http://127.0.0.1:9/mcp' },
  });
  rejectExtraRoots = true;
  await openCodexThread({ ...codexIo }, {
    cwd: workspaceDir,
    developerInstructions: 'role prompt',
    skillRoots: [staged1.skillsRoot],
    shellEnv,
    roleMcp: { name: 'rawdesk', url: 'http://127.0.0.1:9/mcp' },
  }, 'th-1');

  expect(codexRequests.filter(r => r.method === 'skills/extraRoots/set').map(r => r.params))
    .toEqual([{ extraRoots: [staged1.skillsRoot] }, { extraRoots: [staged1.skillsRoot] }]);
  for (const method of ['thread/start', 'thread/resume']) {
    const req = codexRequests.find(r => r.method === method)!;
    expect(req.params.developerInstructions).toBe('role prompt');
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
    skillPaths: staged1.skillPaths,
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
  expect(appendText).toContain(staged1.skillPaths[0]!);
  expect(appendText).toContain(staged1.skillPaths[1]!);
  sendReply({ ...agySessionFixture.opened, id: openMsg.id });
  await initPromise;
});

it('deduplicates colliding skill dir names, clears removed skills when reusing a tree, and never fabricates RAWDESK_CLI without wrapperPath', () => {
  const root = tempDir('rd-skills-dedupe-');
  tempRoots.push(root);
  const srcA = join(root, 'src-a');
  const srcB = join(root, 'src-b');
  const srcC = join(root, 'src-c');
  const srcD = join(root, 'src-d');
  const treeDir = join(root, 'tree');
  for (const [dir, tag] of [[srcA, 'A'], [srcB, 'B'], [srcC, 'C'], [srcD, 'D']] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `# Skill ${tag}\n`);
  }

  const first = stageTreeSkills({
    treeDir,
    forClaude: true,
    skills: [
      { name: 'pr-审查', packageId: 'p1', installedPath: srcA },
      { name: 'pr-发布', packageId: 'p2', installedPath: srcB },
      { name: '纯中文', packageId: 'p3', installedPath: srcC },
      { name: 'skill-3', packageId: 'p4', installedPath: srcD },
    ],
  });

  // 1 built-in rawdesk-batch + 4 role skills -> 5 distinct files.
  expect(first.skillPaths).toHaveLength(5);
  const dirs = readdirSync(first.skillsRoot).sort();
  expect(dirs).toEqual(['pr', 'pr-2', 'rawdesk-batch', 'skill-3', 'skill-3-2']);
  expect(readFileSync(join(first.skillsRoot, 'pr/SKILL.md'), 'utf8')).toContain('Skill A');
  expect(readFileSync(join(first.skillsRoot, 'pr-2/SKILL.md'), 'utf8')).toContain('Skill B');
  expect(readFileSync(join(first.skillsRoot, 'skill-3/SKILL.md'), 'utf8')).toContain('Skill C');
  expect(readFileSync(join(first.skillsRoot, 'skill-3-2/SKILL.md'), 'utf8')).toContain('Skill D');

  // Re-staging the same reused tree removes dropped skills from both skillsRoot and claude-plugin/skills.
  const second = stageTreeSkills({
    treeDir,
    forClaude: true,
    skills: [{ name: 'only-one', packageId: 'p-only', installedPath: srcA }],
  });
  expect(readdirSync(second.skillsRoot).sort()).toEqual(['only-one', 'rawdesk-batch']);
  expect(readdirSync(join(second.claudePluginDir!, 'skills')).sort()).toEqual(['only-one', 'rawdesk-batch']);

  // Missing wrapperPath never fabricates RAWDESK_CLI from system PATH.
  expect(managedCliPathFromSearchPath(undefined)).toBeUndefined();

  // Case-insensitive & trailing-dot directory collisions (macOS APFS / Windows NTFS) never overwrite rawdesk-batch or sibling skills.
  const caseTree = join(root, 'case-tree');
  const caseSkills = [
    { name: 'RAWDESK-BATCH', packageId: 'p-batch', installedPath: srcA },
    { name: 'Review', packageId: 'p-rev-upper', installedPath: srcB },
    { name: 'review', packageId: 'p-rev-lower', installedPath: srcC },
    { name: 'foo.', packageId: 'p-foo-dot', installedPath: srcD },
    { name: 'foo', packageId: 'p-foo', installedPath: srcA },
  ];
  const caseTreeStaged = stageTreeSkills({ treeDir: caseTree, forClaude: true, skills: caseSkills });
  const caseDirs = readdirSync(caseTreeStaged.skillsRoot).sort();
  expect(caseDirs).toEqual(['RAWDESK-BATCH-2', 'Review', 'foo', 'foo-2', 'rawdesk-batch', 'review-2']);
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'rawdesk-batch/SKILL.md'), 'utf8')).toContain('rawdesk');
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'RAWDESK-BATCH-2/SKILL.md'), 'utf8')).toContain('Skill A');
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'Review/SKILL.md'), 'utf8')).toContain('Skill B');
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'review-2/SKILL.md'), 'utf8')).toContain('Skill C');
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'foo/SKILL.md'), 'utf8')).toContain('Skill D');
  expect(readFileSync(join(caseTreeStaged.skillsRoot, 'foo-2/SKILL.md'), 'utf8')).toContain('Skill A');

  const caseInstanceStaged = stageInstanceSkills({ rootDir: join(root, 'case-instance-skills'), skills: caseSkills });
  expect(readdirSync(caseInstanceStaged.skillsRoot).sort()).toEqual(caseDirs);
  expect(readFileSync(join(caseInstanceStaged.skillsRoot, 'Review/SKILL.md'), 'utf8')).toContain('Skill B');
  expect(readFileSync(join(caseInstanceStaged.skillsRoot, 'review-2/SKILL.md'), 'utf8')).toContain('Skill C');
});

it('treats rawdesk commands identically to other commands according to each Agent permission mode', async () => {
  // Codex untrusted asks owner for rawdesk commands just like any shell command.
  const codexReports: SessionObservation[] = [];
  const io: CodexStdio = {
    async request() { return { result: {}, evidence: { header: hostHeader('c'), sourceRef: 'raw:1', sequence: 1, observedAtMs: 1 } }; },
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: 'r' })),
    initialized: async () => {},
  };
  const { permit, round, tree, workspace } = agyFixtureSetup('pm', '1');
  const mail: RoundInput = {
    messageId: 'm-1',
    conversationId: 'c-1',
    body: 'go',
    workspace,
    recipients: [round.role],
    sender: { ...hostDevice, worldId: round.role.worldId, kind: 'role', subjectId: round.role.roleId },
  };
  const codexTarget: VendorRoundRef = { vendorSessionId: 'th-1', vendorConnectionGeneration: 1, vendorRoundId: 'turn-1', round };
  const intent = { kind: 'submit' as const, inputs: [mail] as [RoundInput] };
  const header = hostHeader('sub-1');
  const hostSession = { tree, vendorInstanceId: 'codex', driverLaunchId: 'host' };
  const cmdBase = { kind: 'harness.execute' as const, header, session: hostSession, permit, target: codexTarget, originalRequestId: 'open-1', intent };
  const live: LiveExecution = { ...cmdBase, parameterDigest: executionDigest(cmdBase) };
  const codexDriver = new CodexAppServer(io, {
    session: hostSession,
    accountRef: permit.binding.accountRef,
    vendorConnectionGeneration: 1,
    live: () => ({ link: { ...header, local: hostDevice, peer: hostDevice }, execution: live }),
    claim: () => undefined,
    bindTurn: () => {},
    lookupTurn: () => ({ target: codexTarget, consumptionId: 'cons-1' }),
    activeTurn: () => ({ target: codexTarget, consumptionId: 'cons-1' }),
    credential: () => 'v',
    report: r => codexReports.push(r),
    sessionEvent: () => {},
  }, 'th-1', 'start', undefined, 'gpt-5', undefined, 'auto');
  const codexObs = codexDriver.observe({
    id: 1,
    method: 'item/commandExecution/requestApproval',
    params: { kind: 'command', threadId: 'th-1', turnId: 'turn-1', itemId: 'call-1', command: 'rawdesk assignments list', reason: 'Outside sandbox' },
  }, { header: hostHeader('obs-1'), sourceRef: 'raw:1', sequence: 1, observedAtMs: 1 });
  expect(io.finishRequest).not.toHaveBeenCalled();
  expect(codexObs).toMatchObject([{ kind: 'driver.approvalPending', ownerAsk: true }]);
  expect(codexReports).toEqual([]);

  // agy default mode (ownerAsk) forwards rawdesk permission requests instead of auto-allowing.
  const written: AgyFields[] = [];
  let seq = 0;
  const agySession = { tree, vendorInstanceId: 'agy', driverLaunchId: 'host' };
  const agyTarget: VendorRoundRef = { vendorSessionId: 'agy-1', vendorConnectionGeneration: 1, vendorRoundId: 'turn-1', round };
  const agyBase = { kind: 'harness.execute' as const, header, session: agySession, permit, target: agyTarget, originalRequestId: 'open-1', intent };
  const agyFrame: ExecutionFrame = { ...agyBase, parameterDigest: executionDigest(agyBase) };
  const agy = new AgyConnection({
    session: agySession,
    vendorConnectionGeneration: 1,
    ownerAsk: true,
    authorize: () => ({ link: { ...header, local: hostDevice, peer: hostDevice }, live: agyFrame }),
    write: m => written.push(m),
    disconnect: () => {},
  });
  const agyInput = (frame: unknown) => agy.observe({
    kind: 'tree.output',
    tree,
    header: hostHeader('agy-' + ++seq),
    sequence: seq,
    stream: 'stdout',
    continued: false,
    bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
  });
  expect(agy.initialize()).toBe(1);
  agyInput(agySessionFixture.initialize);
  const openId = agy.open({ cwd: '/work', rolePrompt: '', skillPaths: [], mcpServers: [] });
  const opened = agySessionFixture.opened as { result: { models: AgyFields } };
  agyInput({ jsonrpc: '2.0', id: openId, result: { sessionId: 'agy-1', models: opened.result.models } });
  const executing = agy.execute(agyFrame);
  const obs = agyInput({
    jsonrpc: '2.0',
    id: 99,
    method: 'session/request_permission',
    params: {
      sessionId: 'agy-1',
      toolCall: { toolCallId: 'tc-1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'rawdesk assignments list' } },
      options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
    },
  });
  expect(written.some(m => m.id === 99)).toBe(false);
  expect(obs).toContainEqual(expect.objectContaining({
    kind: 'permission',
    request: expect.objectContaining({ kind: 'driver.approvalPending', ownerAsk: true }),
  }));
  await executing.catch(() => {});

  // Claude asking mode (default) asks owner for rawdesk Bash commands identically to ordinary Bash commands.
  const claudeRound = {
    live: {
      target: { vendorSessionId: 'c-1', vendorConnectionGeneration: 1, vendorRoundId: 'turn-1', round },
      pendingRequests: [],
    },
  } as unknown as ClaudeRound;
  const applied = {
    cwd: '/tmp',
    tree,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' },
    accountRef: permit.binding.accountRef,
    accountConfigVersion: '1',
    settingsVersion: 'v1',
    driverVersion: '1',
    permissionMode: 'default',
  } as unknown as AppliedConfig;
  const claudeObs = translateLine(claudeRound, applied, {
    type: 'control_request',
    request_id: 'cr-1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-1', input: { command: 'rawdesk assignments list' } },
  } as never, 1, 1);
  expect(claudeObs).toMatchObject([{ kind: 'driver.approvalPending', ownerAsk: true }]);
});

it('forwards Codex vendorAdapter skillRoots unconditionally to skills/extraRoots/set and keeps developerInstructions equal to systemPrompt', async () => {
  const root = tempDir('rd-codex-adapter-');
  tempRoots.push(root);
  const { skillsRoot, skillPaths } = stageInstanceSkills({ rootDir: join(root, 'staged-skills') });
  const description = readFileSync(skillPaths[0]!, 'utf8').split('\n').find(line => line.startsWith('description:'));
  expect(description).toContain('批量操作脚本');
  expect(description).toContain('原生 MCP 操作无需读取');
  expect(description).toContain('test -f "$RAWDESK_BATCH_SKILL" && cat "$RAWDESK_BATCH_SKILL"');
  expect(description).not.toContain('~/.agents');
  const shellEnv = {
    RAWDESK_BATCH_SKILL: '/previous/role/SKILL.md',
    RAWDESK_CLI: join(root, 'bin/rawdesk'),
    PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
  };
  const outgoing: CodexFields[] = [];
  let seq = 0;
  let adapter!: ReturnType<typeof vendorAdapter>;
  const emitReply = (frame: unknown) => adapter.observe({
    kind: 'tree.output',
    tree: { launchId: 'launch-codex-1', treeId: 't1', treeGeneration: 1 },
    header: hostHeader('codex-' + ++seq),
    sequence: seq,
    stream: 'stdout',
    continued: false,
    bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
  }, { header: hostHeader('codex-' + seq), sequence: seq, sourceRef: 'raw/' + seq, observedAtMs: seq });

  adapter = vendorAdapter('codex', {
    session: { tree: { launchId: 'launch-codex-1', treeId: 't1', treeGeneration: 1 }, vendorInstanceId: 'vi-codex', driverLaunchId: 'host-codex' },
    accountRef: 'acct-codex',
    cwd: root,
    systemPrompt: 'role prompt',
    url: 'http://127.0.0.1:9/mcp',
    skillPaths,
    skillRoots: [skillsRoot],
    shellEnv,
    milestone: async () => {},
    report: () => {},
    live() { throw Error('unused'); },
    async write(msg) {
      outgoing.push(msg);
      if (msg.id === undefined) return;
      const reply = msg.method === 'initialize'
        ? { userAgent: 'fixture' }
        : msg.method === 'skills/extraRoots/set'
          ? {}
          : msg.method === 'thread/start'
            ? { thread: { id: 'th-adapter' } }
            : undefined;
      if (reply !== undefined) queueMicrotask(() => emitReply({ id: msg.id, result: reply }));
    },
  });

  const ready = await adapter.initialize();
  expect(ready.sessionId).toBe('th-adapter');
  expect(outgoing.filter(m => m.method === 'skills/extraRoots/set').map(m => m.params)).toEqual([{ extraRoots: [skillsRoot] }]);
  const startMsg = outgoing.find(m => m.method === 'thread/start')!;
  expect(startMsg.params).toMatchObject({
    developerInstructions: 'role prompt',
    config: {
      'shell_environment_policy.set.RAWDESK_CLI': shellEnv.RAWDESK_CLI,
      'shell_environment_policy.set.RAWDESK_BATCH_SKILL': join(skillsRoot, 'rawdesk-batch/SKILL.md'),
      'shell_environment_policy.set.PATH': shellEnv.PATH,
    },
  });
});

it('shares immutable instanceSkillsRoot snapshots across trees, isolates modified skill digests, preserves executables, and skips directory symlink loops', () => {
  const root = tempDir('rd-stable-skills-');
  tempRoots.push(root);
  expect(instanceSkillsRoot(join(root, 'inst/trees/launch-1/driver.json'))).toBe(resolve(root, 'inst/staged-skills'));
  expect(instanceSkillsRoot(join(root, 'inst/trees/launch-2/driver.json'))).toBe(resolve(root, 'inst/staged-skills'));
  expect(instanceSkillsRoot(join(root, 'single-fixture/driver.json'))).toBe(resolve(root, 'single-fixture/staged-skills'));

  const stagingRoot = join(root, 'inst/staged-skills');
  const dirSkill = join(root, 'role-skills/review-pr');
  const singleFile = join(root, 'role-skills/quick-note.md');
  mkdirSync(join(dirSkill, 'references'), { recursive: true });
  mkdirSync(join(dirSkill, 'scripts'), { recursive: true });
  writeFileSync(join(dirSkill, 'SKILL.md'), '# Review PR v1\n');
  writeFileSync(join(dirSkill, 'references/guide.md'), 'Checklist body\n');
  writeFileSync(join(dirSkill, 'scripts/run.sh'), '#!/bin/sh\necho ok\n');
  if (process.platform !== 'win32') {
    chmodSync(join(dirSkill, 'scripts/run.sh'), 0o755);
    symlinkSync('..', join(dirSkill, 'loop'), 'dir');
  }
  writeFileSync(singleFile, '# Quick Note\n');

  const skills = [
    { name: 'review-pr', packageId: 'pkg-dir', installedPath: dirSkill },
    { name: 'single-note', packageId: 'pkg-file', installedPath: singleFile },
  ];
  const first = stageInstanceSkills({ rootDir: stagingRoot, skills });
  const second = stageInstanceSkills({ rootDir: stagingRoot, skills: [...skills, ...skills] });
  expect(second).toEqual(first);
  expect(first.skillPaths).toEqual([
    join(first.skillsRoot, 'rawdesk-batch/SKILL.md'),
    join(first.skillsRoot, 'review-pr/SKILL.md'),
    join(first.skillsRoot, 'single-note/SKILL.md'),
  ]);
  expect(readFileSync(join(first.skillsRoot, 'review-pr/references/guide.md'), 'utf8')).toBe('Checklist body\n');
  expect(existsSync(join(first.skillsRoot, 'review-pr/loop'))).toBe(false);
  if (process.platform !== 'win32') {
    expect((statSync(join(first.skillsRoot, 'review-pr/scripts/run.sh')).mode & 0o111) !== 0).toBe(true);
  }

  // Existing .ready snapshot is reused without deleting or overwriting in place.
  const keepMarker = join(first.skillsRoot, '..', 'reused-sentinel');
  writeFileSync(keepMarker, 'ok');
  const third = stageInstanceSkills({ rootDir: stagingRoot, skills });
  expect(third).toEqual(first);
  expect(existsSync(keepMarker)).toBe(true);

  // Content change switches digest cleanly while keeping the previous snapshot untouched.
  writeFileSync(join(dirSkill, 'SKILL.md'), '# Review PR v2\n');
  const updated = stageInstanceSkills({ rootDir: stagingRoot, skills });
  expect(updated.skillsRoot).not.toBe(first.skillsRoot);
  expect(codexBatchSkillPath([updated.skillsRoot], updated.skillPaths)).toBe(updated.skillPaths[0]);
  expect(codexBatchSkillPath([updated.skillsRoot], first.skillPaths)).toBe('');
  expect(codexBatchSkillPath([updated.skillsRoot], updated.skillPaths.slice(1))).toBe('');
  if (process.platform !== 'win32') {
    const stale = join(root, 'another-snapshot');
    mkdirSync(stale);
    symlinkSync(join(first.skillsRoot, 'rawdesk-batch'), join(stale, 'rawdesk-batch'), 'dir');
    expect(codexBatchSkillPath([stale], [join(stale, 'rawdesk-batch/SKILL.md')])).toBe('');
  }
  rmSync(updated.skillPaths[0]!);
  expect(codexBatchSkillPath([updated.skillsRoot], updated.skillPaths)).toBe('');
  expect(readFileSync(join(first.skillsRoot, 'review-pr/SKILL.md'), 'utf8')).toBe('# Review PR v1\n');
  expect(readFileSync(join(updated.skillsRoot, 'review-pr/SKILL.md'), 'utf8')).toBe('# Review PR v2\n');
});
