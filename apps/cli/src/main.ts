import { runRuntimeCli } from './runtime.js';
import { operations as updateOps } from '@rawdesk/contracts/update/operations';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { constants, homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { RequestEnvelope, TargetAddress } from '@rawdesk/contracts/base';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { operations as ownerOps } from '@rawdesk/contracts/owner/operations';
import { connectExecutorSession, connectLocal, connectSupervisor, localInstanceRoot, localFailure, localSocket, managedIoEndpoint } from '@rawdesk/device-transport/local';
import { pairingCommand, runPairingCli } from './pairing.js';
import { catalog, cliInstanceAddress, commandIdArg, managedToolEnvironment, presentToolError, runToolCli,
  sessionExecutionMode, sessionTarget, toolExitCode } from './tool.js';
import { presentOwner } from './owner-output.js';
import { runMailCli } from './mail.js';

type Wire = RequestEnvelope<string, TargetAddress, Record<string, unknown>>;
// The holder selects the pinned executable. Only approved local execution needs
// the three streams bridged back from the holder.
async function managedTool(path: string, tool: string, args: string[]) {
  const streams: Socket[] = [];
  const output: Promise<void>[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  const socket = createConnection(localSocket(path));
  try {
    await once(socket, 'connect');
    const lines = createInterface({ input: socket });
    socket.write(JSON.stringify({ token: process.env.RAWDESK_SESSION_TOKEN, tool, args, cwd: process.cwd(), environment: process.env,
      bindingToken: process.env.RAWDESK_TOOL_CALL }) + '\n');
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.kind === 'unlisted') {
        const env = managedToolEnvironment(process.env, reply.path);
        socket.destroy();
        const child = spawn(reply.executable, args, { stdio: 'inherit', env });
        // The cleanup below touches stdin, which the child is still using.
        await once(child, 'exit');
        return child.exitCode ?? (child.signalCode ? 128 + constants.signals[child.signalCode] : 1);
      }
      if (reply.stdio) {
        const io = randomUUID();
        server = createServer(peer => {
          const index = streams.push(peer) - 1;
          peer.on('error', () => peer.destroy());
          if (index === 0) process.stdin.pipe(peer);
          else {
            output.push(new Promise(done => peer.once('end', done).once('close', done)));
            peer.pipe(index === 1 ? process.stdout : process.stderr, { end: false });
          }
        });
        server.listen(managedIoEndpoint(path, io));
        await once(server, 'listening');
        socket.write(JSON.stringify({ io }) + '\n');
        continue;
      }
      await Promise.all(output);
      if (reply.ghOutput?.stdout) process.stdout.write(reply.ghOutput.stdout);
      if (reply.ghOutput?.stderr) {
        process.stderr.write(reply.ghOutput.stderr);
        if (!reply.ghOutput.stderr.endsWith('\n')) process.stderr.write('\n');
      }
      if (reply.reason) process.stderr.write(reply.reason + '\n');
      if (reply.mergeSummary) process.stderr.write(reply.mergeSummary + '\n');
      if (reply.receiptId) process.stderr.write('RawDesk 回执 ' + reply.receiptId + '\n');
      return reply.exitCode as number;
    }
    throw localFailure('EFFECT_UNKNOWN');
  } finally {
    process.stdin.unpipe();
    process.stdin.pause();
    for (const stream of streams) stream.destroy();
    server?.close();
    socket.destroy();
  }
}
function openInstance(instanceId: string, instanceRoot = localInstanceRoot(homedir(), instanceId), commandId?: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH', commandId);
  return connectLocal({ instanceId, instanceRoot }, commandId);
}
function scopedEndpoint(instanceId: string) {
  return { instanceId, instanceRoot: process.env.RAWDESK_INSTANCE_ROOT ?? localInstanceRoot(homedir(), instanceId) };
}
const scoped = process.env.RAWDESK_SESSION_TOKEN !== undefined;
const wrapper = process.argv[2] === '--managed-tool';
function parseRuntimeArgs() {
  return parseArgs({ allowPositionals: true, strict: false, options: {
    instance: { type: 'string' }, 'update-id': { type: 'string' }, 'command-id': { type: 'string' },
  } });
}
function checkInstance(requestedId: string, commandId?: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(requestedId) ||
      [process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== requestedId)) {
    throw localFailure('INSTANCE_MISMATCH', commandId);
  }
  const root = process.env.RAWDESK_INSTANCE_ROOT;
  const registered = localInstanceRoot(homedir(), requestedId);
  // Scoped sessions can have a different HOME. Their authenticated root is supplied by the engine.
  if (!scoped && root !== undefined && (!existsSync(root) || !existsSync(registered) ||
      realpathSync.native(root) !== realpathSync.native(registered))) throw localFailure('INSTANCE_MISMATCH', commandId);
}
if (wrapper) {
  process.exitCode = await managedTool(process.argv[3]!, process.argv[4]!, process.argv.slice(5));
} else if (parseRuntimeArgs().positionals[0] === 'skills') {
  try {
    const { runSkillsCli } = await import('./skills.js');
    runSkillsCli(process.argv.slice(2));
  } catch (reason) {
    process.stderr.write(JSON.stringify(presentToolError(reason, commandIdArg(process.argv.slice(2)))) + '\n');
    process.exitCode = 1;
  }
} else if (scoped) {
  try {
    const runtimeArgs = parseRuntimeArgs();
    const requestedId = runtimeArgs.values.instance;
    const runtimeCommandId = typeof runtimeArgs.values['command-id'] === 'string' ? runtimeArgs.values['command-id'] : undefined;
    const ownerCommand = runtimeArgs.positionals[0] === 'owner';
    if (ownerCommand) {
      const ownerInstance = typeof requestedId === 'string' ? requestedId : process.env.RAWDESK_INSTANCE_ID ?? process.env.RAWDESK_INSTANCE;
      if (ownerInstance) {
        checkInstance(ownerInstance, runtimeCommandId);
        if (sessionExecutionMode(scopedEndpoint(ownerInstance)) === 'executor') {
          throw localFailure('ACCESS_DENIED', runtimeCommandId);
        }
      }
      const { runOwnerCli } = await import('./owner.js');
      process.exitCode = await presentOwner(() => runOwnerCli(process.argv.slice(2), checkInstance), process.argv.includes('--json'));
    } else {
      const envId = process.env.RAWDESK_INSTANCE_ID;
      const envInstance = process.env.RAWDESK_INSTANCE;
      if (envId !== undefined && envInstance !== undefined && envId !== envInstance) {
        throw localFailure('INSTANCE_MISMATCH', runtimeCommandId);
      }
      const effectiveInstance = typeof requestedId === 'string' ? requestedId : envId ?? envInstance;
      if (typeof effectiveInstance === 'string') checkInstance(effectiveInstance, runtimeCommandId);
      const executor = typeof effectiveInstance === 'string' && sessionExecutionMode(scopedEndpoint(effectiveInstance)) === 'executor';
      const result = await runToolCli(async (instanceId, secret, commandId) => {
        const endpoint = scopedEndpoint(instanceId);
        if (executor) {
          const client = await connectExecutorSession(endpoint);
          return { instance: client.instance, call: command => client.call(secret, command) };
        }
        const client = await openInstance(instanceId, endpoint.instanceRoot, commandId);
        return { instance: client.instance, async call(command) {
          const kind = catalog[command.method as keyof typeof catalog]?.kind;
          if (kind !== 'command' && kind !== 'query') throw localFailure('ACCESS_DENIED', command.commandId);
          const send = client[kind] as (wire: Wire) => Promise<unknown>;
          return send({ protocolMajor: 1, commandId: command.commandId, target: sessionTarget(command, process.env.RAWDESK_ROLE),
            method: 'session.' + kind, params: { secret, command } });
        } };
      }, process.argv.slice(2), process.env, executor);
      process.exitCode = toolExitCode(result);
    }
  } catch (reason) {
    process.stderr.write(JSON.stringify(presentToolError(reason, commandIdArg(process.argv.slice(2)))) + '\n');
    process.exitCode = 1;
  }
} else {
  const runtimeArgs = parseRuntimeArgs();
  const requestedId = runtimeArgs.values.instance;
  const ownerCommand = runtimeArgs.positionals[0] === 'owner';
  if (!ownerCommand && typeof requestedId === 'string') checkInstance(requestedId);
  const runtimeMethod = Object.entries(updateOps).find(([, op]) => op.cli.join(' ') === runtimeArgs.positionals.join(' '))?.[0];
  if (ownerCommand) {
    const { runOwnerCli } = await import('./owner.js');
    process.exitCode = await presentOwner(() => runOwnerCli(process.argv.slice(2), checkInstance), process.argv.includes('--json'));
  } else if (pairingCommand(runtimeArgs.positionals[0], runtimeArgs.positionals[1])) {
    await runPairingCli(process.argv.slice(2));
  } else if (runtimeMethod) {
    await runRuntimeCli(connectSupervisor);
  } else if (process.argv.slice(2).some(arg => arg === '--target' || arg.startsWith('--target='))) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    instance: { type: 'string' }, target: { type: 'string' }, params: { type: 'string' },
    'command-id': { type: 'string' }, 'expected-version': { type: 'string' },
  } });
  const selected = Object.entries(catalog).find(([, op]) => op.cli?.join(' ') === positionals.join(' '));
  if (!values.instance || !values.target || !selected) throw localFailure('INVALID_ARGUMENT');
  const [method, op] = selected;
  if (op.kind === 'subscription' || !(op.callers as readonly string[]).includes('owner')) throw localFailure('ACCESS_DENIED');
  const commandId = values['command-id'] ?? randomUUID();
  const target = JSON.parse(values.target);
  const instanceRoot = process.env.RAWDESK_INSTANCE_ROOT ?? localInstanceRoot(homedir(), values.instance);
  const deviceRead = ['devices.status', 'devices.capabilities'].includes(method);
  const local = deviceRead && cliInstanceAddress({ instanceId: values.instance, instanceRoot }, commandId);
  const instanceRead = local && (target.worldId === undefined || target.instanceId !== local.instanceId || target.deviceId !== local.deviceId);
  const client = instanceRead ? await connectSupervisor({ instanceId: values.instance, instanceRoot })
    : await openInstance(values.instance, instanceRoot);
  const send = client[op.kind] as (wire: Wire) => Promise<unknown>;
  console.log(JSON.stringify(await send({ protocolMajor: 1, commandId, method,
    target, params: JSON.parse(values.params ?? '{}'),
    ...(values['expected-version'] !== undefined && { expectedVersion: Number(values['expected-version']) }) })));
} else if (runtimeArgs.positionals[0] === 'plugins' || runtimeArgs.positionals[0] === 'tools') {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      instance: { type: 'string' },
      world: { type: 'string' },
      path: { type: 'string' },
      id: { type: 'string' },
      plugin: { type: 'string' },
      name: { type: 'string' },
      input: { type: 'string' },
      params: { type: 'string' },
      'include-uninstalled': { type: 'boolean' },
      'command-id': { type: 'string' },
    },
  });
  const [group, action, arg] = positionals;
  const commandId = values['command-id'] ?? randomUUID();
  const id = values.instance ?? process.env.RAWDESK_INSTANCE_ID ?? process.env.RAWDESK_INSTANCE;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw localFailure('INSTANCE_MISMATCH', commandId);
  checkInstance(id);
  const client = await openInstance(id, scopedEndpoint(id).instanceRoot);
  const query = client.query as (request: Wire) => Promise<unknown>;
  const command = client.command as (request: Wire) => Promise<unknown>;
  if (group === 'plugins' && action === 'list') {
    console.log(JSON.stringify(await query({
      protocolMajor: 1, commandId, method: 'plugins.list', target: client.instance,
      params: { ...(values['include-uninstalled'] && { includeUninstalled: true }) },
    })));
  } else if (group === 'plugins' && action === 'install') {
    const pluginPath = values.path ?? arg;
    if (!pluginPath) throw localFailure('INVALID_ARGUMENT', commandId);
    console.log(JSON.stringify(await command({
      protocolMajor: 1, commandId, method: 'plugins.install', target: client.instance,
      params: { path: resolve(pluginPath) },
    })));
  } else if (group === 'plugins' && (action === 'uninstall' || action === 'restore')) {
    const pluginId = values.id ?? arg;
    if (!pluginId) throw localFailure('INVALID_ARGUMENT', commandId);
    console.log(JSON.stringify(await command({
      protocolMajor: 1, commandId, method: `plugins.${action}`, target: client.instance,
      params: { id: pluginId },
    })));
  } else if (group === 'tools' && action === 'list') {
    console.log(JSON.stringify(await query({
      protocolMajor: 1, commandId, method: 'tools.list', target: client.instance,
      params: { ...(values.plugin && { pluginId: values.plugin }) },
    })));
  } else if (group === 'tools' && action === 'call') {
    const parsedParams = values.params ? JSON.parse(values.params) as Record<string, unknown> : {};
    const toolName = values.name ?? arg ?? (typeof parsedParams.name === 'string' ? parsedParams.name : undefined);
    if (!toolName) throw localFailure('INVALID_ARGUMENT', commandId);
    const parsedInput = values.input !== undefined ? JSON.parse(values.input) : parsedParams.input;
    const params: Record<string, unknown> = {
      ...parsedParams,
      name: toolName,
      ...((values.plugin ?? parsedParams.pluginId) !== undefined && { pluginId: values.plugin ?? parsedParams.pluginId }),
      ...(parsedInput !== undefined && { input: parsedInput }),
    };
    const target = values.world ? { ...client.instance, worldId: values.world } : client.instance;
    console.log(JSON.stringify(await command({
      protocolMajor: 1, commandId, method: 'tools.call', target, params,
    })));
  } else {
    process.stderr.write('【待产品定】用法: rawdesk plugins <list|install|uninstall|restore> | rawdesk tools <list|call>\n');
    throw localFailure('INVALID_ARGUMENT', commandId);
  }
} else {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: {
      instance: { type: 'string' }, world: { type: 'string' }, role: { type: 'string' }, conversation: { type: 'string' },
      node: { type: 'string' }, scope: { type: 'string' }, account: { type: 'string' }, item: { type: 'string' },
      handoff: { type: 'string' },
    }
  });
  const methods = { ...roundOps, 'inbox.read': ownerOps['inbox.read'], 'inbox.list': ownerOps['inbox.list'] };
  const method = Object.entries(methods).find(([, op]) => op.cli.join(' ') === positionals.join(' '))?.[0];
  if (!method) await runMailCli();
  else {
    const id = values.instance;
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw localFailure('INSTANCE_MISMATCH');
    if ((values.node !== undefined && (values.node === '' || (values.scope !== undefined && values.scope !== 'node'))) ||
        (values.scope !== undefined && values.scope !== 'world' && values.scope !== 'node') ||
        (values.scope === 'node' && values.node === undefined)) throw localFailure('INVALID_ARGUMENT');
    const client = await connectLocal({ instanceId: id, instanceRoot: localInstanceRoot(homedir(), id) });
    const base = { protocolMajor: 1, commandId: randomUUID() };
    let worldId = values.world;
    if (!worldId) {
      const { worlds } = await client.query({ ...base, target: client.instance, method: 'organization.read', params: {} });
      if (worlds.length !== 1) throw localFailure('INVALID_ARGUMENT');
      worldId = worlds[0]!.world.worldId;
    }
    const target = { ...client.instance, worldId, ...(method === 'occupancy.status' && { roleId: values.role }) };
    const scopeParams = values.node !== undefined
      ? { scope: 'node', worldId, scopeId: values.node }
      : values.scope !== undefined
        ? { scope: values.scope, worldId }
        : {};
    const params = {
      ...scopeParams, ...(values.account && { accountRef: values.account }),
      ...(values.item && { itemId: values.item }), ...(values.handoff && { handoffId: values.handoff })
    };
    const query = client.query as (request: RequestEnvelope<string, TargetAddress, Record<string, unknown>>) => Promise<unknown>;
    process.stderr.write('RawDesk · ' + id + '\n');
    console.log(JSON.stringify(await query({ ...base, commandId: randomUUID(), method, target, params })));
  }
}
}
