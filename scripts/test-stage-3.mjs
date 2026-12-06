import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { arch, release, type, version } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startVitest } from 'vitest/node';
import { platformLayout } from '@rawdesk/contracts/base';

const root = fileURLToPath(new URL('../', import.meta.url));
const stage = 'apps/supervisor/test/stage-3/';
const trees = stage + 'acceptance/trees.stage.test.ts';
const attachment = stage + 'acceptance/attachment.stage.test.ts';
const mixed = 'apps/engine/test/stage-3/task-22/mixed-version.test.ts';
const usage = [
  'node scripts/test-stage-3.mjs --pressure --machine host|low --native-build <version-directory> [--trees n] [--hot-percent n]',
  'node scripts/test-stage-3.mjs --attachment [--small]',
  'node scripts/test-stage-3.mjs --capacity --native-build <version-directory> [--trees n]',
  'node scripts/test-stage-3.mjs --compat',
  'node scripts/test-stage-3.mjs --site native|companies|executor|rollback [--native-build <version-directory>]',
  '  --site also accepts --command-id <marker> --log <local-jsonl> (repeatable), --auth-mode apiKey|subscription and --program-version <observed-version>',
  '  Use --small for a local fixture. Set --peak-basis to observed or stage-limit and use --trees to record a revised formal size.',
];
const site = {
  native: { minutes: 4, receipts: [
    '从可信 Mac 取得构建公钥指纹，与 Windows 锚定指纹核对。记验签与载荷摘要、启动版本。',
    '通过当前系统服务管理器重启隔离实例。核原代理及官方进程的启动身份、原输出和接回回执，单记注销再登录结果。',
  ] },
  companies: { minutes: 6, receipts: [
    'Mac 与 Windows 分别开公司根。记同一个命令号下的两端公司与设备、本人配对和撤配对回执。',
    'A 下线前交单，B 离线期间交货，A 恢复后读原岗收件、两端提交位置、连续水位和空洞。核同基准两稿、移交和同端口不同标记。',
    '引用独立附件续传读数。撤权后用旧连接提交新操作，记实际拒绝回执。',
  ] },
  executor: { minutes: 13, receipts: [
    'Windows 改用独立执行机根，核无公司库。选原岗、设备、工作目录和实际登录账号，开轮并回传真实工具成果。',
    '逐项记录三家已测程序版本、认证、权限模式、原轮插话与打断。核缺两类授权仍开轮、逐项授权与主机审批结果。',
    '断连时记原轮输出、新 CLI 与 MCP 的 HOST_OFFLINE。恢复后录两端水位、执行机缓冲与实际释放、原消费及主机可打开的成果。',
  ] },
  rollback: { minutes: 7, receipts: [
    '核两个实际账号的设备绑定与原消费。保持 Mac 现有本机轮在途，可信端完成本人批准、签名切版与退版。',
    '新旧原生候选维持同一配对，记录协议交集、缺能力的明确回复和上一代会话凭证被拒。',
    '在保留候选上用原库执行本机读写。核原批准、消费和交货没有重复；支持范围按实际验证组合填写。',
  ] },
};

const { values } = parseArgs({ options: {
  list: { type: 'boolean' }, pressure: { type: 'boolean' }, attachment: { type: 'boolean' },
  capacity: { type: 'boolean' }, compat: { type: 'boolean' }, site: { type: 'string' },
  machine: { type: 'string' }, trees: { type: 'string' }, 'hot-percent': { type: 'string' },
  small: { type: 'boolean' }, 'native-build': { type: 'string' }, 'peak-basis': { type: 'string' },
  'command-id': { type: 'string' }, log: { type: 'string', multiple: true },
  'auth-mode': { type: 'string' }, 'program-version': { type: 'string' },
} });
const selected = ['list', 'pressure', 'attachment', 'capacity', 'compat', 'site'].filter(key => values[key]);
if (selected.length !== 1) throw Error(usage.join('\n'));
const layout = platformLayout();
const host = { platform: process.platform, os: type(), release: release(), version: version(), arch: arch(),
  node: process.version, serviceManager: layout.serviceManager };
