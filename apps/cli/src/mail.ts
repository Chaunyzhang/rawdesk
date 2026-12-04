import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { macOSLayout, operations } from '@rawdesk/contracts/base';
import { connectLocal, localFailure } from '@rawdesk/device-transport/local';

export async function runMailCli(argv = process.argv.slice(2), home = homedir()) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    instance: { type: 'string' }, company: { type: 'string' }, role: { type: 'string' }, conversation: { type: 'string' },
  } });
  if (!values.instance || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(values.instance)) throw localFailure('INSTANCE_MISMATCH');
  process.stderr.write(`RawDesk · ${values.instance}\n`);
  const method = (['runtime.status', 'organization.read', 'conversation.read'] as const)
    .find(key => operations[key].cli.join(' ') === positionals.join(' '));
  if (!method || (method === 'conversation.read' && !values.role)) throw localFailure('INVALID_ARGUMENT');
  const client = await connectLocal({ instanceId: values.instance, instanceRoot: macOSLayout.instanceRoot(home, values.instance) });
  const header = () => ({ protocolMajor: 1, commandId: randomUUID() });
  let result;
  if (method === 'conversation.read') {
    let companyId = values.company;
    if (!companyId) {
      const { companies } = await client.query({ ...header(), target: client.instance, method: 'organization.read', params: {} });
      if (companies.length !== 1) throw localFailure('INVALID_ARGUMENT');
      companyId = companies[0]!.company.companyId;
    }
    result = await client.query({ ...header(), method, target: { ...client.instance, companyId, roleId: values.role! },
      params: values.conversation ? { conversationId: values.conversation } : {} });
  } else {
    result = await client.query({ ...header(), method, target: client.instance, params: {} });
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
