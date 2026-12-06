import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const [address, port, marker] = process.argv.slice(2);
let requests = 0;
const server = createServer((_request, response) => response.end(marker + ' ' + ++requests));
process.once('disconnect', () => { server.close(); server.closeAllConnections(); });
server.once('error', (error: NodeJS.ErrnoException) => {
  process.send!({ error: error.code ?? error.message });
});
server.listen({ host: address, port: Number(port), ipv6Only: address === '::1' }, () => {
  const bound = server.address() as AddressInfo;
  process.send!({ listener: { address: bound.address, port: bound.port } });
});
