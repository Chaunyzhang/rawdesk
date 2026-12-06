import { BroadcastChannel, parentPort, workerData } from 'node:worker_threads';
import { readLegacyExecutionConfig, watchExecutionConfig } from '../../target/src/execution/account-config.js';

const channel = new BroadcastChannel(workerData);
const profiles = watchExecutionConfig(workerData, channel);
const report = () => parentPort.postMessage(readLegacyExecutionConfig(workerData)?.model);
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
