import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

// Every diagnostic line, trace span, crash summary and bundle entry passes through
// this allowlist. Anything not named here is dropped, never stringified.
export const components = ['engine', 'supervisor', 'driver-host', 'desktop', 'renderer', 'cli', 'tree-proxy'] as const;
export type Component = typeof components[number];

export const faultCategories = ['network', 'login', 'disk', 'plugin', 'permission', 'vendor', 'protocol', 'internal'] as const;
export type FaultCategory = typeof faultCategories[number];

export interface LogFields {
  kind: 'op' | 'fault' | 'subscription' | 'process' | 'span' | 'mark' | 'dropped' | 'pressure' | 'crash';
  method?: string;
  toolName?: string;
  pluginId?: string;
  roleId?: string;
  commandId?: string;
  correlationId?: string;
  callId?: string;
  attemptId?: string;
  spanId?: string;
  type?: string;
  result?: string;
  code?: string;
  category?: FaultCategory;
  at?: string;
  durationMs?: number;
  segment?: string;
  reason?: string;
  stack?: string;
  readings?: Record<string, number>;
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const tokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const locationPattern = /^[A-Za-z0-9_./@-]{1,120}(?::\d{1,6})?$/;

// A value that fails its shape is replaced by a short digest so lines stay joinable
// without carrying a path, a message or a secret that slipped into an id slot.
export function digest(value: string) {
  return 'h:' + createHash('sha256').update(value).digest('hex').slice(0, 12);
}

const idOf = (value: unknown) => typeof value === 'string' && value
  ? (idPattern.test(value) && !looksSecret(value) ? value : digest(value)) : undefined;
const tokenOf = (value: unknown) => typeof value === 'string' && tokenPattern.test(value) && !looksSecret(value) ? value : undefined;

const secretShapes = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\bgh[opusr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:access[_-]?token|refresh[_-]?token|token|authorization|cookie|set-cookie|api[_-]?key|secret|password|passwd)["']?\s*[:=]\s*["']?[^\s"',;]{4,}/gi,
  /\b[A-Fa-f0-9]{40,}\b/g,
  /\b[A-Za-z0-9+/]{48,}={0,2}/g,
];

export function looksSecret(value: string) {
  return secretShapes.some(shape => { shape.lastIndex = 0; return shape.test(value); });
}

let home = safeHome();
function safeHome() { try { return homedir(); } catch { return ''; } }
export function setHomeForTest(value: string) { home = value; }

// Free text never enters a record directly. Only stack frames survive, after the
// home directory, URL paths and queries, and anything secret-shaped are removed.
export function scrubText(text: string) {
  let out = text;
  if (home && home.length > 1) out = out.split(home).join('~');
  out = out.replace(/\/(?:Users|home)\/[^/\s:)]+/g, '~').replace(/[A-Za-z]:\\Users\\[^\\\s:)]+/gi, '~');
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@]*@)?([^/\s?#:]+)(:\d+)?[^\s)]*/gi, '$1$3$4');
  for (const shape of secretShapes) out = out.replace(shape, '[redacted]');
  return out;
}

export function trimStack(stack: unknown, frames = 12) {
  if (typeof stack !== 'string') return undefined;
  const kept = stack.split('\n').map(line => line.trim()).filter(line => line.startsWith('at ')).slice(0, frames);
  return kept.length ? scrubText(kept.join('\n')).slice(0, 4096) : undefined;
}

// The first frame inside RawDesk code, as file:line with the directory dropped.
export function locationOf(stack: unknown) {
  if (typeof stack !== 'string') return undefined;
  for (const line of stack.split('\n')) {
    const match = /\(?((?:file:\/\/)?[^\s()]+):(\d+):\d+\)?\s*$/.exec(line.trim());
    if (!match || line.includes('node:') || line.includes('node_modules')) continue;
    const file = match[1]!.split(/[\\/]/).slice(-2).join('/');
    const location = file + ':' + match[2];
    if (locationPattern.test(location)) return location;
  }
  return undefined;
}

const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export type LooseFields = { [K in keyof LogFields]?: LogFields[K] | undefined } & Record<string, unknown>;

export function cleanFields(fields: LooseFields): Partial<LogFields> {
  const out: Partial<LogFields> = {};
  if (typeof fields.kind === 'string' && tokenPattern.test(fields.kind)) out.kind = fields.kind as LogFields['kind'];
  const method = tokenOf(fields.method); if (method) out.method = method;
  for (const key of ['commandId', 'correlationId', 'callId', 'attemptId', 'spanId', 'toolName', 'pluginId', 'roleId'] as const) {
    const value = idOf(fields[key]); if (value) out[key] = value;
  }
  for (const key of ['type', 'result', 'code', 'segment', 'reason'] as const) {
    const value = tokenOf(fields[key]); if (value) out[key] = value;
  }
  if (faultCategories.includes(fields.category as FaultCategory)) out.category = fields.category as FaultCategory;
  if (typeof fields.at === 'string') {
    const at = scrubText(fields.at);
    if (locationPattern.test(at)) out.at = at;
  }
  const duration = finite(fields.durationMs); if (duration !== undefined) out.durationMs = Math.round(duration * 10) / 10;
  if (typeof fields.stack === 'string') out.stack = trimStack(fields.stack) ?? scrubText(fields.stack).slice(0, 4096);
  if (fields.readings && typeof fields.readings === 'object') {
    const readings: Record<string, number> = {};
    for (const [name, value] of Object.entries(fields.readings)) {
      const number = finite(value);
      if (number !== undefined && tokenPattern.test(name)) readings[name] = number;
    }
    if (Object.keys(readings).length) out.readings = readings;
  }
  return out;
}

// Errors keep only their stable code, constructor name, location and trimmed stack.
// Messages carry paths, vendor text and customer content, so they never leave.
export function errorFields(error: unknown) {
  const value = error as { code?: unknown; name?: unknown; stack?: unknown; error?: { code?: unknown } } | null;
  const code = typeof value?.error?.code === 'string' ? value.error.code
    : typeof value?.code === 'string' ? value.code
    : typeof value?.name === 'string' ? value.name : typeof error;
  return { code: tokenOf(code) ?? 'unknown', at: locationOf(value?.stack), stack: trimStack(value?.stack) };
}

const networkCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'HOST_OFFLINE', 'EXTERNAL_UNAVAILABLE', 'PEER_IDENTITY_MISMATCH', 'UND_ERR_SOCKET', 'ECONNABORTED']);
const diskCodes = new Set(['ENOSPC', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EDQUOT', 'EROFS', 'EIO', 'EMFILE', 'ENFILE', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_BUSY', 'SQLITE_CORRUPT', 'CONFIG_CORRUPT']);
const permissionCodes = new Set(['EACCES', 'EPERM', 'ACCESS_DENIED', 'INSTANCE_MISMATCH']);
const loginCodes = new Set(['ACCOUNT_LOGIN_REQUIRED']);
const protocolCodes = new Set(['PROTOCOL_UNSUPPORTED', 'INVALID_ARGUMENT', 'SyntaxError']);

export function categoryOf(code: string, hint?: FaultCategory): FaultCategory {
  if (hint) return hint;
  if (networkCodes.has(code)) return 'network';
  if (diskCodes.has(code) || code.startsWith('SQLITE_IOERR')) return 'disk';
  if (permissionCodes.has(code)) return 'permission';
  if (loginCodes.has(code)) return 'login';
  if (protocolCodes.has(code)) return 'protocol';
  return 'internal';
}
