import { execFile, execFileSync, fork } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify as verifySig } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, macOSLayout, type InstanceConfiguration, type WorldAddress } from '@rawdesk/contracts/base';
import { desktopEnrollmentBytes, ownerOperationBytes, type OwnerChallenge, type SettingsChange } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { createSystemKeys } from '../../src/native-owner/key-agent.js';
import { ownerReply } from '../../src/native-owner/helper.js';
import { bindOwnerClient } from '../../src/native-owner/service.js';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(pkgRoot, '../..');
const nativeDir = join(pkgRoot, 'native/owner');
const swiftBin = join(pkgRoot, 'target/test/task-s1owner/confirmation-proof');
const testVaultSource = join(pkgRoot, 'test/stage-3/slice-i13/test-vault.cc');
const engineRequire = createRequire(join(repoRoot, 'apps/engine/package.json'));
const { engineAt, listenLocal, socketDirectory } = engineRequire('@rawdesk/device-transport/local') as {
  engineAt(endpoint: { instanceId: string; instanceRoot: string }, launch: string): {
    query(req: object): Promise<Record<string, unknown>>;
    command(req: object): Promise<Record<string, unknown>>;
  };
  listenLocal(endpoint: { instanceId: string; instanceRoot: string }, role: string, handler: () => AsyncGenerator<unknown>): Promise<{ close(): Promise<void> }>;
  socketDirectory(endpoint: { instanceId: string; instanceRoot: string }): string;
};

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function compileNativeAddon(dir: string) {
  const gyp = JSON.parse(readFileSync(join(nativeDir, 'binding.gyp'), 'utf8')) as {
    targets: Array<{ actions?: Array<{ action_name: string; action: string[] }> }>;
  };
  const embedAction = gyp.targets[0]!.actions!.find(item => item.action_name === 'embed_owner_review')!;
  const headerPath = join(dir, 'review-source.h');
  execFileSync(process.execPath, embedAction.action.slice(1).map(arg => arg === '<@(_outputs)' ? headerPath : arg), { cwd: nativeDir });
  const addonPath = join(dir, 'rawdesk_owner.node');
  const approvalFlag = join(dir, 'cpp-approved');
  const reviewLog = join(dir, 'cpp-review.log');
  execFileSync('/usr/bin/xcrun', [
    'clang++', '-std=c++20', '-bundle', '-undefined', 'dynamic_lookup',
    '-I' + join(dirname(process.execPath), '../include/node'), '-I' + nativeDir, '-I' + dir,
    '-DI13_APPROVAL=' + JSON.stringify(approvalFlag), '-DI13_REVIEW=' + JSON.stringify(reviewLog),
    join(nativeDir, 'binding.cc'), testVaultSource, '-o', addonPath,
  ]);
  writeFileSync(approvalFlag, '');
  writeFileSync(reviewLog, '');
  const addon = createRequire(import.meta.url)(addonPath);
  return { keys: createSystemKeys(addon), approvalFlag, reviewLog };
}

