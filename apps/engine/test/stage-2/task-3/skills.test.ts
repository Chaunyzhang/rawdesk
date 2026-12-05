import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, registerSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { skillCommands, skillVersions } from '@rawdesk/command-runtime/skill-commands';
import type { CreateCompanyRequest, Receipt, WorkspaceRef } from '@rawdesk/contracts/base';
import type { InstalledSkillVersion, SharedSkill } from '@rawdesk/contracts/organization';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import { currentSkillVersion } from '@rawdesk/extensions/skills';
import { applyPreset, companyAddressFor, type CompanyPreset, type PresetRole } from '@rawdesk/organization/preset';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';

const validate = getValidator('#');
const presets = fileURLToPath(new URL('../../../../../presets/default/', import.meta.url));
const instance = { deviceId: 'mac', instanceId: 'proof' };
const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const packageId = 'studio/中文';
const skill = (version: string) => ({ packageId, version });
const ref = (rootId: string, relativePath = '.'): WorkspaceRef => ({ ownerDeviceId: instance.deviceId, rootId, relativePath });
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const canonical = (value: unknown) => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : v);
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
const receipts = (db: ReturnType<typeof openCompanyDatabase>) => db.prepare('SELECT count(*) AS count FROM command_receipts').get()?.count;

type SkillMethod = 'extensions.installSkill' | 'extensions.updateSkill' | 'extensions.shareSkill';
type SkillRequest = OrganizationRequest<SkillMethod>;
type SkillCaller = Parameters<ReturnType<typeof skillCommands>>[1];

function applied<Result extends InstalledSkillVersion | SharedSkill>(receipt: Receipt): Result {
  assert.ok(!('error' in receipt), JSON.stringify(receipt));
  assert.equal(receipt.status, 'applied');
  return receipt.result as Result;
}

function failure(receipt: Receipt) {
  assert.ok('error' in receipt, JSON.stringify(receipt));
  return receipt.error;
}

async function makePackage(path: string, version: string, content: string) {
  await mkdir(join(path, 'scripts'), { recursive: true });
  const script = '#!/bin/sh\nprintf skill';
  await writeFile(join(path, 'scripts', 'hello.sh'), script);
  await chmod(join(path, 'scripts', 'hello.sh'), 0o755);
  await writeFile(join(path, 'SKILL.md'), content);
  await writeFile(join(path, 'private-unlisted.txt'), 'manifest did not select this file');
  const manifest = { format: 1, ...skill(version), name: '编辑 Skill', purpose: '准备编辑交付',
    files: [
      { path: 'SKILL.md', digest: hash(content), executable: false },
      { path: 'scripts/hello.sh', digest: hash(script), executable: true },
    ] };
  const digest = hash(canonical(manifest));
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ ...manifest, files: manifest.files.toReversed(), digest }));
  return digest;
}

function setup(
  path: string, commandId: string, preset: CompanyPreset, definitions: PresetRole[],
  resolver: (workspace: WorkspaceRef) => Promise<string>,
) {
  const creation: CreateCompanyRequest = { protocolMajor: 1, commandId, method: 'organization.create', target: instance,
    params: { presetId: 'default', workspace: ref('source') } };
  const company = companyAddressFor(creation, owner);
  const dbPath = join(path, 'company.sqlite');
  const db = openCompanyDatabase({ company, path: dbPath, testSkipFullfsync: true });
  try {
    const writer = companyTransactions(db, company, checkSessionWrite);
    const seeded = execute(writer, creation, owner, {
      decide: () => ({ ...applyPreset(creation, owner, preset, definitions), status: 'applied' }),
    });
    assert.equal(seeded.status, 'applied');
    const commands = skillCommands(writer, localSkillPackages(path, resolver));
    const command = <Method extends SkillMethod>(
      method: Method, commandId: string, params: OrganizationRequest<Method>['params'], expectedVersion?: number,
    ) => ({ protocolMajor: 1, method, commandId, target: company, params,
      ...(expectedVersion !== undefined && { expectedVersion }) }) as OrganizationRequest<Method>;
    function read<T>(fn: (tx: TransactionReader) => T): T {
      let result!: T;
      writer.commit(creation, owner, tx => {
        result = fn(tx);
        return { commandId: 'inspect', status: 'applied', result: {}, commitSequence: tx.commitSequence };
      });
      return result;
    }
    function run(request: SkillRequest, caller: SkillCaller = owner) {
      assert.ok(validate(request), JSON.stringify(validate.errors));
      return commands(request, caller);
    }
    return { company, db, dbPath, writer, command, read, run };
  } catch (error) {
    db.close();
    throw error;
  }
}

