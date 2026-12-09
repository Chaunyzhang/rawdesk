// 浏览器预览用的模拟 preload：没有 Electron 时装上。第 1 批每个方法都返回“预览没有数据”的失败；
// 第 2 批起按画面换成零 / 常规 / 超多三组假数据。正式的 Electron 入口不引用这里。
const globals = ['rawdeskMail', 'rawdeskOwner', 'rawdeskWork', 'rawdeskIntervention', 'rawdeskOriginals', 'rawdeskApproval', 'rawdeskOrganization', 'rawdeskHarness', 'rawdeskCollaboration', 'rawdeskRuntime'] as const;

const unavailable = (name: string) =>
  new Proxy({}, {
    get: (_, method) => () => Promise.reject(new Error(`预览模式没有 ${name}.${String(method)} 的数据`)),
  });

export function installPreviewBridge(): void {
  const target = window as unknown as Record<string, unknown>;
  target['rawdeskPreview'] = true;
  for (const name of globals) target[name] ??= unavailable(name);
  // 预览里读不到本机装的 Agent：没有图标（行首用通用图标），也没有能连的登录，登录接口返回不支持
  target['rawdeskAgents'] ??= {
    icons: async () => ({}),
    logins: async () => [],
    models: async () => [],
    canLogin: () => false,
    login: async () => ({ ok: false, error: { code: 'PROTOCOL_UNSUPPORTED', retry: 'none', location: 'desktop.agents', correlationId: '' } }),
  };
  // 链接在预览里就用浏览器新标签页打开，规则和主进程一样只认 http / https
  target['rawdeskLinks'] ??= {
    open: async (url: string) => {
      const ok = /^https?:\/\//i.test(url);
      if (ok) window.open(url, '_blank', 'noopener,noreferrer');
      return ok;
    },
  };
}
