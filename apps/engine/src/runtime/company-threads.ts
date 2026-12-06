import { once } from 'node:events';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type { CompanyDatabase } from '@rawdesk/sqlite-store/company-db';

// On an empty instance, load the first writer and reader while the owner selects a
// directory. No company, SQLite handle or writer authority exists until a normal open.
export function firstCompanyThreads(entry: URL) {
  const waiting = new Map<Worker, MessagePort>();
  function prewarm() {
    for (let i = 0; i < 2; i++) {
      const { port1, port2 } = new MessageChannel();
      let worker: Worker;
      try { worker = new Worker(entry, { workerData: { companyBinding: port2 }, transferList: [port2] }); }
      catch { port1.close(); port2.close(); return; }
      waiting.set(worker, port1);
      const discard = () => { if (waiting.delete(worker)) port1.close(); };
      worker.once('error', discard);
      worker.once('exit', discard);
    }
  }
  function take(options: CompanyDatabase) {
    const first = waiting.entries().next().value;
    if (!first) return;
    const [worker, port] = first;
    waiting.delete(worker);
    port.postMessage(options, options.readerPort ? [options.readerPort] : []);
    port.close();
    return worker;
  }
  async function close() {
    await Promise.all([...waiting].map(([worker, port]) => { port.close(); return worker.terminate(); }));
    waiting.clear();
  }
  return { prewarm, take, close };
}

// The bootstrap port carries only the binding. Requests on parentPort stay queued until
// the worker has opened and verified this company's database and installed its handlers.
export async function companyBinding(port: MessagePort) {
  try { return (await once(port, 'message'))[0]; }
  finally { port.close(); }
}