type Site = ReturnType<typeof setup>;
async function withWorkspace(run: (workspace: { firstRoot: string; input: string; output: string; a: Site; b: Site }) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), 'rawdesk-skill-'));
  const databases: Site['db'][] = [];
  try {
    const temp = await realpath(scratch);
    const firstRoot = join(temp, '安装甲');
    const secondRoot = join(temp, '安装乙');
    const input = join(temp, '输入');
    const output = join(temp, '分享');
    await Promise.all([firstRoot, secondRoot, input, output].map(dir => mkdir(dir)));
    const mappings = new Map([['source', input], ['export', output]]);
    const resolver = async ({ rootId, relativePath, ownerDeviceId }: WorkspaceRef) => {
      assert.equal(ownerDeviceId, instance.deviceId);
      const root = mappings.get(rootId);
      assert.ok(root);
      return realpath(join(root, relativePath));
    };
    const preset = await json<CompanyPreset>(join(presets, 'company.json'));
    const definitions = await Promise.all(preset.roles.map(key => json<PresetRole>(join(presets, 'roles', key + '.json'))));
    const a = setup(firstRoot, 'create-a', preset, definitions, resolver);
    databases.push(a.db);
    const b = setup(secondRoot, 'create-b', preset, definitions, resolver);
    databases.push(b.db);
    await run({ firstRoot, input, output, a, b });
  } finally {
    for (const db of databases.reverse()) if (db.isOpen) db.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

it('installs, updates, shares, and reimports pinned versions with durable command replay', () =>
  withWorkspace(async ({ firstRoot, input, output, a, b }) => {
    const firstDigest = await makePackage(join(input, 'v1'), '1.0.0', '我是第一版');
    const secondDigest = await makePackage(join(input, 'v2'), '2.0.0', '我是第二版');
    const install = a.command('extensions.installSkill', 'install', { source: ref('source', 'v1'), roleIds: ['ceo'] });
    const installed = await a.run(install);
    const version1 = applied<InstalledSkillVersion>(installed);
    assert.equal(version1.digest, firstDigest);
    assert.equal(version1.name, '编辑 Skill');
    assert.equal(version1.purpose, '准备编辑交付');
    assert.equal(await readFile(join(version1.installedPath, 'SKILL.md'), 'utf8'), '我是第一版');
    assert.equal((await stat(join(version1.installedPath, 'scripts/hello.sh'))).mode & 0o100, 0o100);
    assert.deepEqual(a.read(tx => currentSkillVersion(tx, packageId)), skill('1.0.0'));
    const readOldRoleVersion = () => a.read(tx => skillVersions.read(tx, skill('1.0.0')))!;
    assert.deepEqual(readOldRoleVersion(), version1);
    assert.deepEqual(await readdir(version1.installedPath), ['SKILL.md', 'manifest.json', 'scripts']);

    const token: SessionToken = { role: { ...a.company, roleId: 'ceo' }, execution: instance, occupancyGeneration: 1,
      businessId: 'business', sessionId: 'proof', tree: { launchId: 'test', treeGeneration: 1, treeId: 'test' },
      tokenDigest: 'test-session', revoked: false };
    const caller = sessionCaller(token);
    a.writer.commit(install, owner, tx => {
      tx.apply(registerSessionToken(token, token.tokenDigest));
      return { commandId: 'register-session', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    const update = a.command('extensions.updateSkill', 'update', { packageId, source: ref('source', 'v2') }, 1);
    // Break v2 after its manifest was written, so preparation stops without publishing a new pointer.
    const script = join(input, 'v2', 'scripts', 'hello.sh');
    const validScript = await readFile(script);
    await writeFile(script, 'changed after manifest was made');
    const before = watermark(a.db);
    const failed = failure(await a.run(update, caller));
    assert.equal(failed.code, 'INVALID_ARGUMENT');
    assert.equal(failed.location, 'params.source/scripts/hello.sh#digest');
    assert.equal(watermark(a.db), before);
    assert.equal(a.read(tx => skillVersions.read(tx, skill('2.0.0'))), undefined);
    assert.deepEqual(a.read(tx => currentSkillVersion(tx, packageId)), skill('1.0.0'));
    assert.deepEqual(await readdir(join(firstRoot, 'skills')), [basename(version1.installedPath)]);
    assert.equal(await readFile(join(readOldRoleVersion().installedPath, 'SKILL.md'), 'utf8'), '我是第一版');
    await writeFile(script, validScript);

    const [updated, replay] = await Promise.all([a.run(update, caller), a.run(update, caller)]);
    const version2 = applied<InstalledSkillVersion>(updated);
    assert.deepEqual(replay, updated);
    assert.equal(watermark(a.db), before + 1);
    assert.deepEqual(version2.roleIds, ['ceo']);
    assert.equal(version2.digest, secondDigest);
    assert.deepEqual(a.read(tx => currentSkillVersion(tx, packageId)), skill('2.0.0'));
    assert.deepEqual(readOldRoleVersion(), version1);
    assert.equal(await readFile(join(version2.installedPath, 'SKILL.md'), 'utf8'), '我是第二版');
    assert.equal(await readFile(join(readOldRoleVersion().installedPath, 'SKILL.md'), 'utf8'), '我是第一版');

    const dest = ref('export', '旧版');
    const share = a.command('extensions.shareSkill', 'share', { skill: skill('1.0.0'), destination: dest });
    const beforeShare = receipts(a.db);
    const [shared, sharedAgain] = await Promise.all([a.run(share, caller), a.run(share, caller)]);
    assert.deepEqual(sharedAgain, shared);
    assert.equal(receipts(a.db), Number(beforeShare) + 1);
    assert.deepEqual(applied<SharedSkill>(shared), { skill: skill('1.0.0'), digest: firstDigest, destination: dest });
    assert.deepEqual(await readdir(join(output, '旧版')), ['SKILL.md', 'manifest.json', 'scripts']);
    assert.equal((await json<{ digest: string }>(join(output, '旧版', 'manifest.json'))).digest, firstDigest);

    const imported = applied<InstalledSkillVersion>(await b.run(b.command('extensions.installSkill', 'import', { source: dest })));
    assert.equal(imported.digest, firstDigest);
    assert.equal(imported.version, '1.0.0');
    assert.deepEqual(imported.roleIds, []);
    assert.deepEqual(b.read(tx => currentSkillVersion(tx, packageId)), skill('1.0.0'));
    assert.notEqual(version1.installedPath, imported.installedPath);
    assert.equal(await readFile(join(imported.installedPath, 'SKILL.md'), 'utf8'), '我是第一版');

    const beforeReplays = watermark(a.db);
    const beforeReceipts = receipts(a.db);
    await rename(join(input, 'v1'), join(input, 'v1-moved'));
    await rename(join(output, '旧版'), join(output, '分享后由用户移走'));
    assert.deepEqual(await a.run(install), installed);
    assert.deepEqual(await a.run(share, caller), shared);
    const conflict = await a.run({ ...share, params: { ...share.params, destination: ref('export', '别处') } }, caller);
    assert.equal(failure(conflict).code, 'WRITE_CONFLICT');
    assert.equal(watermark(a.db), beforeReplays);
    assert.equal(receipts(a.db), beforeReceipts);

    a.db.close();
    const child = fileURLToPath(new URL('../../../target/test/stage-2/task-3/unchanged-mail.js', import.meta.url));
    execFileSync(process.execPath, [child, a.dbPath, JSON.stringify(a.company), JSON.stringify(ref('source'))], { stdio: 'pipe' });
    const reopened = openCompanyDatabase({ company: a.company, path: a.dbPath, testSkipFullfsync: true });
    try {
      assert.ok(reopened.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?").get('previous-version-letter'));
      assert.equal(reopened.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='extensions.skillVersion'").get()?.count, 2);
    } finally { reopened.close(); }
  }), 30_000);

it('fills in a minimal manifest and exports the complete computed manifest', () =>
  withWorkspace(async ({ input, output, a, b }) => {
    const content = '岗位 Agent 刚写的 Skill';
    await mkdir(join(input, 'scripts'));
    await writeFile(join(input, 'SKILL.md'), content);
    await writeFile(join(input, 'scripts', 'run.sh'), '#!/bin/sh\n');
    await chmod(join(input, 'scripts', 'run.sh'), 0o755);
    await writeFile(join(input, 'manifest.json'), JSON.stringify(skill('1.0.0')));
    const installed = applied<InstalledSkillVersion>(await a.run(a.command('extensions.installSkill', 'install', { source: ref('source') })));
    const body = {
      format: 1, ...skill('1.0.0'), name: packageId, purpose: '',
      files: [
        { path: 'SKILL.md', digest: hash(content), executable: false },
        { path: 'scripts/run.sh', digest: hash('#!/bin/sh\n'), executable: true },
      ],
    };
    const manifest = { ...body, digest: hash(canonical(body)) };
    assert.equal(installed.name, packageId);
    assert.equal(installed.purpose, '');
    assert.equal(installed.digest, manifest.digest);
    assert.deepEqual(await json(join(installed.installedPath, 'manifest.json')), manifest);

    const destination = ref('export', '分享包');
    const shared = applied<SharedSkill>(await a.run(a.command('extensions.shareSkill', 'share', { skill: skill('1.0.0'), destination })));
    assert.equal(shared.digest, manifest.digest);
    assert.deepEqual(await json(join(output, '分享包', 'manifest.json')), manifest);
    const imported = applied<InstalledSkillVersion>(await b.run(b.command('extensions.installSkill', 'import', { source: destination })));
    assert.equal(imported.digest, manifest.digest);

    const partial = { ...skill('2.0.0'), files: [{ path: 'SKILL.md', digest: hash(content) }, { path: 'scripts/run.sh', executable: true }] };
    await writeFile(join(input, 'manifest.json'), JSON.stringify(partial));
    const updated = applied<InstalledSkillVersion>(await a.run(a.command('extensions.updateSkill', 'update', { packageId, source: ref('source') })));
    assert.deepEqual(await json(join(updated.installedPath, 'manifest.json')), {
      ...body, version: '2.0.0', digest: hash(canonical({ ...body, version: '2.0.0' })),
    });
  }));

it('reports the actual failing field and distinguishes missing share destinations from missing installations', () =>
  withWorkspace(async ({ input, a }) => {
    await writeFile(join(input, 'SKILL.md'), '原文');
    const manifest = join(input, 'manifest.json');
    const install = a.command('extensions.installSkill', 'install', { source: ref('source') });
    await writeFile(manifest, JSON.stringify({ version: '1.0.0' }));
    assert.equal(failure(await a.run(install)).location, 'params.source/manifest.json#packageId');
    await writeFile(manifest, JSON.stringify({ ...skill('1.0.0'), digest: 'a'.repeat(64) }));
    assert.equal(failure(await a.run(install)).location, 'params.source/manifest.json#digest');
    await writeFile(manifest, JSON.stringify({ ...skill('1.0.0'), files: [{ path: 'SKILL.md', executable: true }] }));
    assert.equal(failure(await a.run(install)).location, 'params.source/SKILL.md#executable');
    await writeFile(manifest, JSON.stringify(skill('1.0.0')));
    const installed = applied<InstalledSkillVersion>(await a.run(install));

    const share = a.command('extensions.shareSkill', 'share', { skill: skill('1.0.0'), destination: ref('export', '缺失父目录/包') });
    assert.deepEqual(failure(await a.run(share)), {
      code: 'NOT_FOUND', retry: 'correctInput', correlationId: 'share', location: 'params.destination',
    });
    await rename(installed.installedPath, installed.installedPath + '-moved');
    assert.deepEqual(failure(await a.run({ ...share, params: { ...share.params, destination: ref('export', '包') } })), {
      code: 'EXTERNAL_UNAVAILABLE', retry: 'sameCommand', correlationId: 'share', location: 'skill.installedPath',
    });
  }));

it('requires a package subdirectory after WorkspaceRef validation and normalization', () =>
  withWorkspace(async ({ input, output, a }) => {
    await makePackage(join(input, 'v1'), '1.0.0', '第一版');
    await a.run(a.command('extensions.installSkill', 'install', { source: ref('source', 'v1') }));
    for (const path of ['.', './']) {
      const share = a.command('extensions.shareSkill', 'share-root', { skill: skill('1.0.0'), destination: ref('export', path) });
      assert.deepEqual(failure(await a.run(share)), {
        code: 'INVALID_ARGUMENT', retry: 'correctInput', correlationId: 'share-root', location: 'params.destination/relativePath',
      });
    }
    assert.deepEqual(await readdir(output), []);
    const destination = ref('export', './包/');
    const share = a.command('extensions.shareSkill', 'share-child', { skill: skill('1.0.0'), destination });
    assert.deepEqual(applied<SharedSkill>(await a.run(share)).destination, destination);
    assert.equal(await readFile(join(output, '包', 'SKILL.md'), 'utf8'), '第一版');
  }));
