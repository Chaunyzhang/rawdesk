import { execFile, fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import { ownerChallengeBytes } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const engineRequire = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { execute } = engineRequire('@rawdesk/command-runtime/execute') as {
  execute: (writer: unknown, command: unknown, caller: unknown, handler: unknown) => { status: string; result?: Record<string, unknown> };
};
const { worldAddressFor, BUILTIN_RAW_ROLE_ID } = engineRequire('@rawdesk/organization/world') as {
  worldAddressFor: (req: unknown, caller: unknown) => { deviceId: string; instanceId: string; worldId: string };
  BUILTIN_RAW_ROLE_ID: string;
};
const { companyLikeApplySteps, companyLikeIds } = engineRequire('@rawdesk/organization/fixtures/company-like') as {
  companyLikeApplySteps: () => unknown[];
  companyLikeIds: (worldId: string, requestId: string) => { nodeId: string };
};
const { openWorldDatabase, worldSchemaVersion } = engineRequire('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase: (opts: { path: string; world: unknown }) => DatabaseSync;
  worldSchemaVersion: number;
};
const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
  worldTransactions: (db: DatabaseSync, world: unknown) => unknown;
};
const { engineAt, listenLocal, localInstanceRoot, socketDirectory } = engineRequire('@rawdesk/device-transport/local') as {
  engineAt: (endpoint: { instanceId: string; instanceRoot: string }, launch: string) => {
    command: (req: unknown) => Promise<unknown>;
    query: (req: unknown) => Promise<unknown>;
  };
  listenLocal: (endpoint: { instanceId: string; instanceRoot: string }, role: string, fn: () => AsyncIterable<unknown>) => Promise<{ close: () => Promise<void> }>;
  localInstanceRoot: (home: string, instanceId: string) => string;
  socketDirectory: (endpoint: { instanceId: string; instanceRoot: string }) => string;
};
const { mailHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/mail-routes.js')) as {
  mailHandlers: (presets: string | undefined, world: unknown) => (method: string) => unknown;
};
const { bindOwnerClient } = engineRequire(join(repoRoot, 'packages/system-integrations/target/src/native-owner/service.js')) as {
  bindOwnerClient: (instance: unknown, root: string, opts: unknown) => {
    enroll: () => Promise<{ controlId: string; publicKey: string }>;
    confirm: (challenge: unknown, details: string, binding?: string) => Promise<{ challenge: unknown; signature: string }>;
  };
};
const { createSystemKeys } = engineRequire(join(repoRoot, 'packages/system-integrations/target/src/native-owner/key-agent.js')) as {
  createSystemKeys: (vault: unknown) => unknown;
};
const { ownerReply } = engineRequire(join(repoRoot, 'packages/system-integrations/target/src/native-owner/helper.js')) as {
  ownerReply: (args: string[], input: string, keys: () => unknown) => unknown;
};
const { reviewOperation } = engineRequire(join(repoRoot, 'packages/system-integrations/target/src/native-owner/review.js')) as {
  reviewOperation: (config: string, controlId: string, raw: string, details: string, dHash: string, binding: string, bHash: string) => { expiry: number; prompt: string };
};

function childEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir() };
  delete env.LOCALAPPDATA;
  delete env.XDG_DATA_HOME;
  delete env.RAWDESK_INSTANCE_ROOT;
  delete env.RAWDESK_INSTANCE_ID;
  delete env.RAWDESK_INSTANCE;
  return env;
}

function cleanInstanceRoot(home: string, id: string): string {
  const savedLocal = process.env.LOCALAPPDATA;
  const savedXdg = process.env.XDG_DATA_HOME;
  delete process.env.LOCALAPPDATA;
  delete process.env.XDG_DATA_HOME;
  try {
    return localInstanceRoot(home, id);
  } finally {
    if (savedLocal !== undefined) process.env.LOCALAPPDATA = savedLocal;
    if (savedXdg !== undefined) process.env.XDG_DATA_HOME = savedXdg;
  }
}

