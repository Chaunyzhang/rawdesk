/**
 * 界面出错和关键耗时写进本机诊断日志（经主进程过白名单）。
 * 只送错误码、裁剪前的调用栈和分段名，不送错误消息、页面内容和参数；浏览器预览里没有 preload，什么也不做。
 */
type Report = Parameters<Window['rawdeskDiagnostics']['report']>[0];

const api = () => (typeof window !== 'undefined' ? window.rawdeskDiagnostics : undefined);

function send(report: Report) {
  void api()?.report(report).catch(() => {});
}

/** 一次出错：错误码取 error.code，没有就取类型名；消息不送 */
export function reportFault(error: unknown, segment: string, ids: { commandId?: string; correlationId?: string; method?: string } = {}) {
  const value = error as { code?: unknown; name?: unknown; stack?: unknown; error?: { code?: unknown } } | null;
  const code = typeof value?.error?.code === 'string' ? value.error.code
    : typeof value?.code === 'string' ? value.code : typeof value?.name === 'string' ? value.name : 'RENDERER_ERROR';
  send({ kind: 'fault', code, segment, ...(typeof value?.stack === 'string' && { stack: value.stack }),
    ...(ids.commandId && { commandId: ids.commandId }), ...(ids.correlationId && { correlationId: ids.correlationId }),
    ...(ids.method && { method: ids.method }) });
}

/** 一段耗时：从点下到看见结果，或首轮读的一项 */
export function reportTiming(segment: string, durationMs: number, result = 'ok', commandId?: string) {
  send({ kind: 'timing', segment, durationMs, result, ...(commandId && { commandId }) });
}

/** 量一段异步工作的耗时，结果原样返回 */
export async function timed<T>(segment: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    const value = await work();
    reportTiming(segment, performance.now() - started);
    return value;
  } catch (error) {
    reportTiming(segment, performance.now() - started, 'failed');
    throw error;
  }
}
