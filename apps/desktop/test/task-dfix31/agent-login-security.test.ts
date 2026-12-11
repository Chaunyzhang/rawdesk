import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';

const willQuitListeners: (() => void)[] = [];
vi.mock('electron', () => ({
  app: {
    once: vi.fn((event: string, fn: () => void) => {
      if (event === 'will-quit') willQuitListeners.push(fn);
    }),
    getPath: vi.fn(),
  },
  nativeImage: {},
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn() },
}));

const { agentLogin, loginScript, manualLoginCommand, mountAgents, validateLoginLaunch } = await import('../../src/main/agents.js');
const { createAgentApi } = await import('../../src/preload/agents.js');
const { agentLogin: uiAgentLogin, canLogin } = await import('../../src/ui/shared/api/agents.js');
const { installPreviewBridge } = await import('../../src/ui/shared/api/preview.js');
const { errorText } = await import('../../src/ui/features/desk/ops.js');

const run = promisify(execFile);
const dirs: string[] = [];
const scratch = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-dfix31-'));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  willQuitListeners.length = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const world: WorldAddress = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };

it('validates login launch payloads strictly and rejects illegal env keys, NUL bytes, and relative paths (must-fix #5)', () => {
  const good = { executable: '/usr/bin/codex', cwd: '/tmp', args: ['login'], env: { CODEX_HOME: '/tmp/codex', PATH: '/usr/bin' } };
  expect(validateLoginLaunch(good, 'darwin')).toEqual(good);
  expect(validateLoginLaunch({ ...good, executable: 'relative/codex' }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, cwd: 'relative/dir' }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, executable: '/usr/bin/codex\0x' }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, args: ['ok', 'bad\0arg'] }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, env: { '': 'v' } }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, env: { 'A=B': 'v' } }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, env: { '-S': 'v' } }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, env: { '1BAD': 'v' } }, 'darwin')).toBeUndefined();
  expect(validateLoginLaunch({ ...good, env: { GOOD: 'bad\0val' } }, 'darwin')).toBeUndefined();
  expect(() => loginScript({ ...good, env: { 'A=B': '1' } }, '/tmp/status')).toThrow();
  expect(() => loginScript(good, '/tmp/bad\0status')).toThrow();

  // Windows 绝对路径校验在任意平台均成立
  const winLaunch = {
    executable: 'C:\\Program Files\\Codex\\codex.exe',
    cwd: 'C:\\Users\\owner',
    args: ['login'],
    env: { CODEX_HOME: "C:\\Users\\o'neil\\.codex" },
  };
  expect(validateLoginLaunch(winLaunch, 'win32')).toEqual(winLaunch);
  expect(manualLoginCommand(winLaunch, 'win32')).toBe(
    "$env:CODEX_HOME='C:\\Users\\o''neil\\.codex'; & 'C:\\Program Files\\Codex\\codex.exe' 'login'",
  );
  expect(manualLoginCommand(good, 'linux')).toBe("CODEX_HOME='/tmp/codex' '/usr/bin/codex' 'login'");

  // 跨平台检查生成的 macOS loginScript 结构（含中断 trap、原子写 status.tmp 再 mv、/bin/sh exec 防 '=' 歧义、TERM 置于 env 之后）
  const rendered = loginScript(good, '/tmp/rawdesk-status');
  expect(rendered).toContain("printf '%s\\n' \"$1\" > '/tmp/rawdesk-status.tmp' && mv -f '/tmp/rawdesk-status.tmp' '/tmp/rawdesk-status'");
  expect(rendered).toContain("trap 'finish 129; exit 129' HUP");
  expect(rendered).toContain("trap 'finish 130; exit 130' INT");
  expect(rendered).toContain("trap 'finish 143; exit 143' TERM");
  expect(rendered).toContain("trap 'finish $?' EXIT");
  expect(rendered).toContain(`"TERM=$TERM" /bin/sh -c 'exec "$@"' _ "$@"`);
});

