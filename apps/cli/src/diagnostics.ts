import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { previewBundle, exportBundle } from '@rawdesk/diagnostics/bundle';
import { readCrashes } from '@rawdesk/diagnostics/crash';
import { readAudit } from '@rawdesk/diagnostics/audit';
import { logs, lost, metrics, present, slowest, traceOf } from '@rawdesk/diagnostics/query';
import { localFailure, localInstanceRoot } from '@rawdesk/device-transport/local';

// Read-only views over the local diagnostic files. They need neither the desktop
// nor a running engine, and every line passes the same allowlist on the way out.
export const diagnosticsCommands = ['logs', 'slow', 'lost', 'trace', 'metrics', 'audit', 'crashes', 'export'] as const;

export function parseSince(value: string | undefined, now: number) {
  if (value === undefined) return undefined;
  const relative = /^(\d+)(s|m|h|d)$/.exec(value);
  if (relative) return now - Number(relative[1]) * { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[relative[2] as 's' | 'm' | 'h' | 'd'];
  const at = Date.parse(value);
  if (Number.isNaN(at)) throw localFailure('INVALID_ARGUMENT');
  return at;
}

export async function runDiagnosticsCli(argv: string[], options: { home?: string; now?: number; root?: string;
  write?: (text: string) => void } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    instance: { type: 'string' }, component: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' },
    method: { type: 'string' }, 'command-id': { type: 'string' }, code: { type: 'string' }, limit: { type: 'string' },
    actor: { type: 'string' }, target: { type: 'string' }, out: { type: 'string' }, yes: { type: 'boolean' },
    tool: { type: 'string' }, role: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [, command, argument] = positionals;
  const write = options.write ?? (text => { process.stdout.write(text); });
  if (values.help) {
    write(`rawdesk diagnostics <${diagnosticsCommands.join('|')}> --instance <id>\n` +
      'rawdesk diagnostics logs --instance <id> [--role <岗位编号>] [--method <操作名>] [--since 24h]\n' +
      'rawdesk diagnostics slow --instance <id> [--role <岗位编号>] [--tool <工具名>] [--since 24h] [--limit 10]\n' +
      'rawdesk diagnostics trace <命令号> --instance <id> [--role <岗位编号>] [--tool <工具名>] [--since 24h]\n');
    return 0;
  }
  const slowOrTrace = command === 'slow' || command === 'trace';
  if (values.tool !== undefined && (!values.tool || !slowOrTrace)) throw localFailure('INVALID_ARGUMENT');
  if (values.role !== undefined && (!values.role || (command !== 'logs' && !slowOrTrace))) throw localFailure('INVALID_ARGUMENT');
  const instanceId = values.instance;
  if (!instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH');
  if (!diagnosticsCommands.includes(command as typeof diagnosticsCommands[number])) throw localFailure('INVALID_ARGUMENT');
  const root = options.root ?? process.env.RAWDESK_INSTANCE_ROOT ?? localInstanceRoot(options.home ?? homedir(), instanceId);
  const now = options.now ?? Date.now();
  const emit = (value: unknown) => write(JSON.stringify(value) + '\n');
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw localFailure('INVALID_ARGUMENT');
  const defaultSince = command === 'export' ? '7d' : command === 'metrics' ? '6h' : '24h';
  const since = parseSince(values.since ?? defaultSince, now);
  const until = parseSince(values.until, now);
  const traceFilter = { ...(since !== undefined && { since }), ...(until !== undefined && { until }),
    ...(values.tool && { toolName: values.tool }), ...(values.role && { roleId: values.role }) };
  const filter = {
    ...traceFilter,
    ...(values.component && { components: values.component.split(',') }),
    ...(values.method && { method: values.method }), ...(values['command-id'] && { commandId: values['command-id'] }),
    ...(values.code && { code: values.code }), ...(limit !== undefined && { limit }),
  };
  switch (command) {
    case 'logs':
      for (const line of await logs(root, filter)) emit(present(line));
      return 0;
    case 'slow':
      for (const line of await slowest(root, filter)) emit(present(line));
      return 0;
    case 'lost':
      for (const span of await lost(root, { ...filter, now })) emit(span);
      return 0;
    case 'trace': {
      const commandId = argument ?? values['command-id'];
      if (!commandId) throw localFailure('INVALID_ARGUMENT');
      const trace = await traceOf(root, commandId, traceFilter);
      emit({ commandId, segments: trace.segments, marks: trace.marks, open: trace.open, lines: trace.lines.map(present) });
      return 0;
    }
    case 'metrics': {
      const view = await metrics(root, filter);
      emit({ current: view.current.map(sample => ({ ...present(sample), readings: sample.readings })),
        trend: view.trend.map(summary => ({ hour: summary.hour, component: summary.component, readings: summary.readings })),
        methods: view.methods.slice(0, limit ?? 50) });
      return 0;
    }
    case 'audit':
      for (const entry of await readAudit(root, { ...filter, ...(values.actor && { actor: values.actor }), ...(values.target && { target: values.target }) })) emit(entry);
      return 0;
    case 'crashes':
      for (const crash of readCrashes(root, since).slice(0, limit ?? 50)) emit(crash);
      return 0;
    case 'export': {
      const range = { since: since ?? now - 7 * 8.64e7, until: until ?? now };
      const preview = await previewBundle(root, range);
      emit({ preview });
      // The file is written only after the owner has seen the preview and confirms.
      if (!values.yes) return 0;
      const file = resolve(values.out ?? 'rawdesk-diagnostics-' + new Date(now).toISOString().replace(/[:.]/g, '-') + '.jsonl.gz');
      emit({ exported: await exportBundle(root, file, range) });
      return 0;
    }
  }
  return 1;
}
