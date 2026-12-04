// Drive both signed desktops against one company using two real engine launches.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testEnvironment } from '../test-environment.mjs';

const [root, first, second, desktopHome, ...flags] = process.argv.slice(2);
const systemPresence = flags.includes('--system-presence');
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const engine = createRequire(join(repo, 'apps/engine/package.json'));
const { listenLocal, socketDirectory } = engine('@rawdesk/device-transport/local');
const { openCompanyDatabase } = engine('@rawdesk/sqlite-store/company-db');
const instance = { deviceId: 'proof-mac', instanceId: basename(root) };
assert.ok(instance.instanceId.startsWith('proof36-'));
const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
const company = { ...instance, companyId: 'sample' };
const record = join(root, 'owner-control.json');
assert.equal(existsSync(record), false, 'the first engine must start before the desktop enrolls');
writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }), { flag: 'wx', mode: 0o600 });
const path = join(root, 'companies/company-sample/company.sqlite');
mkdirSync(dirname(path), { recursive: true });
const db = openCompanyDatabase({ path, company });
const rows = db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence');
const build = { buildId: 'proof-build', artifactDigest: 'a'.repeat(64) };
const executionLink = randomUUID();
let activeLaunch, original;
const supervisor = await listenLocal(endpoint, 'supervisor', async function* (frame) {
  if (frame.kind === 'discover') yield { ...instance, engineLaunchId: activeLaunch };
});

async function driveDesktop(step) {
  const app = step === 'grant' ? first : second;
  const args = ['--instance=' + instance.instanceId, '--instance-root=' + root, '--owner-proof-step=' + step];
  if (systemPresence) args.push('--system-presence');
  else {
    rmSync(join(root, 'proof-prompt'), { force: true });
    writeFileSync(join(root, 'proof-confirmation'), step === 'cancel' ? 'cancel' : 'allow');
  }
  const child = spawn(join(app, 'Contents/MacOS/RawDesk'), args, {
    timeout: systemPresence ? 360_000 : 60_000, stdio: ['ignore', 'inherit', 'inherit'],
    env: testEnvironment({ HOME: desktopHome }),
  });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, step + ' desktop exit: ' + (signal ?? code));

  const bytes = readFileSync(record);
  if (step === 'grant') original = bytes;
  else assert.deepEqual(bytes, original, 'desktop registration changed');
  const { controlId, publicKey } = JSON.parse(bytes);
  assert.equal(controlId, 'control-' + createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex'));
  const version = ['grant', 'revoke', 'cancel'].indexOf(step);
  const challenges = rows.all('owner.challenge').map(row => JSON.parse(row.value_json));
  assert.equal(challenges.length, version + 1);
  assert.equal(new Set(challenges.map(c => c.challengeId)).size, challenges.length);
  const challenge = challenges.at(-1);
  assert.equal(challenge.controlId, controlId);
  assert.equal(challenge.request.targetVersion, version);
  const decisions = rows.all('owner.decision').map(row => JSON.parse(row.value_json).challengeId);
  assert.deepEqual(decisions, challenges.slice(0, 2).map(c => c.challengeId));
  const grants = rows.all('privacy.grant');
  assert.equal(grants.length, 1);
  assert.equal(grants[0].version, decisions.length);
  assert.equal(JSON.parse(grants[0].value_json).granted, step === 'grant');
  console.log('PASS', step, 'challenge', challenge.challengeId, 'decisions', decisions.length, 'grant version', grants[0].version);
}

async function runEngine(steps) {
  const launch = randomUUID();
  // Use the incumbent writer from the company database just as the supervisor does on restart.
  const previous = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'")
    .all().map(row => JSON.parse(row.value_json));
  const child = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=' + instance.instanceId], {
    cwd: root, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: testEnvironment({ RAWDESK_EXECUTION_LINK: executionLink }),
  });
  const exited = once(child, 'exit');
  try {
    const ready = new Promise(resolve => child.on('message', message => {
      if (message.engineLaunchId === launch) resolve(message);
    }));
    child.send({ instance, endpoint, launch, presets: join(repo, 'presets'), previous,
      initial: previous.length ? [] : [company], buildId: basename(root), build });
    assert.deepEqual(await Promise.race([ready, exited]), { ...instance, engineLaunchId: launch });
    activeLaunch = launch;
    if (original) assert.deepEqual(readFileSync(record), original, 'engine restart changed the desktop registration');
    else assert.equal(existsSync(record), false);
    console.log('PASS production engine', launch, original ? 'restarted with the original registration' : 'started without registration');
    for (const step of steps) await driveDesktop(step);
  } finally {
    if (child.connected) child.disconnect();
    assert.deepEqual(await exited, [0, null], 'production engine exit');
  }
}

try {
  await runEngine(['grant']);
  await runEngine(['revoke', 'cancel']);
} finally {
  await supervisor.close();
  rmdirSync(socketDirectory(endpoint));
  db.close();
}