it.skipIf(process.platform === 'win32')(
  'does not let = in executable confuse /usr/bin/env, writes status on cd failure and SIGINT, and preserves Terminal TERM (must-fix #5 & #6)',
  async () => {
    const dir = await scratch();

    // 1) executable 含 '=' 时必须尝试执行该可执行文件本身，绝不能被 env 当成环境变量赋值去执行 args[0]（/bin/echo）
    const statusEq = join(dir, 'status-eq');
    const scriptEq = join(dir, 'eq.command');
    await writeFile(
      scriptEq,
      loginScript(
        {
          executable: join(dir, 'x=y', 'nonexistent-cmd'),
          args: ['/bin/echo', 'SHOULD_NOT_RUN'],
          cwd: dir,
          env: { PATH: '/usr/bin:/bin', TERM: 'dumb' },
        },
        statusEq,
      ),
      { mode: 0o700 },
    );
    const eqRes = await run('/bin/sh', [scriptEq]).then(
      (r) => ({ ok: true as const, stdout: r.stdout }),
      (err: { code?: number; stdout?: string }) => ({ ok: false as const, code: err.code, stdout: err.stdout ?? '' }),
    );
    expect(eqRes.ok).toBe(false);
    expect(eqRes.stdout).not.toContain('SHOULD_NOT_RUN');
    expect(Number((await readFile(statusEq, 'utf8')).trim())).toBeGreaterThan(0);

    // 2) Terminal 的 TERM 必须压过引擎传入的 TERM=dumb
    const statusTerm = join(dir, 'status-term');
    const outTerm = join(dir, 'term.out');
    const scriptTerm = join(dir, 'term.command');
    await writeFile(
      scriptTerm,
      loginScript(
        {
          executable: '/bin/sh',
          args: ['-c', 'printf "%s" "$TERM" > "$1"', '_', outTerm],
          cwd: dir,
          env: { PATH: '/usr/bin:/bin', TERM: 'dumb' },
        },
        statusTerm,
      ),
      { mode: 0o700 },
    );
    await run('/bin/sh', [scriptTerm], { env: { ...process.env, TERM: 'xterm-256color' } });
    expect(await readFile(outTerm, 'utf8')).toBe('xterm-256color');
    expect((await readFile(statusTerm, 'utf8')).trim()).toBe('0');

    // 3) cd 失败时 EXIT trap 立即写 status，避免主进程空等 15 分钟
    const statusCd = join(dir, 'status-cd');
    const scriptCd = join(dir, 'cd.command');
    await writeFile(
      scriptCd,
      loginScript({ executable: '/bin/sh', args: ['-c', 'exit 0'], cwd: join(dir, 'missing-cwd'), env: { PATH: '/usr/bin:/bin' } }, statusCd),
      { mode: 0o700 },
    );
    await expect(run('/bin/sh', [scriptCd])).rejects.toMatchObject({ code: 1 });
    expect((await readFile(statusCd, 'utf8')).trim()).toBe('1');

    // 4) 用户按 Ctrl+C (SIGINT) 时 INT trap 立即写 status 130
    const statusInt = join(dir, 'status-int');
    const readyFile = join(dir, 'ready');
    const scriptInt = join(dir, 'int.command');
    await writeFile(
      scriptInt,
      loginScript(
        {
          executable: '/bin/sh',
          args: ['-c', 'printf ok > "$1"; exec sleep 30', '_', readyFile],
          cwd: dir,
          env: { PATH: '/usr/bin:/bin' },
        },
        statusInt,
      ),
      { mode: 0o700 },
    );
    const child = spawn('/bin/sh', [scriptInt], { detached: true, stdio: 'ignore' });
    // 等子进程就绪后发送 SIGINT 到进程组（带次数上限，防止子进程起不来时死循环）
    let spins = 0;
    while (!existsSync(readyFile) && spins++ < 50_000) await new Promise((r) => setImmediate(r));
    expect(existsSync(readyFile)).toBe(true);
    process.kill(-child.pid!, 'SIGINT');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect((await readFile(statusInt, 'utf8')).trim()).toBe('130');
  },
);

