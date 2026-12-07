import { BroadcastChannel, parentPort, workerData } from 'node:worker_threads';
import { explicitProfile, watchExecutionConfig } from '../../target/src/execution/account-config.js';

const { root, account } = workerData;
const channel = new BroadcastChannel(root);
const profiles = watchExecutionConfig(root, channel);
const report = () => parentPort.postMessage(explicitProfile(root, account, { accountRef: account.accountRef })?.model);
channel.addEventListener('message', report);
parentPort.on('message', action => {
  if (action === 'publish') {
    profiles.publish();
    report();
  } else if (action === 'close') {
    profiles.close();
    parentPort.close();
  }
});
report();
