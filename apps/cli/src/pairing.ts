import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { connectSupervisor, localInstanceRoot, localFailure } from '@rawdesk/device-transport/local';

const commands = ['info', 'discover', 'candidate', 'offer', 'exchange', 'connect', 'probe', 'watch-status'];
export function pairingCommand(group: string | undefined, command: string | undefined) {
  return group === 'devices' && command !== undefined && commands.includes(command);
}

// Pair/exchange stages only observe a TLS peer. The existing owner commands sign each trust change.
export async function runPairingCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, options: {
      instance: { type: 'string' }, params: { type: 'string' },
    }
  });
  const id = values.instance, command = positionals[1];
  if (!id || positionals.length !== 2 || !pairingCommand(positionals[0], command)) throw localFailure('INVALID_ARGUMENT');
  const client = await connectSupervisor({ instanceId: id, instanceRoot: process.env.RAWDESK_INSTANCE_ROOT ?? localInstanceRoot(homedir(), id) });
  const wire = {
    protocolMajor: 1, commandId: randomUUID(), target: client.instance, params: JSON.parse(values.params ?? '{}'),
    method: 'pairing.' + (command === 'watch-status' ? 'watchStatus' : command)
  };
  if (command === 'watch-status') {
    const subscribe = client.subscribe as (request: WireCommandEnvelope) => AsyncIterable<unknown>;
    for await (const page of subscribe(wire)) console.log(JSON.stringify(page));
  } else {
    const query = client.query as (request: WireCommandEnvelope) => Promise<unknown>;
    console.log(JSON.stringify(await query(wire)));
  }
}
