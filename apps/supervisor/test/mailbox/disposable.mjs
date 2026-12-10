import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { macOSLayout } from '@rawdesk/contracts/base';
import { canonicalOwnerJSON } from '../../../../packages/command-runtime/target/src/owner-authorize.js';

const task = process.env.S6CTL;
const source = fileURLToPath(new URL('../../../../', import.meta.url));
const synthetic = process.env.S6CTL_SYNTHETIC_BOOT === '1';
const sha256 = data => createHash('sha256').update(data).digest('hex');

export function install(root, launcher, home) {
  const stage = join(root, 'versions/stage');
  const bin = join(stage, 'bin');
  for (const d of [dirname(launcher), bin, join(stage, 'runtime/bin')]) mkdirSync(d, { recursive: true });
  copyFileSync(join(task, 'bin/rawdesk-launcher'), launcher);
  copyFileSync(launcher, join(bin, 'rawdesk-launcher'));
  copyFileSync(join(task, 'bin/process-identity'), join(bin, 'process-identity'));
  copyFileSync(process.env.S6CTL_PROXY, join(bin, 'rawdesk-tree-proxy'));
  copyFileSync(process.execPath, join(stage, 'runtime/bin/node'));
  mkdirSync(join(stage, 'apps/supervisor/config'), { recursive: true });
  copyFileSync(join(source, 'apps/supervisor/config/agent-profiles.json'), join(stage, 'apps/supervisor/config/agent-profiles.json'));
  writeFileSync(join(bin, 'package.json'), '{"type":"module"}');
  for (const name of ['supervisor', 'engine', 'driver-host', 'cli']) {
    let entry = join(source, 'apps', name, 'target/src/main.js');
    if (synthetic && name === 'supervisor') {
      const copy = join(home, 'supervisor');
      cpSync(dirname(entry), copy, { recursive: true });
      symlinkSync(join(source, 'apps/supervisor/node_modules'), join(copy, 'node_modules'));
      writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
      const file = join(copy, 'start-tree.js');
      const boot = "promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])";
      const code = readFileSync(file, 'utf8');
      assert.equal(code.split(boot).length, 2);
      writeFileSync(file, code.replace(boot, "Promise.resolve({stdout:'s6ctl-fixture-boot'})"));
      const dev = join(copy, 'dev-instance.js');
      const devBoot = "execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim()";
      const service = readFileSync(dev, 'utf8');
      assert.equal(service.split(devBoot).length, 2);
      writeFileSync(dev, service.replace(devBoot, "'s6ctl-fixture-boot'"));
      entry = join(copy, 'main.js');
    }
    writeFileSync(join(bin, name + '.js'), 'await import(' + JSON.stringify(pathToFileURL(entry).href) + ');\n');
  }
  const hash = createHash('sha256');
  function digest(parent) {
    for (const name of readdirSync(join(stage, parent), { encoding: 'buffer' }).sort(Buffer.compare)) {
      const path = join(parent, name.toString());
      const file = join(stage, path);
      const stat = lstatSync(file);
      const kind = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file';
      const data = kind === 'file' ? readFileSync(file) : kind === 'link' ? readlinkSync(file, { encoding: 'buffer' }) : Buffer.alloc(0);
      const header = Buffer.from(JSON.stringify([path.normalize('NFD'), kind, stat.mode & 0o111, data.length]));
      const size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(header.length));
      hash.update(size).update(header).update(data);
      if (kind === 'directory') digest(path);
    }
  }
  digest('');
  const build = { buildId: 's6ctl', artifactDigest: hash.digest('hex') };
  const manifest = { platform: 'darwin', arch: process.arch, engineVersion: 1, build,
    sourceRepository: 'fixture/rawdesk', sourceTree: '1'.repeat(40), sourceCommit: '2'.repeat(40) };
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = keys.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  const bytes = Buffer.from(canonicalOwnerJSON(manifest));
  writeFileSync(join(root, 'build-public-key.x963'), point);
  writeFileSync(join(stage, 'build-manifest.json'), JSON.stringify({ manifest, proof: {
    publicKeyRef: 'sha256:' + sha256(point), manifestDigest: sha256(bytes), signature: sign('sha256', bytes, keys.privateKey).toString('base64') } }));
  const installed = macOSLayout.versionDirectory(build.buildId, build.artifactDigest);
  renameSync(stage, join(root, installed));
  symlinkSync(installed, join(root, 'current'));
}

export async function until(read, label, ms = 20_000) {
  const signal = AbortSignal.timeout(ms);
  do {
    const result = await read();
    if (result) return result;
    await delay(50, undefined, { signal }).catch(() => {}); // test-rules: allow 等待外部独立进程（launchd/engine/process-identity）状态变化的轮询间隔
  } while (!signal.aborted);
  assert.fail('Timed out waiting for ' + label);
}
