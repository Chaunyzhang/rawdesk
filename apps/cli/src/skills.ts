import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { localFailure } from '@rawdesk/device-transport/local';
import { BUILT_IN_SKILLS, resolveBuiltInSkill } from '@rawdesk/process-platform/managed-cli';
import { catalog } from './tool.js';

// Generate the session-callable CLI inventory straight from the device operation contracts.
export function renderRoleCliCatalog(): string {
  const rows = Object.entries(catalog)
    .flatMap(([method, op]) => {
      if (!(op.callers as readonly string[]).includes('role') || !op.cli) return [];
      return [{
        command: `rawdesk ${op.cli.join(' ')}`,
        mcp: 'mcp' in op && typeof op.mcp === 'string' ? op.mcp : method,
        kind: op.kind,
        description: op.description,
      }];
    })
    .sort((a, b) => a.command.localeCompare(b.command));

  return [
    '## 当前版本可用命令（从契约生成）',
    '',
    ...rows.map(row => `- \`${row.command}\`（对应 MCP \`${row.mcp}\`，${row.kind}）：${row.description}`),
  ].join('\n');
}

export function renderBuiltInSkill(nameOrAlias: string, commandId: string = randomUUID(),
  fromUrl = import.meta.url, versionRoot = process.env.RAWDESK_VERSION_ROOT): string {
  const resolved = resolveBuiltInSkill(nameOrAlias, fromUrl, versionRoot);
  if (!resolved) throw localFailure('NOT_FOUND', commandId, 'skills.' + nameOrAlias);
  const body = readFileSync(resolved.filePath, 'utf8').trimEnd();
  if (resolved.entry.id === 'rawdesk-batch') return body + '\n\n' + renderRoleCliCatalog() + '\n';
  return body + '\n';
}

export function runSkillsCli(argv = process.argv.slice(2),
  writeStdout: (text: string) => void = text => process.stdout.write(text)): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'command-id': { type: 'string' }, instance: { type: 'string' } },
  });
  const commandId = values['command-id'] ?? randomUUID();
  const [group, action, ...rest] = positionals;
  if (group !== 'skills') throw localFailure('INVALID_ARGUMENT', commandId);
  if (action === 'list' && rest.length === 0) {
    writeStdout(JSON.stringify(BUILT_IN_SKILLS.map(item => ({ id: item.id, aliases: item.aliases }))) + '\n');
    return;
  }
  if (action === 'get' && rest.length === 1 && rest[0]!.length > 0) {
    writeStdout(renderBuiltInSkill(rest[0]!, commandId));
    return;
  }
  throw localFailure('INVALID_ARGUMENT', commandId);
}
