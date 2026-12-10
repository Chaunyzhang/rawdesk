// The parent kills this process at one of two IPC barriers. The vendor reads
// business input on its own IPC endpoint and withholds its acknowledgement.
import { once } from 'node:events';
import { join } from 'node:path';
const root = new URL('../../../../', import.meta.url);
const { openOnce } = await import(new URL('apps/driver-host/target/src/session.js', root));
const { CheckpointFile } = await import(new URL('apps/driver-host/target/src/checkpoint.js', root));
const [{ frame, afterSend, dir }] = await once(process, 'message');
const store = await CheckpointFile.load(join(dir, 'driver.json'), frame.tree, 1, 'fixture-vendor');
process.send({ kind: 'ready' });
if (afterSend) {
  await once(process, 'message');
  await openOnce(store, frame, () => {}, async permit => {
    const reply = once(process, 'message');
    process.send({ kind: 'consume', permit });
    const [answer] = await reply;
    if (answer !== 'consumed') throw Error('Permit refused');
    return answer;
  }, async () => ({ send: async () => {
    const receipt = once(process, 'message');
    process.send({ kind: 'provider-input', id: frame.header.requestId, inputs: frame.inputs });
    return (await receipt)[0];
  } }));
}
process.on('message', () => {});
