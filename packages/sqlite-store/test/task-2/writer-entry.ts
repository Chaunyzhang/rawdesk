import { serveCompanyWriter } from '@rawdesk/sqlite-store/writer';
import { letterHandler } from './letter.js';

serveCompanyWriter(() => letterHandler, (tx, command) => {
  if (command.params.requiredWakeVersion !== undefined &&
      tx.readRow({ domain: 'wakeups', id: 'ceo' })?.version !== command.params.requiredWakeVersion) {
    throw new Error('write authority denied');
  }
});
