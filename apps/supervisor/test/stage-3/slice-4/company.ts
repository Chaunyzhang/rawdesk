import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { rpc } from './ipc.js';

const fixture = await import(pathToFileURL(join(process.argv[2]!, 'apps/engine/target/test/stage-3/task-11/office.js')).href);
let site: ReturnType<typeof fixture.office>, other: PeerIdentity, company: CompanyAddress;
const host = rpc(packet => process.send!(packet), async (method, p) => {
  switch (method) {
    case 'init':
      company = p.company; other = p.other;
      site = fixture.office(p.root, company, other, {
        control: (target: unknown) => host.request('control', { target }),
        send: (target: unknown, gen: number, wire: unknown) => host.request('send', { target, gen, wire }),
        chunk: (target: unknown, gen: number, wire: unknown, bytes?: Uint8Array) => host.request('chunk', { target, gen, wire, bytes }),
      });
      return;
    case 'source': return site.source(p);
    case 'call': return site.call(p);
    case 'peerMail': return site.mail.incoming(p);
    case 'peerArtifact': return site.artifacts.incoming(p);
    case 'reconnect': return site.reconnect(p);
    case 'changed': return site.mail.trust(async () => {})({ action: 'changed',
      observation: { state: p.state, connectionGeneration: p.gen, trustVersion: 1, peer: other } });
    case 'unpair': return site.trust(false, p);
    case 'close': await site?.close(); return;
    default: throw Error('Unknown test action ' + method);
  }
});
process.on('message', packet => void host.receive(packet as Parameters<typeof host.receive>[0]));
process.once('disconnect', () => { host.close(); });