// Install the built CLI alongside a rawdesk-owner wrapper backed by the rebuilt RawDeskKeyAgent binary.
function installCliWithSwiftSigner(dir: string, root: string) {
  const app = join(dir, 'apps/cli');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  cpSync(join(repoRoot, 'apps/cli/target/src'), join(app, 'target/src'), { recursive: true });
  cpSync(join(repoRoot, 'apps/cli/package.json'), join(app, 'package.json'));
  symlinkSync(join(repoRoot, 'apps/cli/node_modules'), join(app, 'node_modules'), 'dir');

  const keyFile = join(dir, 'cli-control-key.json');
  const modeFile = join(root, 'cli-presence-mode.json');
  const promptsLog = join(root, 'cli-prompts.log');
  writeFileSync(modeFile, JSON.stringify({ error: undefined }));
  writeFileSync(promptsLog, '');

  const wrapper = [
    '#!' + process.execPath,
    'const { execFileSync } = require("node:child_process");',
    'const { createHash, createPrivateKey, generateKeyPairSync, sign } = require("node:crypto");',
    'const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");',
    'const [, , instanceId, instanceRoot, action] = process.argv;',
    `const swiftBin = ${JSON.stringify(swiftBin)};`,
    `const keyFile = ${JSON.stringify(keyFile)};`,
    `const modeFile = ${JSON.stringify(modeFile)};`,
    `const promptsLog = ${JSON.stringify(promptsLog)};`,
    'const stdinText = readFileSync(0, "utf8");',
    'const { error: presenceError } = JSON.parse(readFileSync(modeFile, "utf8"));',
    'if (action === "enroll") {',
    '  const proof = JSON.parse(execFileSync(swiftBin, [], { input: JSON.stringify({ enroll: "", instanceId, ...(presenceError && { presenceError }) }), encoding: "utf8" }));',
    '  if (proof.prompt) appendFileSync(promptsLog, proof.prompt + "\\n---\\n");',
    '  if (proof.error) { console.log(JSON.stringify({ error: proof.error })); process.exit(0); }',
    '  let stored = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : undefined;',
    '  if (!stored) {',
    '    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });',
    '    const jwk = publicKey.export({ format: "jwk" });',
    '    const point = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);',
    '    stored = { registration: { controlId: "owner", publicKey: point.toString("base64") }, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) };',
    '    writeFileSync(keyFile, JSON.stringify(stored));',
    '  }',
    '  console.log(JSON.stringify({ registration: stored.registration }));',
    '} else {',
    '  const packet = JSON.parse(stdinText);',
    '  const proof = JSON.parse(execFileSync(swiftBin, [], { input: JSON.stringify({ challenge: packet.challenge, instanceRoot, packet: { details: packet.details, ...(packet.binding !== undefined && { binding: packet.binding }) }, ...(presenceError && { presenceError }) }), encoding: "utf8" }));',
    '  if (proof.prompt) appendFileSync(promptsLog, proof.prompt + "\\n---\\n");',
    '  if (!proof.signed || !proof.bytes) { console.log(JSON.stringify({ error: proof.error || "OWNER_KEY_UNAVAILABLE" })); process.exit(0); }',
    '  const stored = JSON.parse(readFileSync(keyFile, "utf8"));',
    '  const signature = sign("sha256", Buffer.from(proof.bytes, "base64"), createPrivateKey(stored.privateKey)).toString("base64");',
    '  console.log(JSON.stringify({ signature }));',
    '}',
  ].join('\n');
  writeFileSync(join(dir, 'bin/rawdesk-owner'), wrapper, { mode: 0o755 });

  return {
    cliEntry: join(app, 'target/src/main.js'),
    modeFile,
    promptsLog,
    setMode: (error?: string) => writeFileSync(modeFile, JSON.stringify({ error })),
  };
}

