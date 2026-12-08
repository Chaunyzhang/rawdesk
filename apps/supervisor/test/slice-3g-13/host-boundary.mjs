import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual as equal } from 'node:util';

const source = name => pathToFileURL(join(process.env.RAWDESK_G13_REPO, 'apps/driver-host/target/src', name)).href;
const { EngineLink } = await import(source('engine-link.js'));
const { HostedSessions } = await import(source('sessions.js'));
const { CheckpointFile } = await import(source('checkpoint.js'));
const repo = process.env.RAWDESK_G13_REPO;
const { AgyConnection } = await import(pathToFileURL(join(repo, 'packages/driver-agy/target/src/acp.js')));
const { executionDigest } = await import(pathToFileURL(join(repo, 'packages/contracts/target/src/harness.js')));
const sample = JSON.parse(await readFile(join(repo, 'fixtures/provider-streams/agy/session.json'), 'utf8'));
mock.module(source('vendor-session.js'), { namedExports: {
  vendorSession: async boot => {
    const store = await CheckpointFile.load(boot.checkpoint, boot.open.tree, 1, 'fixture-vendor');
    let permitUses = 0;
    const packets = [];
    const { header, tree, permit, inputs } = boot.open;
    const session = { tree, driverLaunchId: 'g13-test-shared', vendorInstanceId: 'agy' };
    const target = { round: permit.binding.round, vendorSessionId: 'fixture-vendor', vendorConnectionGeneration: 1 };
    const payload = { session, target, permit, originalRequestId: header.requestId, intent: { kind: 'submit', inputs } };
    const submit = { kind: 'harness.execute', header, ...payload, parameterDigest: executionDigest(payload) };
    const link = { local: header.receiver, peer: header.sender, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
    const acp = new AgyConnection({ session, vendorConnectionGeneration: 1, authorize: () => ({ link, live: submit }),
      write: packet => packets.push(packet), disconnect(reason) { throw Error(reason); } });
    const init = acp.initialize();
    acp.observe({ kind: 'tree.output', tree, header, sequence: 1, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify({ ...sample.initialize, id: init }) + '\n').toString('base64') });
    acp.open({ cwd: process.env.TMPDIR, rolePrompt: 'G13', skillPaths: [], mcpServers: [] },
      { sessionId: target.vendorSessionId, confirmedIdle: true, withdrawOldPrompt: false });
    // A submitted resume is awaiting its answer. The real ACP driver decides whether to write the new prompt.
    const hosts = new HostedSessions('agy', permit.binding.driverVersion, session.driverLaunchId);
    const seat = { ...permit.binding.round, execution: header.receiver, vendorInstanceId: session.vendorInstanceId,
      driverId: 'agy', driverVersion: permit.binding.driverVersion };
    const engine = new EngineLink(store, hosts.driverLaunchId, async () => ({ ...header.sender, engineLaunchId: header.engineLaunchId }), () => false);
    const issued = { ...boot.open, originalRequestId: header.requestId };
    const reports = [];
    const endpoint = await hosts.bind(store, seat, 1, { engine, encoders: {}, io: run => run(),
      prepareOpen: async () => ({ send: () => acp.execute(submit) }) }, {
      issuedOpen: async id => id === header.requestId ? issued : undefined,
      consumePermit: async p => {
        if (!equal(p, permit) || permitUses) throw Error('Unexpected permit consumption');
        permitUses++;
        return 'consumed';
      },
    });
    const connect = async generation => {
      const connection = { local: header.receiver, peer: header.sender, engineLaunchId: header.engineLaunchId, generation,
        async deliver(frame) {
          if (!equal(frame.header, { ...header, sender: header.receiver, receiver: header.sender, connectionGeneration: generation }))
            throw Error('Report outside the original authenticated connection');
          if (frame.kind === 'driver.checkpoint') {
            if (!equal(frame.tree, tree) || frame.challenge !== 'fixture-' + generation || frame.driverLaunchId !== session.driverLaunchId)
              throw Error('Wrong original checkpoint');
            return generation === 1 ? { issued } : {};
          }
          if (frame.kind !== 'driver.openRejected' || frame.dispatch !== 'notSent' || frame.permitId !== permit.permitId ||
              frame.attemptId !== permit.binding.round.attemptId) throw Error('Wrong original refusal');
          reports.push(frame);
          return { kind: 'driver.reportAck', header: { ...frame.header, sender: header.sender, receiver: header.receiver }, commitSequence: 1 };
        } };
      await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: { ...header, connectionGeneration: generation },
        challenge: 'fixture-' + generation });
      return connection;
    };
    return {
      async open({ open }) {
        const first = await connect(1);
        const result = await endpoint.open(first, open);
        endpoint.disconnect(first);
        await connect(2);
        process.send({ observed: { permitUses, externalPromptWrites: packets.filter(packet => packet.method === 'session/prompt').length,
          result, reports } });
        return result;
      },
      close: () => store.release(),
      disconnect() {},
    };
  },
} });
const { serveSharedHost } = await import(source('shared-host.js'));
serveSharedHost('g13-test-shared');
