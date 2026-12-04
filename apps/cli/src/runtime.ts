import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import { operations } from '@rawdesk/contracts/update/operations';
import { localFailure, type LocalEndpoint, type SupervisorClient } from '@rawdesk/device-transport/local';

export type ConnectSupervisor = (endpoint: LocalEndpoint) => Promise<SupervisorClient>;

export async function runRuntimeCli(connect: ConnectSupervisor, argv = process.argv.slice(2), home = homedir()) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    instance: { type: 'string' }, 'update-id': { type: 'string' }, 'command-id': { type: 'string' },
  } });
  const instanceId = values.instance;
  const commandId = values['command-id'] ?? randomUUID();
  if (!instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH', commandId);
  const method = (Object.keys(operations) as (keyof typeof operations)[]).find(name =>
    operations[name].cli.join(' ') === positionals.join(' '));
  if (!method) throw localFailure('INVALID_ARGUMENT', commandId);
  const client = await connect({ instanceId, instanceRoot: macOSLayout.instanceRoot(home, instanceId) });
  if (client.instance.instanceId !== instanceId) throw localFailure('INSTANCE_MISMATCH', commandId);
  const updateId = values['update-id'];
  const header = { protocolMajor: 1, commandId, target: client.instance, params: updateId === undefined ? {} : { updateId } };
  process.stderr.write('RawDesk · ' + instanceId + '\n');
  switch (method) {
    case 'runtime.watchStatus':
      for await (const status of client.subscribe({ ...header, method })) process.stdout.write(JSON.stringify(status) + '\n');
      return;
    case 'runtime.updateStatus': {
      const status = await client.query({ ...header, method });
      process.stdout.write(JSON.stringify(status) + '\n');
      return status;
    }
    case 'runtime.rollback': {
      const receipt = await client.command({ ...header, method });
      process.stdout.write(JSON.stringify(receipt) + '\n');
      return receipt;
    }
  }
}
