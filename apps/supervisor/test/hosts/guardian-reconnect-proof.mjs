import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { socketDirectory } from '@rawdesk/device-transport/local';

const childProcess = createRequire(import.meta.url)('node:child_process');
const fork = childProcess.fork;
let carrier;
childProcess.fork = (program, args, options) => {
  const child = fork(program, args, options);
  if (args.includes('--shared-host')) carrier = child;
  return child;
};
syncBuiltinESMExports();
const { openPressureGroup } = await import('./pressure-assembly.mjs');
const group = await openPressureGroup({ trees: 2, hotPercent: 50 });
try {
  assert.ok(carrier.connected);
  const exited = once(carrier, 'exit');
  carrier.disconnect();
  for (const { identity } of group.trees) {
    const peer = createConnection(join(socketDirectory(group.endpoint), identity.tree.launchId, 'sdk.sock'));
    const [line] = await Promise.race([once(createInterface({ input: peer }), 'line'),
      once(peer, 'close').then(() => { throw Error('Guardian closed before sending retained'); })]);
    const { method, params } = JSON.parse(line);
    assert.equal(method, 'retained');
    assert.equal(params.sharedHost, true);
    assert.deepEqual(params.tree, identity.tree);
    assert.deepEqual(params.round, identity.activeRound);
    const closed = once(peer, 'close');
    peer.write(JSON.stringify({ method: 'releaseSession' }) + '\n');
    await closed;
  }
  await exited;
  if (process.argv.includes('--exit-with-retained-trees')) process.exit(17);
} finally { await group.close(); }
for (const tree of group.trees) {
  for (const { pid } of [tree.identity.proxy, tree.identity.agent]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}
