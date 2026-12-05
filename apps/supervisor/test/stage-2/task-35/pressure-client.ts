// Run the real public client outside the simulated supervisor loop. Otherwise
// a fan-out fills the Unix listen backlog before that same loop can accept.
import { parentPort, Worker, workerData } from 'node:worker_threads';
import type { Receipt } from '@rawdesk/contracts/base';
import { connectLocal, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';

type Command = { commandId: string };
export type ClientResponse = { sentMs: number; elapsedMs: number; reply: Receipt | null; error?: unknown };
export type TimedCommand = (request: Command, timeoutMs: number) => Promise<ClientResponse>;

if (workerData?.pressureClient) {
  const port = parentPort!;
  const client = await connectLocal(workerData.pressureClient);
  port.on('message', async ({ request, timeoutMs }: { request: Command; timeoutMs: number }) => {
    const sentMs = controlClockMs();
    let timer: NodeJS.Timeout | undefined;
    let reply: Receipt | null = null, error: unknown;
    try {
      reply = await Promise.race([(client.command as (r: Command) => Promise<Receipt>)(request),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    } catch (reason) { error = reason; }
    finally { clearTimeout(timer); }
    port.postMessage({ id: request.commandId, response: { sentMs, elapsedMs: controlClockMs() - sentMs, reply, error } });
  });
  port.postMessage('ready');
}

export async function externalPressureClient(endpoint: LocalEndpoint) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { pressureClient: endpoint } });
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<ClientResponse>>>();
  const ready = Promise.withResolvers<void>();
  let failure: Error | undefined;
  function fail(error: Error) {
    failure = error; ready.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  worker.on('error', fail);
  worker.once('exit', code => fail(Error('External control client exited ' + code)));
  worker.on('message', message => {
    if (message === 'ready') { ready.resolve(); return; }
    pending.get(message.id)?.resolve(message.response);
    pending.delete(message.id);
  });
  try { await ready.promise; }
  catch (error) { await worker.terminate(); throw error; }
  const send: TimedCommand = (request, timeoutMs) => {
    if (failure) return Promise.reject(failure);
    const result = Promise.withResolvers<ClientResponse>();
    pending.set(request.commandId, result);
    worker.postMessage({ request, timeoutMs });
    return result.promise;
  };
  return { send, close: () => worker.terminate() };
}
