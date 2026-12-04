import type { Receipt } from '@rawdesk/contracts/base';

export async function presentOwner(run: () => Promise<Receipt>, json: boolean): Promise<number> {
  let result;
  try {
    result = await run();
  } catch (failure) {
    const { error, code, message, version, requiredVersion, ownerService } = failure as {
      error?: string | { code: string }; code?: string; message?: string; version?: number; requiredVersion?: number; ownerService?: boolean
    };
    const detail = error ?? code ?? (failure instanceof SyntaxError ? 'INVALID_ARGUMENT' : message ?? 'OWNER_AUTH_UNAVAILABLE');
    const reason = typeof detail === 'string' ? detail : detail.code;
    const desktop = ['PROTOCOL_UNSUPPORTED', 'CONNECTION_REJECTED', 'ACCESS_DENIED', 'HOST_OFFLINE', 'ENOENT'].includes(reason)
      && ownerService === true;
    result = reason === 'OWNER_CANCELLED' ? { status: 'cancelled' } :
      { status: 'failed', error: detail, ...(version !== undefined && { version, requiredVersion }),
        ...(desktop && { hint: '请使用桌面端完成本人确认。' }) };
  }
  console.log(json ? JSON.stringify(result) : [result.status,
    'error' in result && (typeof result.error === 'string' ? result.error : result.error?.code),
    'commandId' in result && result.commandId, 'hint' in result && result.hint].filter(Boolean).join(' '));
  return result.status === 'applied' || result.status === 'received' ? 0 : 1;
}
