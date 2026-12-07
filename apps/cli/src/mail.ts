import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { operations } from '@rawdesk/contracts/base';
import { localInstanceRoot, connectLocal, localFailure } from '@rawdesk/device-transport/local';

export async function runMailCli(argv = process.argv.slice(2), home = homedir()) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    instance: { type: 'string' }, world: { type: 'string' }, role: { type: 'string' }, conversation: { type: 'string' },
  } });
  if (!values.instance || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(values.instance)) throw localFailure('INSTANCE_MISMATCH');
  process.stderr.write(`RawDesk · ${values.instance}\n`);
  const method = (['runtime.status', 'organization.read', 'conversation.read'] as const)
    .find(key => operations[key].cli.join(' ') === positionals.join(' '));
  if (!method || (method === 'conversation.read' && !values.role)) throw localFailure('INVALID_ARGUMENT');
  const client = await connectLocal({ instanceId: values.instance, instanceRoot: localInstanceRoot(home, values.instance) });
  const header = () => ({ protocolMajor: 1, commandId: randomUUID() });
  let result;
  if (method === 'conversation.read') {
    let worldId = values.world;
    if (!worldId) {
      const { worlds } = await client.query({ ...header(), target: client.instance, method: 'organization.read', params: {} });
      if (worlds.length !== 1) throw localFailure('INVALID_ARGUMENT');
      worldId = worlds[0]!.world.worldId;
    }
    result = await client.query({ ...header(), method, target: { ...client.instance, worldId, roleId: values.role! },
      params: values.conversation ? { conversationId: values.conversation } : {} });
  } else {
    result = await client.query({ ...header(), method, target: client.instance, params: {} });
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