async function startEngine(dir: string, instanceId: string, worldId: string, setupDb?: (db: DatabaseSync, world: WorldAddress) => void) {
  const instance = { deviceId: 'mac-owner', instanceId };
  const world = { ...instance, worldId };
  const root = macOSLayout.instanceRoot(dir, instanceId);
  const endpoint = { instanceId, instanceRoot: root };
  const launch = randomUUID();
  const dbPath = macOSLayout.worldDatabase(root, worldId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const { openWorldDatabase } = engineRequire('@rawdesk/sqlite-store/world-db') as {
    openWorldDatabase(opts: { path: string; world: WorldAddress }): DatabaseSync;
  };
  const db = openWorldDatabase({ path: dbPath, world });
  const putOrgRow = db.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)');
  putOrgRow.run('organization.world', world.worldId, JSON.stringify({
    world, organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, relations: [] } },
  }));
  putOrgRow.run('organization.node', 'sales', JSON.stringify({
    organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
      values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'sales' } } },
  }));
  setupDb?.(db, world);
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));

  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: dir };
  const child = fork(join(repoRoot, 'apps/engine/target/src/main.js'), ['--instance=' + instanceId],
    { cwd: root, execArgv: [], env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const ready = Promise.race([once(child, 'message'), closed.then(() => { throw new Error(stderr); })]);
  child.send({ instance, endpoint, launch, presets: '', previous: [], buildId: instanceId,
    build: { buildId: instanceId, artifactDigest: '1'.repeat(64) } });
  await ready;
  const listener = await listenLocal(endpoint, 'supervisor', async function* () { yield { ...instance, engineLaunchId: launch }; });

  return {
    instance, world, root, endpoint, launch, db, dbPath,
    stop: async () => {
      await listener.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      db.close();
      if (existsSync(root)) rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    },
  };
}

it.runIf(process.platform === 'darwin')('runs real CLI confirmation saves, desktop budget-only exempt saves, and cleared grant-mail re-signing', async () => {
  testFixture('confirmation-proof');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rd-g07-e2e-')));
  let cleanupEngine: (() => Promise<void>) | undefined;
  let cleanupDesktopEngine: (() => Promise<void>) | undefined;
  let cleanupClearedEngine: (() => Promise<void>) | undefined;
  try {
    // 1. CLI + confirmation-requiring batch save + standalone per-device/resource grants through real CLI & Engine.
    const runtime = await startEngine(dir, 'test', 'sample');
    cleanupEngine = runtime.stop;
    const { world, instance, root, endpoint, launch, db } = runtime;
    const cli = installCliWithSwiftSigner(dir, root);
    const { keys: cppKeys } = compileNativeAddon(dir);

    const runCli = (args: string[]) => new Promise<{ code: number; output: string }>((resolveReply, rejectReply) => {
      execFile(process.execPath, [cli.cliEntry, '--instance=test', 'owner', ...args, '--world', 'sample', '--json'],
        { env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: dir, RAWDESK_INSTANCE: 'test', RAWDESK_INSTANCE_ROOT: root } },
        (error, stdout, errText) => {
          if (!stdout.trim()) return rejectReply(new Error(errText || String(error)));
          resolveReply({ code: Number(error?.code ?? 0), output: stdout.trim() });
        });
    });

    const nodeScope = { kind: 'node', scopeId: 'sales', currency: 'USD' } as const;
    const devMac = instance;
    const devExec = { deviceId: 'exec-node', instanceId: 'worker-2' };
    const grantMac = { scope: 'node' as const, worldId: 'sample', scopeId: 'sales', execution: devMac, credentialRef: 'api-key', granted: true };
    const grantExec = { scope: 'node' as const, worldId: 'sample', scopeId: 'sales', execution: devExec, credentialRef: 'api-key', granted: true };
    const grantBrowser = { scope: 'node' as const, worldId: 'sample', scopeId: 'sales', execution: devExec, credentialRef: 'browser-id',
      resourceKind: 'browserIdentity' as const, granted: true };
    const rule = { ruleId: 'merge-main', operation: 'git.merge', repository: 'studio/app', targetBranch: 'main' };

    const batchChanges: SettingsChange[] = [
      { method: 'budget.setLimit', expectedVersion: 0, before: { limit: { scope: nodeScope, limit: null } },
        params: { limit: { scope: nodeScope, limit: 1_500_000 } } },
      { method: 'privacy.setGrant', expectedVersion: 0, before: { grant: { ...grantMac, granted: false } }, params: { grant: grantMac } },
      { method: 'approvals.setRules', expectedVersion: 0, before: { rules: [] }, params: { rules: [rule] } },
      { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false },
        params: { enabled: true, sound: true } },
    ];

    const rowCount = (domain: string, targetDb = db) =>
      Number((targetDb.prepare('SELECT COUNT(*) AS count FROM current_rows WHERE domain=?').get(domain) as { count: number }).count);

    // Cancel on CLI leaves zero writes.
    cli.setMode('OWNER_CANCELLED');
    const cancelled = await runCli(['apply-settings', '--params', JSON.stringify({ changes: batchChanges })]);
    expect(cancelled.code).toBe(1);
    expect(JSON.parse(cancelled.output)).toEqual({ status: 'cancelled' });
    for (const domain of ['budget.limit', 'privacy.grant', 'approvals.rules', 'notifications.settings', 'owner.decision']) {
      expect(rowCount(domain)).toBe(0);
    }

    // Legacy business shape & target replacement fail with zero writes.
    cli.setMode(undefined);
    const badBatch = await runCli(['apply-settings', '--params', JSON.stringify({
      changes: [{ method: 'budget.setLimit', expectedVersion: 0,
        before: { limit: { scope: { kind: 'business', scopeId: 'sales', currency: 'USD' }, limit: null } },
        params: { limit: { scope: { kind: 'business', scopeId: 'sales', currency: 'USD' }, limit: 100 } } }],
    })]);
    expect(badBatch.code).not.toBe(0);
    const replacedBatch = await runCli(['apply-settings', '--params', JSON.stringify({
      changes: [{ ...batchChanges[0], params: { limit: { scope: { ...nodeScope, scopeId: 'other' }, limit: 1_500_000 } } }],
    })]);
    expect(replacedBatch.code).not.toBe(0);
    expect(rowCount('budget.limit')).toBe(0);

    // Valid CLI batch apply-settings passes rebuilt RawDeskKeyAgent review and commits cleanly.
    const appliedBatch = await runCli(['apply-settings', '--params', JSON.stringify({ changes: batchChanges })]);
    expect(appliedBatch.code, appliedBatch.output).toBe(0);
    expect(JSON.parse(appliedBatch.output)).toMatchObject({ status: 'applied', result: { versions: [1, 1, 1, 1] } });
    expect(rowCount('owner.decision')).toBe(1);
    expect(readFileSync(cli.promptsLog, 'utf8')).toContain('节点「sales」预算上限从不限改为1.5 USD');

    // CLI standalone per-device credential grant & browserIdentity grant go through Services.swift -> reviewChallenge.
    const appliedExecGrant = await runCli(['set-grant', '--expected-version', '0', '--params', JSON.stringify({ grant: grantExec })]);
    expect(appliedExecGrant.code, appliedExecGrant.output).toBe(0);
    expect(JSON.parse(appliedExecGrant.output)).toMatchObject({ status: 'applied', result: { version: 1 } });

    const appliedBrowser = await runCli(['set-grant', '--expected-version', '0', '--params', JSON.stringify({ grant: grantBrowser })]);
    expect(appliedBrowser.code, appliedBrowser.output).toBe(0);
    expect(JSON.parse(appliedBrowser.output)).toMatchObject({ status: 'applied', result: { version: 1 } });

    // CLI set-limit update on node scope verifies expectedVersion=1 -> 2.
    const appliedLimitUpdate = await runCli(['set-limit', '--expected-version', '1',
      '--params', JSON.stringify({ limit: { scope: nodeScope, limit: 2_500_000 } })]);
    expect(appliedLimitUpdate.code, appliedLimitUpdate.output).toBe(0);
    expect(JSON.parse(appliedLimitUpdate.output)).toMatchObject({ status: 'applied', result: { version: 2 } });

    // Exercise CLI owner.js path directly against compiled Windows/Linux C++ binding.cc addon.
    const { runOwnerCli } = engineRequire(join(dir, 'apps/cli/target/src/owner.js')) as {
      runOwnerCli(args: string[], check: (id: string) => void, services: Record<string, unknown>): Promise<unknown>;
    };
    const cppConfig: InstanceConfiguration = { address: instance, kind: 'test', mode: 'world' };
    const cppClientRoot = join(dir, 'cpp-cli', 'test');
    mkdirSync(cppClientRoot, { recursive: true });
    const cppNative = bindOwnerClient(cppConfig, cppClientRoot,
      { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => cppKeys) });
    const cppRecord = await cppNative.ensureRegistration();
    const badChallenge: OwnerChallenge = {
      world, controlId: cppRecord.controlId, challengeId: 'c-bad', expiresAtMs: Number.MAX_SAFE_INTEGER,
      request: { operation: 'privacy.setGrant', targetId: 'privacy.grant:node:sample:other:exec-node:worker-2:api-key',
        targetVersion: 1, operationDigest: sha256(ownerOperationBytes({ method: 'privacy.setGrant', target: world, expectedVersion: 1,
          params: { grant: { ...grantExec, granted: false } } })) },
    };
    await expect(cppNative.confirm(badChallenge, ownerOperationBytes({ method: 'privacy.setGrant', target: world, expectedVersion: 1,
      params: { grant: { ...grantExec, granted: false } } }))).rejects.toThrow('OWNER_DIGEST_MISMATCH');

    // Run real apps/cli runOwnerCli against C++ binding.cc (review-source.h) + real SQLite world writer on a fresh control key.
    const { openWorldDatabase: openCppCliDb } = engineRequire('@rawdesk/sqlite-store/world-db') as {
      openWorldDatabase(opts: { path: string; world: WorldAddress }): DatabaseSync;
    };
    const { worldTransactions: cppTx } = engineRequire('@rawdesk/sqlite-store/writer') as {
      worldTransactions(db: DatabaseSync, world: WorldAddress): unknown;
    };
    const { issueOwnerChallenge: cppChallenge, executeSetGrant: cppExecGrant } = engineRequire('@rawdesk/command-runtime/owner-authorize') as {
      issueOwnerChallenge: Function; executeSetGrant: Function;
    };
    const cppDb = openCppCliDb({ path: ':memory:', world });
    try {
      const putCppOrgRow = cppDb.prepare('INSERT INTO current_rows (domain, id, version, value_json, commit_sequence) VALUES (?, ?, 1, ?, 0)');
      putCppOrgRow.run('organization.world', world.worldId, JSON.stringify({
        world, organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId }, relations: [] } },
      }));
      putCppOrgRow.run('organization.node', 'sales', JSON.stringify({
        organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
          values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'sales' } } },
      }));
      const cppWriter = cppTx(cppDb, world);
      const cppPoint = Buffer.from(cppRecord.publicKey, 'base64');
      const cppRegistered = {
        address: instance, controlId: cppRecord.controlId,
        publicKey: createPublicKey({ format: 'jwk', key: {
          kty: 'EC', crv: 'P-256', x: cppPoint.subarray(1, 33).toString('base64url'), y: cppPoint.subarray(33).toString('base64url'),
        } }),
      };
      const cppOwner = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      const cppReceipt = await runOwnerCli(['owner', 'set-grant', '--instance', 'test', '--world', 'sample', '--expected-version', '0',
        '--params', JSON.stringify({ grant: grantExec })], () => {}, {
        connectLocal: async () => ({
          instance,
          query: async () => { throw new Error('unexpected query'); },
          subscribe: async () => { throw new Error('unexpected subscribe'); },
          command: async (cmd: { method: string }) => cmd.method === 'owner.challenge'
            ? cppChallenge(cppWriter, cmd, cppOwner, cppRegistered)
            : cppExecGrant(cppWriter, cmd, cppOwner, cppRegistered),
        }),
        connectSupervisor: async () => { throw new Error('unexpected supervisor'); },
        ensureOwnerRegistration: async () => { await cppNative.ensureRegistration(); },
        signOwnerChallenge: async (_ep: unknown, ch: OwnerChallenge, details: string, binding?: string) =>
          cppNative.confirm(ch, details, binding),
      });
      expect(cppReceipt).toMatchObject({ status: 'applied', result: { version: 1 } });
    } finally { cppDb.close(); }

    await cleanupEngine();
    cleanupEngine = undefined;

    // 2. Desktop budget-only exempt path enrolled with rebuilt macOS RawDeskKeyAgent & C++ binding.cc.
    const credential = randomBytes(32);
    const credDigest = sha256(credential);
    const macEnroll = JSON.parse(execFileSync(swiftBin, [], {
      input: JSON.stringify({ enroll: credDigest, instanceId: 'dev-g07' }), encoding: 'utf8',
    })) as { signed: boolean; prompt: string; record: { controlId: string; publicKey: string; endorsement: string } };
    expect(macEnroll.signed).toBe(true);
    expect(macEnroll.prompt).toContain('为开发实例「dev-g07」登记预算凭据');

    // Cross-check C++ binding.cc desktop enrollment on Windows/Linux addon too.
    const cppDeskRoot = join(dir, 'cpp-desk', 'dev-g07');
    mkdirSync(cppDeskRoot, { recursive: true });
    const cppDesk = bindOwnerClient({ address: { deviceId: 'mac-owner', instanceId: 'dev-g07' }, kind: 'test', mode: 'world' },
      cppDeskRoot, { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => cppKeys) });
    const cppEnroll = await cppDesk.enrollDesktop(credDigest);
    expect(verifySig('sha256', Buffer.from(desktopEnrollmentBytes(cppEnroll.controlId, credDigest)),
      createPublicKey({ format: 'jwk', key: {
        kty: 'EC', crv: 'P-256',
        x: Buffer.from(cppEnroll.publicKey, 'base64').subarray(1, 33).toString('base64url'),
        y: Buffer.from(cppEnroll.publicKey, 'base64').subarray(33).toString('base64url'),
      } }), Buffer.from(cppEnroll.endorsement, 'base64'))).toBe(true);

    const desktopRuntime = await startEngine(dir, 'dev-g07', 'sample');
    cleanupDesktopEngine = desktopRuntime.stop;
    writeFileSync(join(desktopRuntime.root, 'owner-control.json'), JSON.stringify({
      controlId: macEnroll.record.controlId, publicKey: macEnroll.record.publicKey,
    }));
    const desktopAuth = { credential: credential.toString('hex'), endorsement: macEnroll.record.endorsement };
    const desktopEngine = engineAt(desktopRuntime.endpoint, desktopRuntime.launch);

    const budgetOnly = await desktopEngine.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'owner.applySettings', target: desktopRuntime.world,
      params: {
        changes: [
          { method: 'budget.setLimit', expectedVersion: 0, before: { limit: { scope: nodeScope, limit: null } },
            params: { limit: { scope: nodeScope, limit: 2_000_000 } } },
          { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false },
            params: { enabled: true, sound: false } },
        ],
        desktop: desktopAuth,
      },
    });
    expect(budgetOnly).toMatchObject({ status: 'applied', result: { versions: [1, 1] } });
    expect(rowCount('owner.desktopAuthorization', desktopRuntime.db)).toBe(1);

    // Confirmation-requiring changes in the desktop exempt channel are denied with zero writes.
    await expect(desktopEngine.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'owner.applySettings', target: desktopRuntime.world,
      params: {
        changes: [
          { method: 'privacy.setGrant', expectedVersion: 0,
            before: { grant: { ...grantMac, execution: desktopRuntime.instance, granted: false } },
            params: { grant: { ...grantMac, execution: desktopRuntime.instance } } },
        ],
        desktop: desktopAuth,
      },
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED', location: 'params.changes[0].proof' } });
    expect(rowCount('privacy.grant', desktopRuntime.db)).toBe(0);

    // Stale expectedVersion on desktop budget-only save rejects with WRITE_CONFLICT and leaves version 1 intact.
    await expect(desktopEngine.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'owner.applySettings', target: desktopRuntime.world,
      params: {
        changes: [{ method: 'budget.setLimit', expectedVersion: 0, before: { limit: { scope: nodeScope, limit: null } },
          params: { limit: { scope: nodeScope, limit: 3_000_000 } } }],
        desktop: desktopAuth,
      },
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    await cleanupDesktopEngine();
    cleanupDesktopEngine = undefined;

    // 3. Reusing an instance whose grant notification mail transport rows are cleared:
    // re-run confirmation & signing specifying target, expectedVersion, and deviceId.
    const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
      worldTransactions(db: DatabaseSync, world: WorldAddress): {
        commit(command: object, caller: object, run: (tx: {
          readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
          apply(changes: { rows?: unknown[] }): void;
        }) => { status: 'applied'; result: object }): unknown;
      };
    };
    const { requestGrantItem } = engineRequire('@rawdesk/owner-inbox/item') as {
      requestGrantItem(tx: unknown, scope: unknown, version: number, source: unknown, unavailable: boolean): { itemId: string; rows: unknown[] };
    };

    const { privateKey: ctrlPriv, publicKey: ctrlPub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = ctrlPub.export({ format: 'jwk' });
    const ctrlPoint = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
    const clearedControl = { controlId: 'owner', publicKey: ctrlPoint.toString('base64') };

    const grantDev1Scope = { scope: 'node' as const, worldId: 'sample', scopeId: 'sales',
      execution: { deviceId: 'device-1', instanceId: 'exec-1' }, credentialRef: 'vault-token' };
    const grantDev2Scope = { scope: 'node' as const, worldId: 'sample', scopeId: 'sales',
      execution: { deviceId: 'device-2', instanceId: 'exec-2' }, credentialRef: 'vault-token' };
    let clearedDev2ItemId = '';
    let clearedDev1ItemId = '';

    const clearedHome = join(dir, 'cleared-home');
    mkdirSync(clearedHome, { recursive: true });
    const clearedRuntime = await startEngine(clearedHome, 'test', 'sample', (seededDb, seededWorld) => {
      const writer = worldTransactions(seededDb, seededWorld);
      const role = { ...seededWorld, roleId: 'worker' };
      const msg1 = 'msg-grant-1';
      const msg2 = 'msg-grant-2';
      // Populate grant notification mail rows + grant v1 for device-1 + pending grant inbox items for device-1 and device-2.
      writer.commit({ protocolMajor: 1, commandId: randomUUID(), method: 'test.seed', target: seededWorld, params: {} },
        { source: seededRuntimeOwner(), principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
          const seedRows: Array<{ ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }> = [
            { ref: { domain: 'conversations.message', id: msg1 }, expectedVersion: 0,
              next: { version: 1, value: { messageId: msg1, conversationId: 'conv-grant', sender: { kind: 'role', subjectId: 'worker', role }, body: 'need token v1->v2' } } },
            { ref: { domain: 'conversations.delivery', id: JSON.stringify([msg1, 'raw']) }, expectedVersion: 0,
              next: { version: 1, value: { messageId: msg1, conversationId: 'conv-grant', recipient: { ...seededWorld, roleId: 'raw' }, state: 'processed' } } },
            { ref: { domain: 'conversations.message', id: msg2 }, expectedVersion: 0,
              next: { version: 1, value: { messageId: msg2, conversationId: 'conv-grant', sender: { kind: 'role', subjectId: 'worker', role }, body: 'need token for device-2' } } },
            { ref: { domain: 'conversations.delivery', id: JSON.stringify([msg2, 'raw']) }, expectedVersion: 0,
              next: { version: 1, value: { messageId: msg2, conversationId: 'conv-grant', recipient: { ...seededWorld, roleId: 'raw' }, state: 'processed' } } },
            { ref: { domain: 'privacy.grant', id: JSON.stringify(['node', 'sample', 'sales', 'device-1', 'exec-1', 'vault-token']) }, expectedVersion: 0,
              next: { version: 1, value: { ...grantDev1Scope, granted: true, decisionId: 'initial-dec' } } },
          ];
          const item1 = requestGrantItem(tx, grantDev1Scope, 1, { conversationId: 'conv-grant', role, messageId: msg1 }, false);
          const item2 = requestGrantItem(tx, grantDev2Scope, 0, { conversationId: 'conv-grant', role, messageId: msg2 }, false);
          clearedDev1ItemId = item1.itemId;
          clearedDev2ItemId = item2.itemId;
          tx.apply({ rows: [...seedRows, ...item1.rows, ...item2.rows] });
          return { status: 'applied', result: { ok: true } };
        });
      function seededRuntimeOwner() { return { deviceId: seededWorld.deviceId, instanceId: seededWorld.instanceId }; }

      // Clear grant notification mail transport rows while keeping grants & pending inbox items intact.
      expect(rowCount('conversations.message', seededDb)).toBe(2);
      expect(rowCount('conversations.delivery', seededDb)).toBe(2);
      seededDb.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();
      expect(rowCount('conversations.message', seededDb)).toBe(0);
      expect(rowCount('conversations.delivery', seededDb)).toBe(0);
    });
    cleanupClearedEngine = clearedRuntime.stop;
    writeFileSync(join(clearedRuntime.root, 'owner-control.json'), JSON.stringify(clearedControl));

    const clearedClient = engineAt(clearedRuntime.endpoint, clearedRuntime.launch);
    const { list, issueAndConfirm } = await (async () => {
      return {
        list: () => clearedClient.query({ protocolMajor: 1, commandId: randomUUID(), method: 'privacy.listGrants',
          target: clearedRuntime.world, params: { scope: 'node', worldId: 'sample', scopeId: 'sales' } }) as Promise<{
          grants: Array<{ grant: { execution: { deviceId: string; instanceId: string }; granted: boolean }; version: number }>;
        }>,
        issueAndConfirm: async (targetId: string, grant: typeof grantDev2Scope & { granted: boolean }, expectedVersion: number) => {
          const details = ownerOperationBytes({ method: 'privacy.setGrant', target: clearedRuntime.world, expectedVersion, params: { grant } });
          const req = { operation: 'privacy.setGrant', targetId, targetVersion: expectedVersion, operationDigest: sha256(details) };
          const issued = await clearedClient.command({ protocolMajor: 1, commandId: randomUUID(), method: 'owner.challenge',
            target: clearedRuntime.world, params: req }) as { result: OwnerChallenge };
          const proof = JSON.parse(execFileSync(swiftBin, [], {
            input: JSON.stringify({ challenge: canonicalJson(issued.result), packet: { details } }), encoding: 'utf8',
          })) as { signed: boolean; error?: string; bytes?: string; prompt?: string };
          return { issued: issued.result, details, proof };
        },
      };
    })();

    // Target mismatch (device-1 targetId with device-2 details) rejects before prompting & signing.
    const mismatchTarget = await issueAndConfirm(
      'privacy.grant:node:sample:sales:device-1:exec-1:vault-token',
      { ...grantDev2Scope, granted: true },
      0,
    );
    expect(mismatchTarget.proof).toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });

    // Wrong grant version for device-2 signs challenge cleanly on signer but fails WRITE_CONFLICT in Engine (zero writes).
    const dev2TargetId = 'privacy.grant:node:sample:sales:device-2:exec-2:vault-token';
    const wrongVersion = await issueAndConfirm(dev2TargetId, { ...grantDev2Scope, granted: true }, 1);
    expect(wrongVersion.proof.signed).toBe(true);
    await expect(clearedClient.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'privacy.setGrant', target: clearedRuntime.world, expectedVersion: 1,
      params: { grant: { ...grantDev2Scope, granted: true },
        proof: { challenge: wrongVersion.issued, signature: sign('sha256', Buffer.from(wrongVersion.proof.bytes!, 'base64'), ctrlPriv).toString('base64') } },
    })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
    expect((await list()).grants.map(g => [g.grant.execution.deviceId, g.version])).toEqual([['device-1', 1]]);

    // Exact target + version + deviceId for both device-2 (v0 -> v1) and device-1 (v1 -> v2) succeed and resolve pending items despite 0 mail rows.
    const goodDev2 = await issueAndConfirm(dev2TargetId, { ...grantDev2Scope, granted: true }, 0);
    expect(goodDev2.proof.signed).toBe(true);
    expect(goodDev2.proof.prompt).toContain(dev2TargetId);
    expect(goodDev2.proof.prompt).toContain('版本 0');
    expect(await clearedClient.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'privacy.setGrant', target: clearedRuntime.world, expectedVersion: 0,
      params: { grant: { ...grantDev2Scope, granted: true },
        proof: { challenge: goodDev2.issued, signature: sign('sha256', Buffer.from(goodDev2.proof.bytes!, 'base64'), ctrlPriv).toString('base64') } },
    })).toMatchObject({ status: 'applied', result: { version: 1 } });

    const dev1TargetId = 'privacy.grant:node:sample:sales:device-1:exec-1:vault-token';
    const goodDev1 = await issueAndConfirm(dev1TargetId, { ...grantDev1Scope, granted: false }, 1);
    expect(goodDev1.proof.signed).toBe(true);
    expect(goodDev1.proof.prompt).toContain(dev1TargetId);
    expect(goodDev1.proof.prompt).toContain('版本 1');
    expect(await clearedClient.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'privacy.setGrant', target: clearedRuntime.world, expectedVersion: 1,
      params: { grant: { ...grantDev1Scope, granted: false },
        proof: { challenge: goodDev1.issued, signature: sign('sha256', Buffer.from(goodDev1.proof.bytes!, 'base64'), ctrlPriv).toString('base64') } },
    })).toMatchObject({ status: 'applied', result: { version: 2 } });

    expect((await list()).grants.map(g => [g.grant.execution.deviceId, g.version, g.grant.granted])).toEqual([
      ['device-1', 2, false],
      ['device-2', 1, true],
    ]);
    for (const itemId of [clearedDev1ItemId, clearedDev2ItemId]) {
      const row = clearedRuntime.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND id=?").get(itemId) as { value_json: string };
      expect(JSON.parse(row.value_json).status).toBe('resolved');
    }
    const decisions = clearedRuntime.db.prepare("SELECT value_json FROM current_rows WHERE domain='owner.decision'").all() as Array<{ value_json: string }>;
    expect(decisions.map(d => JSON.parse(d.value_json)).map(d => [d.targetId, d.targetVersion]).sort())
      .toEqual([[dev1TargetId, 1], [dev2TargetId, 0]]);
    // Also cross-verify Windows/Linux C++ binding.cc on the cleared-mail instance challenges.
    const cppClearedRoot = join(dir, 'cpp-cleared', 'test');
    mkdirSync(cppClearedRoot, { recursive: true });
    const cppClearedClient = bindOwnerClient(cppConfig, cppClearedRoot,
      { invoke: async (_exe, args, input) => ownerReply(args.slice(1), input, () => cppKeys) });
    const cppClearedReg = await cppClearedClient.ensureRegistration();
    const cppClearedChallenge: OwnerChallenge = {
      ...goodDev2.issued, controlId: cppClearedReg.controlId,
    };
    expect(await cppClearedClient.confirm(cppClearedChallenge, goodDev2.details)).toMatchObject({ challenge: cppClearedChallenge });
    expect(rowCount('conversations.message', clearedRuntime.db)).toBe(0);
    expect(rowCount('conversations.delivery', clearedRuntime.db)).toBe(0);
  } finally {
    if (cleanupClearedEngine) await cleanupClearedEngine();
    if (cleanupDesktopEngine) await cleanupDesktopEngine();
    if (cleanupEngine) await cleanupEngine();
    rmSync(dir, { recursive: true, force: true });
  }
}, 28_000);
