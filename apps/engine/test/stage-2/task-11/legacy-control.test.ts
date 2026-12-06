import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { dispatchIntervention, mailNotSent, mailUnconfirmed, takeInterventionMail } from '../../../src/execution/intervene.js';
import { editor, host, repo } from '../task-4/fixture.js';
import { header, running, scope } from './fixture.js';

it('accepts the legacy host’s notSent response before SDK entry and returns that exact mail to the next round', async () => {
  const f = running();
  f.post(scope, 'unwritten', repo, editor);
  const dir = await mkdtemp(join(tmpdir(), 'rd-11h-'));
  const ipc = socketDirectory({ instanceId: basename(dir), instanceRoot: dir });
  try {
    const sockets = join(ipc, 'host');
    await mkdir(sockets);
    const child = fork(new URL('../../../../driver-host/target/src/main.js', import.meta.url), [], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
      env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir, USERPROFILE: dir,
        HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, PATH: dirname(process.execPath) },
    });
    const ended = once(child, 'exit');
    const next = () => Promise.race([once(child, 'message').then(([message]) => message),
      ended.then(([code]) => { throw Error('Host exited before sending its receipt: ' + code); })]);
    try {
      const connected = next();
      child.send({ method: 'open', open: f.frame, registration: { ...host, engineLaunchId: 'engine' },
        challenge: { header: header('hello'), challenge: 'hello', tree: f.frame.tree, kind: 'tree.challenge' },
        sockets, checkpoint: join(dir, 'checkpoint'), cwd: dir, wrapperPath: dir });
      expect(await connected).toMatchObject({ method: 'report', params: { kind: 'driver.checkpoint' } });
      // A replacement host has not finished its handshake. Its real control handler decides
      // whether it entered the SDK. The engine keeps the batch bound until that reply arrives.
      await dispatchIntervention(async () => f.write(tx => takeInterventionMail(f.db, tx, f.round, 'inRound')), async batch => {
        expect(f.row('execution.mailInput', JSON.stringify(['unwritten', editor.roleId]))).toMatchObject({ attemptId: f.round.attemptId });
        const receipt = next();
        child.send({ method: 'mail', id: 'probe', header: header(batch.promptId), batch });
        const reply = await receipt;
        expect(reply).toEqual({ method: 'controlled', id: 'probe', result: { notSent: true } });
        if (reply.result?.notSent === true) f.write(tx => mailNotSent(tx, batch.promptId));
      }, async batch => f.write(tx => mailUnconfirmed(tx, batch.promptId)));
      expect(f.row('execution.mailInput', JSON.stringify(['unwritten', editor.roleId]))?.attemptId).toBeNull();
      f.report({ kind: 'driver.terminal', target: f.target, header: header('end'), sourceRef: 'end', state: 'completed' });
      expect(f.open(editor, scope, repo).intent.messageIds).toEqual(['unwritten']);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await ended;
    }
  } finally {
    await rm(ipc, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