const worldDbPath = (root: string, worldId: string) => join(root, `worlds/world-${encodeURIComponent(worldId)}/world.sqlite`);
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function runCli(args: string[], home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(process.execPath, [join(repoRoot, 'apps/cli/target/src/main.js'), ...args], {
      cwd: home,
      env: childEnv(home),
      timeout: 10_000,
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

it('handles real CLI --node/world/no-arg queries against a live engine, refuses v17 DB startup untouched, and passes native owner review smoke', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rd-s3-g05-slice-'));
  const instanceId = 'g05-cli-test';
  const root = cleanInstanceRoot(home, instanceId);
  const instance = { deviceId: 'mac', instanceId };
  const endpoint = { instanceId, instanceRoot: root };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const create = { method: 'organization.create', protocolMajor: 1, commandId: 'create', target: instance, params: { workspace } };
  const world = worldAddressFor(create, caller);
  const rawRole = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const applyRequestId = 'g05-slice-org';
  const alphaId = companyLikeIds(world.worldId, applyRequestId).nodeId;
  const dbPath = worldDbPath(root, world.worldId);
  const presets = '';
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
  const db = openWorldDatabase({ path: dbPath, world });
  let child: ReturnType<typeof fork> | undefined;
  let exited: Promise<unknown> | undefined;
  let supervisorListener: { close: () => Promise<void> } | undefined;
  try {
    const writer = worldTransactions(db, world);
    const mail = mailHandlers(undefined, world);
    expect(execute(writer, create, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      method: 'organization.apply', protocolMajor: 1, commandId: 'apply', target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, caller, mail('organization.apply')).status).toBe('applied');
    db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,10)')
      .run('budget.limit', JSON.stringify(['node', alphaId, null]), JSON.stringify({ scope: { kind: 'node', scopeId: alphaId, currency: 'USD' }, limit: 12345 }));
    db.close();

    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const launch = randomUUID();
    child = fork(join(repoRoot, 'apps/engine/target/src/main.js'), ['--instance=' + instanceId], {
      cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: childEnv(home),
    });
    exited = once(child, 'exit');
    const ready = Promise.race([
      once(child, 'message').then(([reg]) => reg),
      exited.then(() => { throw new Error('Engine exited prematurely'); }),
    ]);
    child.send({ instance, endpoint, launch, presets, previous: [], buildId: instanceId, build: { buildId: 'g05', artifactDigest: '1'.repeat(64) } });
    await expect(ready).resolves.toEqual({ ...instance, engineLaunchId: launch });
    supervisorListener = await listenLocal(endpoint, 'supervisor', async function* () {
      yield { ...instance, engineLaunchId: launch };
    });

    // CLI queries against real engine + socket
    const cliNodeBudget = await runCli(['budget', 'read', '--instance', instanceId, '--world', world.worldId, '--node', alphaId], home);
    expect(cliNodeBudget.code, cliNodeBudget.stderr).toBe(0);
    expect(JSON.parse(cliNodeBudget.stdout)).toMatchObject({ node: { scope: { kind: 'node', scopeId: alphaId }, limit: 12345 } });

    const cliWorldBudget = await runCli(['budget', 'read', '--instance', instanceId, '--scope', 'world'], home);
    expect(cliWorldBudget.code, cliWorldBudget.stderr).toBe(0);
    const worldSnap = JSON.parse(cliWorldBudget.stdout);
    expect(worldSnap).not.toHaveProperty('node');
    expect(worldSnap.world.scope).toEqual({ kind: 'world', scopeId: world.worldId, currency: 'USD' });

    const cliNoArgInbox = await runCli(['inbox', 'list', '--instance', instanceId], home);
    expect(cliNoArgInbox.code, cliNoArgInbox.stderr).toBe(0);
    expect(JSON.parse(cliNoArgInbox.stdout)).toMatchObject({ items: expect.any(Array) });

    const cliRoleStatus = await runCli(['occupancy', 'status', '--instance', instanceId, '--role', rawRole.roleId], home);
    expect(cliRoleStatus.code, cliRoleStatus.stderr).toBe(0);
    expect(JSON.parse(cliRoleStatus.stdout)).toHaveProperty('role');

    const cliConflicting = await runCli(['budget', 'read', '--instance', instanceId, '--node', alphaId, '--scope', 'world'], home);
    expect(cliConflicting.code).not.toBe(0);
    for (const badArgs of [
      ['budget', 'read', '--instance', instanceId, '--node', ''],
      ['budget', 'read', '--instance', instanceId, '--node', alphaId, '--scope', 'business'],
      ['budget', 'read', '--instance', instanceId, '--scope', 'node'],
    ]) {
      const bad = await runCli(badArgs, home);
      expect(bad.code).not.toBe(0);
    }
  } finally {
    await supervisorListener?.close();
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await exited?.catch(() => undefined);
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
  }

  // Real engine rejects non-empty old v17 database without altering its bytes.
  const v17Id = 'g05-v17-engine';
  const v17Root = cleanInstanceRoot(home, v17Id);
  const v17Endpoint = { instanceId: v17Id, instanceRoot: v17Root };
  const v17World = { deviceId: 'mac', instanceId: v17Id, worldId: 'v17-w' };
  const v17Path = worldDbPath(v17Root, v17World.worldId);
  mkdirSync(dirname(v17Path), { recursive: true });
  const oldDb = new DatabaseSync(v17Path);
  oldDb.exec("PRAGMA user_version = 17; CREATE TABLE current_rows(domain TEXT, id TEXT, version INTEGER, value_json TEXT, commit_sequence INTEGER); INSERT INTO current_rows VALUES('organization.world','v17-w',1,'{}',1);");
  oldDb.close();
  const shaBefore = digest(readFileSync(v17Path));
  writeFileSync(join(v17Root, 'local-identity.json'), JSON.stringify({ instance: { deviceId: 'mac', instanceId: v17Id }, key: randomUUID() }));
  const v17Launch = randomUUID();
  const v17Child = fork(join(repoRoot, 'apps/engine/target/src/main.js'), ['--instance=' + v17Id], {
    cwd: v17Root, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: childEnv(home),
  });
  let v17Stderr = '';
  v17Child.stderr?.on('data', chunk => { v17Stderr += String(chunk); });
  const v17Exit = once(v17Child, 'exit');
  try {
    const v17Ready = Promise.race([
      once(v17Child, 'message').then(([reg]) => reg),
      v17Exit.then(() => { throw new Error('v17 engine exited early: ' + v17Stderr); }),
    ]);
    v17Child.send({
      instance: { deviceId: 'mac', instanceId: v17Id }, endpoint: v17Endpoint, launch: v17Launch, presets, previous: [],
      buildId: v17Id, build: { buildId: 'g05', artifactDigest: '1'.repeat(64) },
    });
    await v17Ready;
    const client = engineAt(v17Endpoint, v17Launch);
    await expect(client.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target: v17World,
      params: { conversationId: 'owner/raw', messageId: 'm1', body: 'hi', recipients: [], workspace },
    })).resolves.toMatchObject({ status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN' } });
    await expect(client.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'budget.read', target: v17World, params: {},
    })).rejects.toMatchObject({ error: { code: expect.any(String) } });
    expect(() => openWorldDatabase({ path: v17Path, world: v17World })).toThrow(`数据库版本 17，当前需要 ${worldSchemaVersion}`);
    expect(digest(readFileSync(v17Path))).toBe(shaBefore);
  } finally {
    if (v17Child.exitCode === null && v17Child.signalCode === null) v17Child.kill();
    await v17Exit.catch(() => undefined);
    rmSync(socketDirectory(v17Endpoint), { recursive: true, force: true });
  }

  // Real native owner client + reviewOperation smoke test
  const prompts: string[] = [];
  const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = kp.publicKey.export({ format: 'jwk' });
  const uncompressed = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  const sysKeys = createSystemKeys({
    device: () => Buffer.alloc(32),
    enroll: () => uncompressed,
    confirm: (_root: string, cfg: string, ctrlId: string, bytes: string, details: string, binding: string) => {
      prompts.push(reviewOperation(cfg, ctrlId, bytes, details, digest(details), binding, digest(binding)).prompt);
      return sign('sha256', Buffer.from(bytes), kp.privateKey);
    },
  });
  const nativeRoot = join(home, instanceId);
  mkdirSync(nativeRoot, { recursive: true });
  const cfg = { address: instance, mode: 'world', kind: 'test' };
  const client = bindOwnerClient(cfg, nativeRoot, {
    now: () => 100,
    invoke: async (_exe: string, args: string[], input: string) => ownerReply(args.slice(1), input, () => sysKeys),
  });
  const rec = await client.enroll();
  writeFileSync(join(nativeRoot, 'owner-control.json'), JSON.stringify(rec));
  const params = { grant: { scope: 'node', worldId: world.worldId, scopeId: alphaId, execution: instance, credentialRef: 'api', granted: true } };
  const details = canonicalJson({ method: 'privacy.setGrant', target: world, expectedVersion: 0, params });
  const challenge = { world, controlId: rec.controlId, challengeId: 'c-native', expiresAtMs: 200,
    request: { operation: 'privacy.setGrant', operationDigest: digest(details), targetId: `privacy.grant:node:${world.worldId}:${alphaId}:${instance.deviceId}:${instanceId}:api`, targetVersion: 0 } };
  const signed = await client.confirm(challenge, details);
  expect(verify('sha256', ownerChallengeBytes(challenge as never), kp.publicKey, Buffer.from(signed.signature, 'base64'))).toBe(true);
  expect(prompts.at(-1)).toContain(alphaId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