if (layout.serviceManager === 'launchd') {
  host.productVersion = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
}
const env = process.env;
for (const name of Object.keys(env)) if (name.startsWith('RAWDESK_') && !name.startsWith('RAWDESK_S3_')) delete env[name];

async function candidate(directory) {
  if (!directory) return null;
  const binary = join(directory, layout.versionFiles.binaries, process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(binary)) hash.update(bytes);
  const file = join(directory, 'build-manifest.json');
  const manifest = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).manifest : undefined;
  return { proxySha256: hash.digest('hex'), ...(manifest && {
    declaredBuild: manifest.build?.buildId, declaredCommit: manifest.sourceCommit, declaredPlatform: manifest.platform,
  }) };
}

async function trace(paths, marker) {
  if (!paths?.length) return [];
  if (!marker) throw Error('--log requires --command-id');
  const samples = [];
  for (const path of paths) {
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    for await (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.commandId !== marker || !Number.isFinite(entry.durationMs) || entry.durationMs < 0) continue;
      const { component, result, durationMs, time } = entry;
      if (!['engine', 'supervisor'].includes(component) || typeof result !== 'string' ||
          !/^(?:[A-Z][A-Z_]*|ready|received|applied|read|nofile-limited)$/.test(result) ||
          typeof time !== 'string' || !Number.isFinite(Date.parse(time))) continue;
      samples.push({ component, result, durationMs, time });
    }
  }
  return samples;
}

async function runFiles(files, testNamePattern) {
  const tests = await startVitest('test', [], {
    root, include: files, run: true, watch: false, silent: false, reporters: ['verbose'],
    ...(testNamePattern && { testNamePattern }),
  });
  await tests.close();
}

switch (selected[0]) {
  case 'list':
    console.log(usage.join('\n'));
    break;
  case 'site': {
    if (!Object.hasOwn(site, values.site)) throw Error('Choose native, companies, executor or rollback');
    if (values['auth-mode'] && !['apiKey', 'subscription'].includes(values['auth-mode'])) throw Error('Invalid authentication mode');
    console.log(JSON.stringify({ host, phase: values.site, candidate: await candidate(values['native-build']),
      authentication: values['auth-mode'] ?? 'unknown', programVersion: values['program-version'] ?? 'unknown',
      commandId: values['command-id'], localTrace: await trace(values.log, values['command-id']), ...site[values.site] }, null, 2));
    break;
  }
  case 'compat':
    execFileSync(process.execPath, ['scripts/test-compat.mjs', '--stage-3-fixtures'], { cwd: root, stdio: 'inherit' });
    await runFiles([mixed]);
    break;
  default: {
    if (values.machine && !['host', 'low'].includes(values.machine)) throw Error('Choose host or low');
    if (values['peak-basis'] && !['observed', 'stage-limit'].includes(values['peak-basis'])) throw Error('Unknown peak basis');
    if (values['peak-basis'] === 'observed' && !values.trees) throw Error('Supply the tree count from the observed peak');
    if (values.small) env.RAWDESK_S3_SAMPLE = 'small';
    if (values['native-build']) env.RAWDESK_S3_NATIVE_BUILD = values['native-build'];
    if (values['hot-percent']) env.RAWDESK_S3_HOT_PERCENT = values['hot-percent'];
    const phase = selected[0];
    if (phase !== 'attachment') {
      const count = values.trees ?? (values.small ? '2' : phase === 'capacity' || values.machine === 'low' ? '20' : '50');
      env.RAWDESK_S3_TREES = count;
      console.log(JSON.stringify({ host, phase, candidate: await candidate(env.RAWDESK_S3_NATIVE_BUILD), trees: Number(count),
        machine: values.machine ?? (phase === 'capacity' ? 'low' : 'host'), peakBasis: values.small ? 'fixture' : values['peak-basis'] ?? 'stage-limit',
        authentication: 'simulatedVendor' }));
      await runFiles([trees], '^' + phase + ':');
    } else {
      console.log(JSON.stringify({ host, phase, authentication: 'temporaryDeviceCertificates' }));
      await runFiles([attachment]);
    }
  }
}