it('deduplicates concurrent logins, cleans temp dirs synchronously on will-quit, and gives usable non-macOS fallback without misleading version error (must-fix #5, #6, #7)', async () => {
  const rescanCalls: unknown[] = [];
  const openedScripts: string[] = [];
  let releaseTerminal!: () => void;
  const terminalGate = new Promise<void>((r) => {
    releaseTerminal = r;
  });

  const makeClient = (launch: unknown) => ({
    instance: { deviceId: world.deviceId, instanceId: world.instanceId },
    query: async () => launch,
    command: async (req: unknown) => {
      rescanCalls.push(req);
      return { status: 'applied' };
    },
  });

  // 1) 非 macOS（Linux / Windows）：返回 PROTOCOL_UNSUPPORTED + 可用官方命令，errorText 绝不报“界面与引擎版本不匹配”
  const linuxLaunch = { executable: '/usr/local/bin/codex', cwd: '/home/owner', args: ['login'], env: { CODEX_HOME: '/home/owner/.rawdesk-codex' } };
  const linuxRes = await agentLogin(
    { client: async () => makeClient(linuxLaunch) as never, instance: { instanceId: world.instanceId, instanceRoot: '/tmp', userData: '' } },
    world,
    'codex',
    new AbortController().signal,
    { platform: 'linux' },
  );
  expect(linuxRes.ok).toBe(false);
  if (!linuxRes.ok) {
    const msg = errorText(linuxRes.error);
    expect(msg).not.toContain('版本不匹配');
    expect(msg).toContain('在终端里运行：');
    expect(msg).toContain("CODEX_HOME='/home/owner/.rawdesk-codex' '/usr/local/bin/codex' 'login'");
  }

  const winLaunch = { executable: 'C:\\Tools\\claude.exe', cwd: 'C:\\Users\\owner', args: ['auth', 'login'], env: {} };
  const winRes = await agentLogin(
    { client: async () => makeClient(winLaunch) as never, instance: { instanceId: world.instanceId, instanceRoot: '/tmp', userData: '' } },
    world,
    'claude',
    new AbortController().signal,
    { platform: 'win32' },
  );
  expect(winRes.ok).toBe(false);
  if (!winRes.ok) {
    const msg = errorText(winRes.error);
    expect(msg).not.toContain('版本不匹配');
    expect(msg).toContain('在 PowerShell 里运行：');
    expect(msg).toContain("& 'C:\\Tools\\claude.exe' 'auth' 'login'");
  }

  // 2) 引擎返回非法 launch（env 含 '=' 或相对路径）时拒绝执行，不建临时目录也不拉起终端
  const badLaunch = { executable: 'relative-bin', cwd: '/tmp', args: [], env: { 'BAD=KEY': '1' } };
  const badRes = await agentLogin(
    { client: async () => makeClient(badLaunch) as never },
    world,
    'codex',
    new AbortController().signal,
    { platform: 'darwin', openTerminal: async () => { throw new Error('must not open terminal'); } },
  );
  expect(badRes).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });

  // 3) 跨实例 target 被拒绝（INSTANCE_MISMATCH）
  const mismatch = await agentLogin(
    { client: async () => makeClient(linuxLaunch) as never, instance: { instanceId: world.instanceId, instanceRoot: '/tmp', userData: '' } },
    { ...world, instanceId: 'other-inst' },
    'codex',
    new AbortController().signal,
    { platform: 'darwin' },
  );
  expect(mismatch).toMatchObject({ ok: false, error: { code: 'INSTANCE_MISMATCH' } });

  // 4) 并发防重入 + 读到空 status 文件继续等待（建议改 6）+ macOS 成功路径 + 临时目录清理（通过 mountAgents 挂载）
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  let statusDir = '';
  let waitCount = 0;
  mountAgents(
    {
      instance: { instanceId: world.instanceId, instanceRoot: '/tmp', userData: '' },
      handle: (ch, fn) => {
        handlers.set(ch, fn as unknown as (...args: unknown[]) => Promise<unknown>);
      },
      client: async () => makeClient(linuxLaunch) as never,
    },
    {
      platform: 'darwin',
      openTerminal: async (script) => {
        openedScripts.push(script);
        statusDir = join(script, '..');
        await terminalGate;
        // 先写一个空 status 文件模拟竞争：主进程不能当成退出码空串提前失败，必须继续等
        await writeFile(join(statusDir, 'status'), '');
      },
      wait: async () => {
        waitCount++;
        if (waitCount === 1) await writeFile(join(statusDir, 'status'), '0\n');
      },
    },
  );
  const loginHandler = handlers.get('agents:login')!;
  const p1 = loginHandler({}, world, 'codex');
  const p2 = loginHandler({}, world, 'codex');
  releaseTerminal();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual({ ok: true, value: true });
  expect(r2).toEqual({ ok: true, value: true });
  expect(waitCount).toBe(1);
  // 同一 driverId 并发点击只打开一个 Terminal 窗口
  expect(openedScripts).toHaveLength(1);
  expect(rescanCalls).toHaveLength(1);
  expect(existsSync(statusDir)).toBe(false);

  // 5) App 退出（will-quit）同步删除正在进行中的临时登录目录，不留残余脚本
  willQuitListeners.length = 0;
  handlers.clear();
  let midLoginDir = '';
  let markStarted!: () => void;
  const started = new Promise<void>((r) => {
    markStarted = r;
  });
  mountAgents(
    {
      instance: { instanceId: world.instanceId, instanceRoot: '/tmp', userData: '' },
      handle: (ch, fn) => {
        handlers.set(ch, fn as unknown as (...args: unknown[]) => Promise<unknown>);
      },
      client: async () => makeClient(linuxLaunch) as never,
    },
    {
      platform: 'darwin',
      openTerminal: async (script) => {
        midLoginDir = join(script, '..');
        markStarted();
      },
      wait: (_ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    },
  );
  const pendingLogin = handlers.get('agents:login')!({}, world, 'claude');
  await started;
  expect(existsSync(midLoginDir)).toBe(true);
  // 触发 will-quit：必须同步删掉临时目录
  for (const fn of willQuitListeners) fn();
  expect(existsSync(midLoginDir)).toBe(false);
  await expect(pendingLogin).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_LOGIN_REQUIRED' } });
});

it('exposes canLogin platform capability and prevents TypeError in preview mode (must-fix #7)', async () => {
  expect(createAgentApi({ invoke: async () => undefined }, 'darwin').canLogin()).toBe(true);
  expect(createAgentApi({ invoke: async () => undefined }, 'win32').canLogin()).toBe(false);
  expect(createAgentApi({ invoke: async () => undefined }, 'linux').canLogin()).toBe(false);

  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {};
  try {
    installPreviewBridge();
    expect(canLogin()).toBe(false);
    const out = await uiAgentLogin(world, 'codex');
    expect(out).toMatchObject({ ok: false, error: { code: 'PROTOCOL_UNSUPPORTED', location: 'desktop.agents' } });
    if (!out.ok) {
      expect(errorText(out.error)).toBe('当前系统暂不支持从窗口拉起终端登录，请在终端里手动运行 Agent 登录命令');
    }
  } finally {
    (globalThis as { window?: unknown }).window = prev;
  }
});
