import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  aggregateWriterSamples,
  assertAllowedPath,
  captureLoadSnapshot,
  defaultRepoRoot,
  instrumentQueryStats,
  instrumentWriterDatabase,
  isMainModule,
  loadEngineModules,
  mergeQueryStatsSnapshots,
  parseCliArgs,
  percentiles,
  readDatabaseMetrics,
  round3,
} from './lib.mjs';

function buildRoundOpenedV2Report({ dispatch, intent, startOptions, instance, target, round }) {
  return {
    kind: 'driver.roundOpenedV2',
    header: { ...dispatch.challenge.header, requestId: `opened/${intent.intentId}` },
    session: {
      tree: intent.tree,
      driverLaunchId: startOptions.launch,
      vendorInstanceId: 'bench-vendor',
    },
    target,
    openRequestId: dispatch.frame.header.requestId,
    workspaceIdentity: { workspace: intent.workspace, volumeId: 'vol', fileId: 'fid' },
    runtime: {
      execution: instance,
      driverId: 'claude',
      platform: process.platform,
      authMode: 'subscription',
      accountRef: dispatch.frame.permit.binding.accountRef,
      accountConfigVersion: dispatch.frame.permit.binding.accountConfigVersion,
      configurationDigest: 'bench-cfg',
      actualDriverVersion: dispatch.frame.permit.binding.driverVersion,
    },
    sourceRef: `open/${round.attemptId}`,
    actualModel: dispatch.frame.permit.binding.model,
  };
}

export async function runBenchWorker(options) {
  const {
    repoRoot = defaultRepoRoot(),
    artifactRoot = repoRoot,
    dbDir,
    workDir: requestedWorkDir,
    tier,
    op,
    cold = false,
    iters: requestedIters = 20,
    warmup: requestedWarmup = 1,
    timeoutMs = 180_000,
    collectStats = true,
  } = options;

  if (!tier || !op || !dbDir) {
    throw new Error('runBenchWorker requires tier, op, and dbDir');
  }
  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(dbDir, 'dbDir');
  if (requestedWorkDir) assertAllowedPath(requestedWorkDir, 'workDir');

  const iters = cold ? 1 : Number(requestedIters);
  const warmup = cold ? 0 : Number(requestedWarmup);

  const tierDir = join(dbDir, tier);
  const meta = JSON.parse(readFileSync(join(tierDir, 'meta.json'), 'utf8'));
  const { world, instance, office, finalWatermark } = meta;
  const ownerCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const roleAddr = rid => ({ ...world, roleId: rid });
  function resolveOrgIds(db) {
    const bizRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.node' ORDER BY id LIMIT 1").get();
    if (!bizRow) throw new Error('Missing organization.node row');
    const scopeId = String(bizRow.id);
    const orgRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.org' ORDER BY id LIMIT 1").get();
    const roles = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='organization.role'").all();
    const roleAliases = {
      raw: ['raw'],
      leader: ['lead', '组织统筹', 'leader'],
      pm: ['coordinator', '事项协调', 'pm'],
    };
    const roleByKey = key => {
      const aliases = roleAliases[key] ?? [key];
      for (const r of roles) {
        const val = JSON.parse(String(r.value_json));
        const displayName = val?.organization?.values?.displayName ?? val?.displayName;
        if (aliases.includes(String(r.id)) || aliases.includes(String(val?.key)) || aliases.includes(String(displayName).toLowerCase()) || aliases.includes(String(displayName))) {
          return String(r.id);
        }
        if (orgRow && typeof mods.orgMod?.stableOrgObjectId === 'function') {
          for (const alias of aliases) {
            if (r.id === mods.orgMod.stableOrgObjectId(world.worldId, String(orgRow.id), 'role', alias)) return String(r.id);
          }
        }
      }
      throw new Error(`Missing role for key ${key}`);
    };
    return {
      scopeId,
      bizScope: { scope: 'node', worldId: world.worldId, scopeId },
      rawId: roleByKey('raw'),
      leaderId: roleByKey('leader'),
      pmId: roleByKey('pm'),
    };
  }

  const mods = await loadEngineModules(artifactRoot);

  let peakHeapUsed = process.memoryUsage().heapUsed;
  let peakRssBytes = process.memoryUsage().rss;
  const sampleMem = () => {
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeapUsed) peakHeapUsed = m.heapUsed;
    if (m.rss > peakRssBytes) peakRssBytes = m.rss;
  };

  function makeReadCtx(db) {
    const byKey = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
    const roundUpdates = new mods.roundUpdatesMod.RoundUpdates(() => {});
    const tx = {
      world,
      readRow(ref) {
        const r = byKey.get(ref.domain, ref.id);
        return r && { version: Number(r.version), value: JSON.parse(String(r.value_json)) };
      },
    };
    const row = (domain, id) => tx.readRow({ domain, id })?.value;
    return { byKey, roundUpdates, tx, row };
  }

  function runPublicView(db, ctx, query) {
    db.exec('BEGIN');
    try {
      return mods.worldViews.readWorldView(db, ctx.tx, query, ctx.roundUpdates);
    } finally {
      db.exec('ROLLBACK');
    }
  }

  function runActivityQuery(db, ctx, query) {
    return mods.worldViews.readWorldActivity(db, world, query, {
      connectionGeneration: () => ctx.row('runtime.writer', 'current')?.writerEpoch ?? 1,
    });
  }

  function createCollectionCommit(db, writerPort) {
    return {
      commit(command, caller, run) {
        return writerPort.commit(command, caller, tx => run({
          ...tx,
          apply(changes) {
            tx.apply(changes);
            if (changes.events?.length) {
              for (const event of changes.events) {
                mods.roundActivity.collectControlEvent(db, tx, event, caller, Date.now());
              }
            }
          },
        }));
      },
    };
  }

  function copyWithFiclone(src, dst) {
    try {
      copyFileSync(src, dst, constants.COPYFILE_FICLONE);
    } catch {
      copyFileSync(src, dst);
    }
  }

  function makeWorkCopy() {
    const baseTmp = requestedWorkDir ?? tmpdir();
    mkdirSync(baseTmp, { recursive: true });
    const workDir = mkdtempSync(join(baseTmp, `rd-worker-${tier}-${op}-`));
    const workRoot = join(workDir, 'root');
    const workDb = join(workDir, 'world.sqlite');
    cpSync(join(tierDir, 'root'), workRoot, { recursive: true });
    copyWithFiclone(join(tierDir, 'world.sqlite'), workDb);
    if (existsSync(join(tierDir, 'world.sqlite-wal'))) {
      copyWithFiclone(join(tierDir, 'world.sqlite-wal'), `${workDb}-wal`);
    }
    if (existsSync(join(tierDir, 'world.sqlite-shm'))) {
      copyWithFiclone(join(tierDir, 'world.sqlite-shm'), `${workDb}-shm`);
    }
    return { workDir, workRoot, workDb };
  }

  // Catches the global activity up from zero to the watermark fixed at the start, one bounded batch at a time.
  // Each batch must continue strictly after the previous one; resuming from a batch's breakpoint replays the same
  // next batch; the last one ends at the fixed watermark. Batches are released once counted.
  function catchUpActivity(db, ctx) {
    const watermark = mods.worldDb.watermark(db);
    const request = (n, after) => ({
      request: { protocolMajor: 1, method: 'activity.subscribe', commandId: `catchup-${n}`, target: world, params: { after } },
      caller: ownerCaller,
      trustedOwner: true,
    });
    const position = event => [event.commitSequence, event.ordinal];
    const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
    let after = { commitSequence: 0, atCommitEnd: true };
    let last = [-1, -1];
    let atLast = new Set();
    let events = 0;
    let replayed = false;
    let heapMB = 0;
    const batchMs = [];
    const t0 = performance.now();
    for (;;) {
      const tb = performance.now();
      const batch = runActivityQuery(db, ctx, request(batchMs.length, after));
      batchMs.push(performance.now() - tb);
      heapMB = Math.max(heapMB, process.memoryUsage().heapUsed / (1024 * 1024));
      for (const event of batch.events) {
        const at = position(event);
        if (before(at, last)) throw new Error(`Activity catch-up went back to ${event.eventId}`);
        if (before(last, at)) atLast = new Set();
        if (atLast.has(event.eventId)) throw new Error(`Activity catch-up repeated ${event.eventId}`);
        atLast.add(event.eventId);
        last = at;
      }
      events += batch.events.length;
      if (!replayed && !batch.caughtUp) {
        const ids = batch.events.map(event => event.eventId);
        const again = runActivityQuery(db, ctx, request('replay', after)).events.map(event => event.eventId);
        if (JSON.stringify(again) !== JSON.stringify(ids)) throw new Error('Activity catch-up replay from the same breakpoint differs');
        replayed = true;
      }
      after = batch.through;
      if (batch.caughtUp) break;
    }
    const totalMs = performance.now() - t0;
    if (after.commitSequence !== watermark || after.atCommitEnd !== true) {
      throw new Error(`Activity catch-up ended at ${JSON.stringify(after)}, not at watermark ${watermark}`);
    }
    const full = batchMs.slice(1, -1);
    return {
      watermark,
      batches: batchMs.length,
      events,
      firstBatchMs: round3(batchMs[0]),
      fullBatchMs: full.length ? percentiles(full) : null,
      lastBatchMs: round3(batchMs[batchMs.length - 1]),
      totalMs: round3(totalMs),
      replayChecked: replayed,
      peakHeapMB: Number(heapMB.toFixed(2)),
      maxRssMB: Number((process.resourceUsage().maxRSS / 1024).toFixed(2)),
    };
  }

  const timings = [];
  const subRaw = {};
  const writerMeasuredSamples = [];
  const sendCommitSequences = [];
  let lastResultSummary = {};
  let queryStats = null;
  let txQueryStats = null;
  let hotRu = null;
  let loadBefore = null;
  let loadAfter = null;
  let workDirToCleanup;

  async function cleanupRoundWorld(w) {
    try { w?.qs?.restore(); } catch { /* ignore */ }
    try { w?.writerInst?.restore(); } catch { /* ignore */ }
    try { w?.helperDb?.close(); } catch { /* ignore */ }
    try { w?.db?.close(); } catch { /* ignore */ }
    if (w?.workDir && existsSync(w.workDir)) {
      rmSync(w.workDir, { recursive: true, force: true });
    }
  }

  try {
    // A work copy of the tier with its own world writer. Every write commits through the collection port like the
    // engine; a transaction run under `measure(op, ...)` records its writer four timestamps under that op.
    const openRoundWorld = ({ instrumentQs = false } = {}) => {
      const { workDir, workRoot, workDb } = makeWorkCopy();
      const db = mods.worldDb.openWorldDatabase({ path: workDb, world });
      const qs = instrumentQs ? instrumentQueryStats(db) : null;
      const helperDb = instrumentQs ? new DatabaseSync(workDb, { readOnly: true }) : null;
      const writerInst = instrumentWriterDatabase(db);
      let measuredOp = null;
      const wire = () => {
        const baseWriter = mods.writerMod.worldTransactions(db, world, mods.sessionCaller.checkSessionWrite, {
          onTransactionTiming(sample) {
            if (measuredOp) writerInst.pushNativeSample({ ...sample, op: measuredOp });
          },
        });
        const colPort = createCollectionCommit(db, baseWriter);
        const mailHandlerFor = mods.serverMod.mailHandlers(world);
        const sendHandler = mods.interveneMod.interventionMailHandler(mailHandlerFor('conversation.send'));
        return { baseWriter, colPort, sendHandler };
      };
      let seqId = 0;
      const w = {
        workRoot,
        workDir,
        workDb,
        db,
        qs,
        helperDb,
        writerInst,
        wiring: wire(),
        rewire() { w.wiring = wire(); },
        measure(opName, fn) {
          const prev = measuredOp;
          measuredOp = opName;
          try { return fn(); } finally { measuredOp = prev; }
        },
        startOptions: {
          endpoint: { instanceId: instance.instanceId, instanceRoot: workRoot },
          instance,
          launch: 'bench-launch',
          buildId: 'bench-build',
          build: { buildId: 'bench-build', artifactDigest: 'a'.repeat(64) },
          previous: [],
        },
        budget: mods.roundConfig.budgetFor(),
        writeTx(method, fn) {
          seqId += 1;
          const commandId = `bench-w-${seqId}`;
          let out;
          const rcpt = w.wiring.colPort.commit({ protocolMajor: 1, method, commandId, target: world, params: {} }, ownerCaller, tx => {
            out = fn(tx);
            return { commandId, commitSequence: tx.commitSequence, status: 'applied', result: {} };
          });
          if ('error' in rcpt) throw new Error(`Tx ${method} failed: ${JSON.stringify(rcpt.error)}`);
          return out;
        },
      };
      return w;
    };

    // One round of a role with mail waiting. The wake span runs from the wake work to the issued session; the opened
    // round then reports every letter it took as consumed and ends. With `timed`, each step's writer transaction is
    // recorded under its own op. With `untilReceived`, the round stops once open and its input accepted by the vendor:
    // its letters are received and stay in flight.
    const driveRound = async (w, role, label, timed, untilReceived = false, onStepQs = undefined) => {
      const step = (txOp, fn) => (timed ? w.measure(txOp, fn) : fn());
      const captureStep = (stepName, fn) => {
        if (!w.qs || !onStepQs) return fn();
        w.qs.reset();
        const out = fn();
        onStepQs(stepName, w.qs.snapshot());
        return out;
      };
      const tStart = performance.now();
      const tr0 = performance.now();
      const wakeWork = captureStep('_recoverWakeWork', () => mods.triggersMod.recoverWakeWork(w.db, Date.now()));
      const tr1 = performance.now();
      if (!wakeWork.mail.some(r => r.roleId === role.roleId)) {
        throw new Error(`Expected pending mail wakeup for ${role.roleId}`);
      }

      let peerRes;
      if (w.qs && onStepQs) {
        w.qs.reset();
        peerRes = await mods.roundAdmission.drivePeerRound({ world, db: w.db, commit: (m, fn) => w.writeTx(m, fn) }, role);
        onStepQs('_drivePeerRound', w.qs.snapshot());
      } else {
        peerRes = await mods.roundAdmission.drivePeerRound({ world, db: w.db, commit: (m, fn) => w.writeTx(m, fn) }, role);
      }
      if (peerRes !== 'local') throw new Error(`Expected local seat, got ${peerRes}`);

      const tp0 = performance.now();
      const prepared = captureStep('execution.prepare', () => step('execution.prepare', () => w.writeTx('execution.prepare', tx => {
        const withinWriter = (_m, decide) => decide(tx);
        const plan = mods.prepareRoundMod.prepareRound(
          { options: w.startOptions, world, db: w.db, commit: withinWriter, idle: new Map(), prepareWake: mods.wakeMod.prepareMailWake },
          role,
        );
        if (!plan) throw new Error('prepareRound returned undefined');
        const link = { local: instance, peer: instance, engineLaunchId: w.startOptions.launch, connectionGeneration: (plan.reuse?.generation ?? 0) + 1 };
        const dispatch = mods.dispatchMod.prepareDispatch(tx, plan.intent, link, w.startOptions.buildId);
        return dispatch && { ...plan, link, dispatch };
      })));
      const tp1 = performance.now();

      const { intent, dispatch, link } = prepared;
      const round = intent.round;
      const ts0 = performance.now();
      captureStep('session.issue', () => step('session.issue', () => w.writeTx('session.issue', tx => {
        const issued = mods.sessionCaller.issueSessionToken({
          role,
          execution: intent.execution,
          ...prepared.scope,
          occupancyGeneration: round.occupancyGeneration,
          sessionId: round.sessionId,
          tree: intent.tree,
        });
        tx.apply(issued.changes);
        return issued.secret;
      })));
      const ts1 = performance.now();
      const tEnd = performance.now();

      const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: link.connectionGeneration };
      captureStep('_executionOpenRound', () => w.writeTx('execution.openRound', tx => {
        mods.dispatchMod.consumeOpenPermit(tx, w.budget, dispatch.frame.permit);
        mods.dispatchMod.confirmTree(tx, round.attemptId, link, {
          kind: 'tree.identity',
          tree: intent.tree,
          header: { ...dispatch.challenge.header, sender: instance, receiver: instance },
          challenge: dispatch.challenge.challenge,
          bootId: 'boot',
          executableDigest: 'a'.repeat(64),
          fileDescriptorLimit: 1024,
          unconfirmedBytes: 0,
          positions: [],
          agent: { pid: 100, parentPid: 99, processGroupId: 99, startedAtUnixMicros: 2 },
          proxy: { pid: 99, parentPid: 1, processGroupId: 99, startedAtUnixMicros: 1 },
        });
        mods.interveneMod.ingestInterventionReport(
          w.db,
          tx,
          w.budget,
          link,
          intent.tree,
          buildRoundOpenedV2Report({ dispatch, intent, startOptions: w.startOptions, instance, target, round }),
          Date.now(),
        );
      }));
      if (untilReceived) {
        w.writeTx('execution.report', tx => {
          mods.interveneMod.ingestInterventionReport(w.db, tx, w.budget, link, intent.tree, {
            kind: 'driver.accepted',
            header: { ...dispatch.challenge.header, requestId: `accepted/${round.attemptId}` },
            target,
            messageIds: intent.messageIds,
            vendorRequestId: `vr/${round.attemptId}`,
            evidenceRef: `accepted/${round.attemptId}`,
          }, Date.now());
        });
        return { intent };
      }

      const tc0 = performance.now();
      captureStep('driver.consumed', () => step('driver.consumed', () => w.writeTx('execution.report', tx => {
        mods.interveneMod.ingestInterventionReport(w.db, tx, w.budget, link, intent.tree, {
          kind: 'driver.consumed',
          header: { ...dispatch.challenge.header, requestId: `echo/${round.attemptId}` },
          target,
          messageIds: intent.messageIds,
          vendorRequestId: `vr/${round.attemptId}`,
          evidenceRef: `ev/${round.attemptId}`,
        }, Date.now());
      })));
      const tc1 = performance.now();

      const tt0 = performance.now();
      captureStep('driver.terminal', () => step('driver.terminal', () => w.writeTx('execution.report', tx => {
        mods.interveneMod.ingestInterventionReport(w.db, tx, w.budget, link, intent.tree, {
          kind: 'driver.terminal',
          header: { ...dispatch.challenge.header, requestId: `term/${round.attemptId}` },
          target,
          state: 'completed',
          sourceRef: `src/${round.attemptId}`,
          finalText: `Bench reply ${label}`,
        }, Date.now());
      })));
      const tt1 = performance.now();
      return {
        intent,
        ms: { wake: tEnd - tStart, recover: tr1 - tr0, prepare: tp1 - tp0, issue: ts1 - ts0, consumed: tc1 - tc0, terminal: tt1 - tt0 },
      };
    };

    if (op === 'wake' || op === 'envelope_delete') {
      const w = openRoundWorld();
      workDirToCleanup = w.workDir;
      const { db } = w;
      const { bizScope, rawId } = resolveOrgIds(db);
      const tx_conversation_send = [];
      const tx_recover_wake = [];
      const tx_execution_prepare = [];
      const tx_session_issue = [];
      const tx_driver_consumed = [];
      const tx_driver_terminal = [];

      const ceo = roleAddr(rawId);
      // envelope_delete samples the deletion transaction of one consumed letter with one local recipient,
      // from taking its review key into the writer to the commit without the letter and its rows.
      let letters = mods.finalCollection.letterCompletion(db, world);
      const reviewKeys = db.prepare('SELECT message_id FROM mail_completion_reviews ORDER BY message_id');
      const letterRow = db.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?");
      const tx_envelope_delete = [];
      const completeLetter = (msgId, recordMetrics, beforeDeletion) => {
        const keys = reviewKeys.all().map(row => row.message_id);
        if (keys.length !== 1 || keys[0] !== msgId) throw new Error(`Expected only ${msgId} under review, got [${keys.join(', ')}]`);
        beforeDeletion?.();
        const td0 = performance.now();
        const done = recordMetrics
          ? w.measure('envelope.delete', () => letters.complete(w.wiring.baseWriter, ownerCaller))
          : letters.complete(w.wiring.baseWriter, ownerCaller);
        const td1 = performance.now();
        const [letter] = done.completed;
        if (done.completed.length !== 1 || letter.messageId !== msgId || letters.queued() || letterRow.get(msgId)) {
          throw new Error(`Deletion of ${msgId} did not complete exactly that letter: ${JSON.stringify(done.completed)}`);
        }
        if (recordMetrics) {
          timings.push(td1 - td0);
          tx_envelope_delete.push(td1 - td0);
          lastResultSummary = { letters: 1, recipients: 1, deletedRows: letter.deletedRows, transactions: 1, commitSequence: done.commitSequence };
        }
      };

      const executeWakeIteration = async (i, recordMetrics, beforeDeletion) => {
        const msgId = `bench-wake-msg-${i}`;
        const recordWake = recordMetrics && op === 'wake';
        const sendWrapper = fn => (recordWake ? w.measure('conversation.send', fn) : fn());
        const tSend0 = performance.now();
        const sendRcpt = sendWrapper(() => mods.executeMod.execute(w.wiring.colPort, {
          protocolMajor: 1,
          method: 'conversation.send',
          commandId: `bench-send-${i}`,
          target: world,
          params: {
            ...bizScope,
            workspace: office,
            recipients: [ceo],
            mentions: [ceo],
            messageId: msgId,
            conversationId: `owner/${rawId}`,
            body: `Wake ping #${i}`,
          },
        }, ownerCaller, w.wiring.sendHandler));
        const tSend1 = performance.now();
        if ('error' in sendRcpt) throw new Error(`send failed: ${JSON.stringify(sendRcpt.error)}`);

        const { intent, ms } = await driveRound(w, ceo, i, recordWake);

        if (op === 'envelope_delete' && i === 'setup') {
          while (letters.queued()) letters.complete(w.wiring.baseWriter, ownerCaller);
        } else if (op === 'envelope_delete') {
          if (intent.messageIds.length !== 1 || intent.messageIds[0] !== msgId) {
            throw new Error(`Expected the round to take only ${msgId}, got [${intent.messageIds.join(', ')}]`);
          }
          completeLetter(msgId, recordMetrics, beforeDeletion);
        }
        if (recordWake) {
          timings.push(ms.wake);
          tx_conversation_send.push(tSend1 - tSend0);
          sendCommitSequences.push(Number(sendRcpt.commitSequence));
          tx_recover_wake.push(ms.recover);
          tx_execution_prepare.push(ms.prepare);
          tx_session_issue.push(ms.issue);
          tx_driver_consumed.push(ms.consumed);
          tx_driver_terminal.push(ms.terminal);
          lastResultSummary = { pickedMessageCount: intent.messageIds.length };
        }
      };

      if (op === 'envelope_delete') {
        // One unmeasured round takes the in-flight tail along; afterwards each round takes only its own letter.
        await executeWakeIteration('setup', false, undefined);
      }
      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        const recordMetrics = i >= warmup;
        await executeWakeIteration(i, recordMetrics);
        sampleMem();
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();

      if (op === 'wake') {
        subRaw.tx_conversation_send = tx_conversation_send;
        subRaw.tx_recoverWakeWork = tx_recover_wake;
        subRaw.tx_execution_prepare = tx_execution_prepare;
        subRaw.tx_session_issue = tx_session_issue;
        subRaw.tx_driver_consumed = tx_driver_consumed;
        subRaw.tx_driver_terminal = tx_driver_terminal;
      } else {
        subRaw.tx_envelope_delete = tx_envelope_delete;
      }
      writerMeasuredSamples.push(...w.writerInst.samples());
      w.writerInst.restore();

      if (collectStats) {
        const diagW = openRoundWorld({ instrumentQs: true });
        try {
          const diagHelper = diagW.helperDb;
          const diagOrg = resolveOrgIds(diagHelper);
          const diagCeo = roleAddr(diagOrg.rawId);
          const diagLetters = mods.finalCollection.letterCompletion(diagW.db, world);
          const diagReviewKeys = diagHelper.prepare('SELECT message_id FROM mail_completion_reviews ORDER BY message_id');
          const diagLetterRow = diagHelper.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?");
          const stepSnaps = {};
          const allSnaps = [];
          const runDiagWake = async label => {
            const msgId = `bench-wake-msg-${label}`;
            if (diagW.qs) diagW.qs.reset();
            const sendRcpt = mods.executeMod.execute(diagW.wiring.colPort, {
              protocolMajor: 1,
              method: 'conversation.send',
              commandId: `bench-send-${label}`,
              target: world,
              params: {
                ...diagOrg.bizScope,
                workspace: office,
                recipients: [diagCeo],
                mentions: [diagCeo],
                messageId: msgId,
                conversationId: `owner/${diagOrg.rawId}`,
                body: `Wake ping #${label}`,
              },
            }, ownerCaller, diagW.wiring.sendHandler);
            if ('error' in sendRcpt) throw new Error(`send failed: ${JSON.stringify(sendRcpt.error)}`);
            if (label !== 'setup') {
              const sendSnap = diagW.qs.snapshot();
              stepSnaps['conversation.send'] = sendSnap;
              allSnaps.push(sendSnap);
            }
            const { intent } = await driveRound(diagW, diagCeo, label, false, false, label === 'setup'
              ? undefined
              : (stepName, snap) => {
                  allSnaps.push(snap);
                  if (!stepName.startsWith('_')) {
                    stepSnaps[stepName] = snap;
                  }
                });
            if (op === 'envelope_delete' && label === 'setup') {
              while (diagLetters.queued()) diagLetters.complete(diagW.wiring.baseWriter, ownerCaller);
              return;
            }
            if (op === 'envelope_delete') {
              if (intent.messageIds.length !== 1 || intent.messageIds[0] !== msgId) {
                throw new Error(`Expected the round to take only ${msgId}, got [${intent.messageIds.join(', ')}]`);
              }
              const keys = diagReviewKeys.all().map(row => row.message_id);
              if (keys.length !== 1 || keys[0] !== msgId) throw new Error(`Expected only ${msgId} under review, got [${keys.join(', ')}]`);
              diagW.qs.reset();
              const done = diagLetters.complete(diagW.wiring.baseWriter, ownerCaller);
              const delSnap = diagW.qs.snapshot();
              const [letter] = done.completed;
              if (done.completed.length !== 1 || letter.messageId !== msgId || diagLetters.queued() || diagLetterRow.get(msgId)) {
                throw new Error(`Deletion of ${msgId} did not complete exactly that letter: ${JSON.stringify(done.completed)}`);
              }
              stepSnaps['envelope.delete'] = delSnap;
              queryStats = delSnap;
              txQueryStats = { 'envelope.delete': delSnap };
            } else {
              queryStats = mergeQueryStatsSnapshots(allSnaps);
              txQueryStats = stepSnaps;
            }
          };
          if (op === 'envelope_delete') {
            await runDiagWake('setup');
          }
          await runDiagWake('diag');
        } finally {
          await cleanupRoundWorld(diagW);
        }
      }
      db.close();
    } else if (op === 'envelope_delete_multi') {
      // One letter to three local roles, each consuming it in its own round. Only the last consumption releases it;
      // the deletion of that letter with the three roles' rows is recorded, without a gate.
      const w = openRoundWorld();
      workDirToCleanup = w.workDir;
      const { db } = w;
      const { bizScope, rawId, leaderId, pmId } = resolveOrgIds(db);
      const roles = [rawId, leaderId, pmId].map(roleAddr);
      const letters = mods.finalCollection.letterCompletion(db, world);
      const reviewKeys = db.prepare('SELECT message_id FROM mail_completion_reviews ORDER BY message_id');
      const letterRow = db.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?");
      const drain = () => {
        while (letters.queued()) {
          if (letters.complete(w.wiring.baseWriter, ownerCaller).completed.length) throw new Error('A letter went before its last consumption');
        }
      };
      const multi_delete = [];
      const sampleOnce = async (i, recordMetrics) => {
        const msgId = `bench-multi-msg-${i}`;
        const rcpt = mods.executeMod.execute(w.wiring.colPort, {
          protocolMajor: 1,
          method: 'conversation.send',
          commandId: `bench-multi-${i}`,
          target: world,
          params: { ...bizScope, workspace: office, recipients: roles, mentions: roles, messageId: msgId,
            conversationId: `multi-${i}`, body: `Three-role letter #${i}` },
        }, ownerCaller, w.wiring.sendHandler);
        if ('error' in rcpt) throw new Error(`send failed: ${JSON.stringify(rcpt.error)}`);
        for (const [n, role] of roles.entries()) {
          const { intent } = await driveRound(w, role, `${i}/${n}`, false);
          if (i !== 'setup' && (intent.messageIds.length !== 1 || intent.messageIds[0] !== msgId)) {
            throw new Error(`Expected ${role.roleId}'s round to take only ${msgId}, got [${intent.messageIds.join(', ')}]`);
          }
          if (n < roles.length - 1) drain();
        }
        if (i === 'setup') {
          while (letters.queued()) letters.complete(w.wiring.baseWriter, ownerCaller);
          return;
        }
        const keys = reviewKeys.all().map(row => row.message_id);
        if (keys.length !== 1 || keys[0] !== msgId) throw new Error(`Expected only ${msgId} under review, got [${keys.join(', ')}]`);
        const td0 = performance.now();
        const done = recordMetrics
          ? w.measure('envelope.delete', () => letters.complete(w.wiring.baseWriter, ownerCaller))
          : letters.complete(w.wiring.baseWriter, ownerCaller);
        const td1 = performance.now();
        const [letter] = done.completed;
        if (done.completed.length !== 1 || letter.messageId !== msgId || letters.queued() || letterRow.get(msgId)) {
          throw new Error(`Deletion of ${msgId} did not complete exactly that letter: ${JSON.stringify(done.completed)}`);
        }
        if (recordMetrics) {
          timings.push(td1 - td0);
          multi_delete.push(td1 - td0);
          lastResultSummary = { letters: 1, recipients: roles.length, deletedRows: letter.deletedRows, transactions: 1, commitSequence: done.commitSequence };
        }
      };

      // One unmeasured letter lets the three roles' first rounds take the in-flight tail along.
      await sampleOnce('setup', false);
      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        await sampleOnce(i, i >= warmup);
        sampleMem();
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();
      subRaw.multi_delete = multi_delete;
      writerMeasuredSamples.push(...w.writerInst.samples());
      w.writerInst.restore();
      db.close();
      if (collectStats) {
        const diagW = openRoundWorld({ instrumentQs: true });
        try {
          const diagHelper = diagW.helperDb;
          const { bizScope: dScope, rawId: dRawId, leaderId: dLeaderId, pmId: dPmId } = resolveOrgIds(diagHelper);
          const diagRoles = [dRawId, dLeaderId, dPmId].map(roleAddr);
          const diagLetters = mods.finalCollection.letterCompletion(diagW.db, world);
          const diagReviewKeys = diagHelper.prepare('SELECT message_id FROM mail_completion_reviews ORDER BY message_id');
          const diagLetterRow = diagHelper.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?");
          const drainDiag = () => {
            while (diagLetters.queued()) {
              if (diagLetters.complete(diagW.wiring.baseWriter, ownerCaller).completed.length) throw new Error('A letter went before its last consumption');
            }
          };
          const runDiagMulti = async label => {
            const msgId = `bench-multi-msg-${label}`;
            const rcpt = mods.executeMod.execute(diagW.wiring.colPort, {
              protocolMajor: 1,
              method: 'conversation.send',
              commandId: `bench-multi-${label}`,
              target: world,
              params: { ...dScope, workspace: office, recipients: diagRoles, mentions: diagRoles, messageId: msgId,
                conversationId: `multi-${label}`, body: `Three-role letter #${label}` },
            }, ownerCaller, diagW.wiring.sendHandler);
            if ('error' in rcpt) throw new Error(`send failed: ${JSON.stringify(rcpt.error)}`);
            for (const [n, role] of diagRoles.entries()) {
              const { intent } = await driveRound(diagW, role, `${label}/${n}`, false);
              if (label !== 'setup' && (intent.messageIds.length !== 1 || intent.messageIds[0] !== msgId)) {
                throw new Error(`Expected ${role.roleId}'s round to take only ${msgId}, got [${intent.messageIds.join(', ')}]`);
              }
              if (n < diagRoles.length - 1) drainDiag();
            }
            if (label === 'setup') {
              while (diagLetters.queued()) diagLetters.complete(diagW.wiring.baseWriter, ownerCaller);
              return;
            }
            const keys = diagReviewKeys.all().map(row => row.message_id);
            if (keys.length !== 1 || keys[0] !== msgId) throw new Error(`Expected only ${msgId} under review, got [${keys.join(', ')}]`);
            diagW.qs.reset();
            const done = diagLetters.complete(diagW.wiring.baseWriter, ownerCaller);
            const delSnap = diagW.qs.snapshot();
            const [letter] = done.completed;
            if (done.completed.length !== 1 || letter.messageId !== msgId || diagLetters.queued() || diagLetterRow.get(msgId)) {
              throw new Error(`Deletion of ${msgId} did not complete exactly that letter: ${JSON.stringify(done.completed)}`);
            }
            queryStats = delSnap;
            txQueryStats = { 'envelope.delete': delSnap };
          };
          await runDiagMulti('setup');
          await runDiagMulti('diag');
        } finally {
          await cleanupRoundWorld(diagW);
        }
      }
    } else if (op === 'offline_recovery') {
      // The offline backlog cell: one role was stopped while 96 letters waited, one of them mentioning it. Each sample
      // takes a fresh copy, runs that role's next round and then the deletions, and checks the contract's gate: the
      // backlog was in flight, the one round took every letter and consumed each once, the originals stay whole in
      // memory and the in-flight count is back where it was before the backlog. The whole batch is only recorded.
      const backlog = meta.offline;
      if (!backlog) throw new Error(`Tier ${tier} has no offline backlog`);
      const role = roleAddr(backlog.roleId);
      const backlogIds = [...backlog.messageIds].sort();
      const tx_offline_prepare = [];
      const tx_offline_consumed = [];
      const tx_offline_delete = [];

      const recoverOnce = async (label, recordMetrics, captureWorkStats = false) => {
        const w = openRoundWorld({ instrumentQs: captureWorkStats });
        workDirToCleanup = w.workDir;
        const { db } = w;
        const inspectDb = w.helperDb ?? db;
        try {
          const letters = mods.finalCollection.letterCompletion(db, world);
          const inFlight = inspectDb.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.message'");
          const letterRow = inspectDb.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?");
          const waiting = inspectDb.prepare(`SELECT json_extract(id, '$[0]') AS messageId, value_json ->> '$.status' AS status
            FROM current_rows WHERE domain='conversations.delivery' AND json_extract(id, '$[1]')=? ORDER BY messageId`);
          const original = inspectDb.prepare(`SELECT o.value_json FROM memory_message_map m
            JOIN current_rows o ON o.domain='memory.original' AND o.id=m.record_id WHERE m.message_id=?`);
          const openInput = inspectDb.prepare("SELECT value_json FROM current_rows WHERE domain='execution.openInput' AND id=?");

          const before = waiting.all(role.roleId);
          if (before.some(row => row.status === 'consumed') || JSON.stringify(before.map(row => row.messageId)) !== JSON.stringify(backlogIds)) {
            throw new Error(`Expected exactly the ${backlogIds.length} backlog letters in flight for ${role.roleId}`);
          }
          const bodies = new Map(backlogIds.map(id => [id, JSON.parse(String(letterRow.get(id).value_json)).body]));
          const inFlightBefore = Number(inFlight.get().n);

          const stepSnaps = {};
          const allSnaps = [];
          const deleteSnaps = [];

          const tStart = performance.now();
          const { intent, ms } = await driveRound(
            w,
            role,
            label,
            recordMetrics,
            false,
            captureWorkStats
              ? (stepName, snap) => {
                  allSnaps.push(snap);
                  if (!stepName.startsWith('_')) {
                    stepSnaps[stepName] = snap;
                  }
                }
              : undefined,
          );
          const consumed = JSON.parse(String(openInput.get(intent.round.attemptId).value_json)).letters;
          const afterRound = waiting.all(role.roleId);
          const td0 = performance.now();
          const batches = [];
          while (letters.queued()) {
            if (captureWorkStats && w.qs) w.qs.reset();
            const done = recordMetrics
              ? w.measure('envelope.delete', () => letters.complete(w.wiring.baseWriter, ownerCaller))
              : letters.complete(w.wiring.baseWriter, ownerCaller);
            if (captureWorkStats && w.qs) {
              const delSnap = w.qs.snapshot();
              deleteSnaps.push(delSnap);
              allSnaps.push(delSnap);
            }
            batches.push(done.completed);
          }
          const tDone = performance.now();
          if (captureWorkStats && w.qs) {
            if (deleteSnaps.length > 0) {
              stepSnaps['envelope.delete'] = deleteSnaps.length === 1 ? deleteSnaps[0] : mergeQueryStatsSnapshots(deleteSnaps);
            }
            queryStats = mergeQueryStatsSnapshots(allSnaps);
            txQueryStats = stepSnaps;
          }

          if (JSON.stringify([...intent.messageIds].sort()) !== JSON.stringify(backlogIds)) {
            throw new Error(`Expected the round to take the ${backlogIds.length} backlog letters, got ${intent.messageIds.length}`);
          }
          if (backlogIds.some(id => consumed[id]?.state !== 'consumed') || afterRound.some(row => row.status !== 'consumed')) {
            throw new Error('Expected the round to consume every backlog letter once');
          }
          const completed = new Set(batches.flat().map(letter => letter.messageId));
          if (backlogIds.some(id => !completed.has(id) || letterRow.get(id))) throw new Error('Expected every backlog letter deleted');
          if (backlogIds.some(id => JSON.parse(String(original.get(id)?.value_json ?? '{}')).body !== bodies.get(id))) {
            throw new Error('Expected every backlog original whole in memory');
          }
          const inFlightAfter = Number(inFlight.get().n);
          if (inFlightAfter !== inFlightBefore - backlogIds.length) {
            throw new Error(`Expected ${inFlightBefore - backlogIds.length} letters in flight after the deletions, got ${inFlightAfter}`);
          }

          if (recordMetrics) {
            timings.push(tDone - tStart);
            tx_offline_prepare.push(ms.prepare);
            tx_offline_consumed.push(ms.consumed);
            tx_offline_delete.push(tDone - td0);
            lastResultSummary = {
              gate: 'passed',
              backlog: backlogIds.length,
              roundLetters: intent.messageIds.length,
              inFlightBefore,
              inFlightAfter,
              deletion: {
                transactions: batches.length,
                lettersPerTransaction: batches.map(batch => batch.length),
                rowsPerTransaction: batches.map(batch => batch.reduce((n, letter) => n + letter.deletedRows, 0)),
              },
              prepareMs: round3(ms.prepare),
              consumedMs: round3(ms.consumed),
              deleteMs: round3(tDone - td0),
            };
          }
        } finally {
          writerMeasuredSamples.push(...w.writerInst.samples());
          w.writerInst.restore();
          try { w.qs?.restore(); } catch { /* ignore */ }
          try { w.helperDb?.close(); } catch { /* ignore */ }
          db.close();
          rmSync(w.workDir, { recursive: true, force: true });
          workDirToCleanup = undefined;
        }
      };

      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        await recoverOnce(i, i >= warmup, false);
        sampleMem();
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();
      subRaw.offline_prepare = tx_offline_prepare;
      subRaw.offline_consumed = tx_offline_consumed;
      subRaw.offline_delete = tx_offline_delete;
      if (collectStats) {
        await recoverOnce('diag', false, true);
      }
    } else if (op.startsWith('subscribe_push_')) {
      const { workDir, workDb } = makeWorkCopy();
      workDirToCleanup = workDir;
      const writeDb = mods.worldDb.openWorldDatabase({ path: workDb, world });
      const readDb = new DatabaseSync(workDb, { readOnly: true });
      const writerInst = instrumentWriterDatabase(writeDb);
      let measuredOp = null;
      const withMeasuredOp = (opName, fn) => {
        const prev = measuredOp;
        measuredOp = opName;
        try { return fn(); } finally { measuredOp = prev; }
      };

      const createPushWiring = () => {
        const baseWriter = mods.writerMod.worldTransactions(writeDb, world, mods.sessionCaller.checkSessionWrite, {
          onTransactionTiming(sample) {
            if (measuredOp) writerInst.pushNativeSample({ ...sample, op: measuredOp });
          },
        });
        const colPort = createCollectionCommit(writeDb, baseWriter);
        const mailHandlerFor = mods.serverMod.mailHandlers(world);
        const sendHandler = mods.interveneMod.interventionMailHandler(mailHandlerFor('conversation.send'));
        const readCtx = makeReadCtx(readDb);
        return { baseWriter, colPort, sendHandler, readCtx };
      };
      let wiring = createPushWiring();
      const { bizScope, rawId, leaderId } = resolveOrgIds(readDb);
      const ceo = roleAddr(rawId);
      const leader = roleAddr(leaderId);
      const recipient = op === 'subscribe_push_unrelated' ? leader : ceo;
      const sendConv = op === 'subscribe_push_unrelated' ? `owner/${leaderId}` : `owner/${rawId}`;
      const subParamsFn = after => (op === 'subscribe_push_whole'
        ? { after: { commitSequence: after, atCommitEnd: true } }
        : { conversationId: `owner/${rawId}`, after: { commitSequence: after, atCommitEnd: true } });

      const tx_conversation_send = [];
      let emptyPacketCount = 0;
      let nonEmptyPacketCount = 0;
      let totalMessagesReceived = 0;
      let totalDeliveriesReceived = 0;

      const executePushIteration = (i, recordMetrics) => {
        const prevWatermark = mods.worldDb.watermark(readDb);
        const sendWrapper = fn => (recordMetrics ? withMeasuredOp('conversation.send', fn) : fn());
        const tSend0 = performance.now();
        const rcpt = sendWrapper(() => mods.executeMod.execute(wiring.colPort, {
          protocolMajor: 1,
          method: 'conversation.send',
          commandId: `bench-sub-${i}`,
          target: world,
          params: {
            ...bizScope,
            workspace: office,
            recipients: [recipient],
            mentions: [recipient],
            messageId: `bench-sub-msg-${i}`,
            conversationId: sendConv,
            body: `Subscribe push #${i}`,
          },
        }, ownerCaller, wiring.sendHandler));
        const tSend1 = performance.now();
        if ('error' in rcpt) throw new Error('send failed');
        const query = {
          request: {
            protocolMajor: 1,
            method: 'conversation.subscribe',
            commandId: `cmd-sub-${i}`,
            target: ceo,
            params: subParamsFn(prevWatermark),
          },
          caller: ownerCaller,
          trustedOwner: true,
        };
        const t0 = performance.now();
        const res = runPublicView(readDb, wiring.readCtx, query);
        const t1 = performance.now();
        if (recordMetrics) {
          timings.push(t1 - t0);
          tx_conversation_send.push(tSend1 - tSend0);
          sendCommitSequences.push(Number(rcpt.commitSequence));
          const entryCount = res.entries.length;
          const delivCount = res.entries.reduce((n, e) => n + (e.deliveries?.length ?? 0), 0);
          const roundChangeCount = res.roundChanges?.length ?? 0;
          totalMessagesReceived += entryCount;
          totalDeliveriesReceived += delivCount;
          if (entryCount === 0 && delivCount === 0 && roundChangeCount === 0) {
            emptyPacketCount += 1;
          } else {
            nonEmptyPacketCount += 1;
          }
          lastResultSummary = {
            measuredIters: emptyPacketCount + nonEmptyPacketCount,
            emptyPacketCount,
            nonEmptyPacketCount,
            totalMessages: totalMessagesReceived,
            totalDeliveries: totalDeliveriesReceived,
            entries: entryCount,
            messages: res.entries.filter(e => e.kind === 'message').length,
            deliveries: delivCount,
            roundChanges: roundChangeCount,
          };
        }
      };

      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        executePushIteration(i, i >= warmup);
        sampleMem();
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();

      subRaw.tx_conversation_send = tx_conversation_send;
      writerMeasuredSamples.push(...writerInst.samples());
      writerInst.restore();

      if (collectStats) {
        const diagCopy = makeWorkCopy();
        const diagWriteDb = mods.worldDb.openWorldDatabase({ path: diagCopy.workDb, world });
        const diagReadDb = new DatabaseSync(diagCopy.workDb, { readOnly: true });
        const diagHelperDb = new DatabaseSync(diagCopy.workDb, { readOnly: true });
        const qsWrite = instrumentQueryStats(diagWriteDb);
        const qsRead = instrumentQueryStats(diagReadDb);
        try {
          const diagBaseWriter = mods.writerMod.worldTransactions(diagWriteDb, world, mods.sessionCaller.checkSessionWrite);
          const diagColPort = createCollectionCommit(diagWriteDb, diagBaseWriter);
          const diagMailHandlerFor = mods.serverMod.mailHandlers(world);
          const diagSendHandler = mods.interveneMod.interventionMailHandler(diagMailHandlerFor('conversation.send'));
          const diagReadCtx = makeReadCtx(diagReadDb);
          const diagIds = resolveOrgIds(diagHelperDb);
          const diagCeo = roleAddr(diagIds.rawId);
          const diagLeader = roleAddr(diagIds.leaderId);
          const diagRecipient = op === 'subscribe_push_unrelated' ? diagLeader : diagCeo;
          const diagSendConv = op === 'subscribe_push_unrelated' ? `owner/${diagIds.leaderId}` : `owner/${diagIds.rawId}`;
          const diagSubParams = op === 'subscribe_push_whole'
            ? after => ({ after: { commitSequence: after, atCommitEnd: true } })
            : after => ({ conversationId: `owner/${diagIds.rawId}`, after: { commitSequence: after, atCommitEnd: true } });
          const diagPrevWatermark = mods.worldDb.watermark(diagHelperDb);

          qsWrite.reset();
          const diagRcpt = mods.executeMod.execute(diagColPort, {
            protocolMajor: 1,
            method: 'conversation.send',
            commandId: 'bench-sub-diag',
            target: world,
            params: {
              ...diagIds.bizScope,
              workspace: office,
              recipients: [diagRecipient],
              mentions: [diagRecipient],
              messageId: 'bench-sub-msg-diag',
              conversationId: diagSendConv,
              body: 'Subscribe push #diag',
            },
          }, ownerCaller, diagSendHandler);
          if ('error' in diagRcpt) throw new Error(`send failed: ${JSON.stringify(diagRcpt.error)}`);
          const sendSnap = qsWrite.snapshot();

          qsRead.reset();
          runPublicView(diagReadDb, diagReadCtx, {
            request: {
              protocolMajor: 1,
              method: 'conversation.subscribe',
              commandId: 'cmd-sub-diag',
              target: diagCeo,
              params: diagSubParams(diagPrevWatermark),
            },
            caller: ownerCaller,
            trustedOwner: true,
          });
          queryStats = qsRead.snapshot();
          txQueryStats = { 'conversation.send': sendSnap };
        } finally {
          try { qsRead.restore(); } catch { /* ignore */ }
          try { qsWrite.restore(); } catch { /* ignore */ }
          try { diagHelperDb.close(); } catch { /* ignore */ }
          try { diagReadDb.close(); } catch { /* ignore */ }
          try { diagWriteDb.close(); } catch { /* ignore */ }
          if (existsSync(diagCopy.workDir)) rmSync(diagCopy.workDir, { recursive: true, force: true });
        }
      }
      readDb.close();
      writeDb.close();
    } else {
      // The catch-up of the latest 50 reads a measurement copy in which the mentioned tail post's role has opened a
      // round: the tail turns received and stays in flight. Every other read uses the tier as seeded.
      const gap50Op = op === 'catchup_gap50_scoped' || op === 'catchup_gap50_whole';
      let readPath = join(tierDir, 'world.sqlite');
      if (gap50Op) {
        if (!meta.tail) throw new Error(`Tier ${tier} has no tail record; reseed it`);
        const w = openRoundWorld();
        workDirToCleanup = w.workDir;
        await driveRound(w, roleAddr(meta.tail.roleId), 'tail', false, true);
        w.writerInst.restore();
        w.db.close();
        readPath = join(w.workDir, 'world.sqlite');
      }
      const db = new DatabaseSync(readPath, { readOnly: true });
      const ctx = makeReadCtx(db);
      const { rawId } = resolveOrgIds(db);
      const ceo = roleAddr(rawId);
      const ownerConv = `owner/${rawId}`;
      const gap50 = gap50Op ? gap50Window(db) : undefined;
      const fromStart = { commitSequence: 0, atCommitEnd: true };
      // The window is the last 50 world messages: the 45 before the tail are processed (on the offline cell they are
      // the in-flight backlog), and the 5 tail posts are in flight with the mentioned one received. W is fixed after
      // that update, and the catch-up starts before the window's first letter was created and published.
      function gap50Window(readDb) {
        const ids = readDb.prepare('SELECT message_id FROM memory_message_map ORDER BY commit_sequence DESC, ordinal DESC LIMIT 50')
          .all().map(row => row.message_id).reverse();
        const first = readDb.prepare('SELECT commit_sequence AS seq FROM memory_message_map WHERE message_id=?').get(ids[0]);
        const completed = readDb.prepare('SELECT 1 FROM memory_message_completions WHERE message_id=?');
        const live = readDb.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id=?");
        const status = readDb.prepare("SELECT value_json ->> '$.status' AS status FROM current_rows WHERE domain='conversations.delivery' AND id=?");
        const backlog = new Set(meta.offline?.messageIds ?? []);
        const head = ids.slice(0, 45), tail = ids.slice(45);
        if (ids.length !== 50 || JSON.stringify(tail) !== JSON.stringify(meta.tail.messageIds)) {
          throw new Error(`Expected the last 5 of 50 world messages to be the tail, got [${tail.join(', ')}]`);
        }
        const processed = head.filter(id => completed.get(id) && !live.get(id)).length;
        const waiting = head.filter(id => backlog.has(id) && live.get(id) && !completed.get(id)).length;
        if (processed + waiting !== 45 || (!backlog.size && processed !== 45)) {
          throw new Error(`Expected 45 processed letters before the tail, got ${processed} processed and ${waiting} backlog`);
        }
        if (tail.some(id => completed.get(id) || !live.get(id))) throw new Error('Expected the 5 tail posts in flight');
        const received = status.get(JSON.stringify([meta.tail.mentioned, meta.tail.roleId]))?.status;
        if (received !== 'received') throw new Error(`Expected ${meta.tail.mentioned} received by ${meta.tail.roleId}, got ${received}`);
        return { ids: new Set(ids), after: Number(first.seq) - 1, watermark: mods.worldDb.watermark(readDb), processed, backlog: waiting };
      }
      // What one view shows of the catch-up: each letter once, processed ones without receipts, the visible tail in
      // flight with receipts and the mentioned post's receipt received.
      function gap50View(entries) {
        const messages = entries.filter(e => e.kind === 'message');
        const seen = messages.map(e => e.value.messageId);
        if (new Set(seen).size !== seen.length) throw new Error('Catch-up returned a letter twice');
        const receipts = messages.flatMap(e => e.deliveries ?? []);
        if (messages.some(e => e.mailState === 'processed' && e.deliveries?.length)) throw new Error('A processed letter kept receipts');
        const tail = messages.filter(e => meta.tail.messageIds.includes(e.value.messageId));
        if (tail.some(e => e.mailState !== 'inFlight' || !e.deliveries?.length)) throw new Error('A visible tail post is not in flight');
        const mentioned = tail.find(e => e.value.messageId === meta.tail.mentioned);
        if (mentioned && mentioned.deliveries.find(d => d.recipient.roleId === meta.tail.roleId)?.status !== 'received') {
          throw new Error('The mentioned tail post is visible without its received receipt');
        }
        return {
          after: gap50.after,
          watermark: gap50.watermark,
          window: { processed: gap50.processed, backlog: gap50.backlog, tail: 5 },
          entries: entries.length,
          messages: messages.length,
          windowMessages: messages.filter(e => gap50.ids.has(e.value.messageId)).length,
          bodies: messages.filter(e => e.value.body).length,
          receipts: receipts.length,
          received: receipts.filter(d => d.status === 'received').length,
          processed: messages.filter(e => e.mailState === 'processed').length,
          inFlight: messages.filter(e => e.mailState === 'inFlight').length,
          visibleTail: tail.length,
        };
      }
      const activityRequest = (commandId, after) => ({
        request: { protocolMajor: 1, method: 'activity.subscribe', commandId, target: world, params: { after } },
        caller: ownerCaller,
        trustedOwner: true,
      });

      const runOnce = (i, activeCtx = ctx, activeDb = db) => {
        if (op === 'read_owner_ceo') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: { conversationId: ownerConv } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return {
            entries: res.entries.length,
            messages: res.entries.filter(e => e.kind === 'message').length,
            deliveries: res.entries.reduce((n, e) => n + (e.deliveries?.length ?? 0), 0),
            replies: res.entries.filter(e => e.kind === 'roundReply').length,
          };
        }
        if (op === 'read_group0') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: { conversationId: 'group-0' } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return {
            entries: res.entries.length,
            messages: res.entries.filter(e => e.kind === 'message').length,
            deliveries: res.entries.reduce((n, e) => n + (e.deliveries?.length ?? 0), 0),
          };
        }
        if (op === 'read_whole_mailbox') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return {
            entries: res.entries.length,
            messages: res.entries.filter(e => e.kind === 'message').length,
            deliveries: res.entries.reduce((n, e) => n + (e.deliveries?.length ?? 0), 0),
            blindReplies: res.entries.filter(e => e.kind === 'blindReply').length,
          };
        }
        if (gap50Op) {
          // RAW's chat or RAW's whole mailbox, caught up from before the window to W, page by page.
          const scope = op === 'catchup_gap50_scoped' ? { conversationId: ownerConv } : {};
          const entries = [];
          let after = { commitSequence: gap50.after, atCommitEnd: true };
          for (let page = 0; ; page += 1) {
            const res = runPublicView(activeDb, activeCtx, {
              request: { protocolMajor: 1, method: 'conversation.subscribe', commandId: `r-${i}-${page}`, target: ceo, params: { ...scope, after } },
              caller: ownerCaller,
              trustedOwner: true,
            });
            entries.push(...res.entries);
            after = res.through;
            if (res.caughtUp) break;
          }
          if (after.commitSequence !== gap50.watermark || after.atCommitEnd !== true) {
            throw new Error(`Catch-up ended at ${JSON.stringify(after)}, not at W ${gap50.watermark}`);
          }
          return gap50View(entries);
        }
        if (op === 'catchup_cold_subscribe') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.subscribe', commandId: `r-${i}`, target: ceo, params: { conversationId: ownerConv, after: { commitSequence: 0, atCommitEnd: true } } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return {
            entries: res.entries.length,
            deliveries: res.entries.reduce((n, e) => n + (e.deliveries?.length ?? 0), 0),
          };
        }
        if (op === 'catchup_cold_inbox') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'inbox.subscribe', commandId: `r-${i}`, target: world, params: { afterSequence: 0 } },
            caller: ownerCaller,
            trustedOwner: true,
            after: 0,
          });
          return { items: res.items.length };
        }
        if (op === 'catchup_cold_activity') {
          // Only the first bounded batch from zero is timed; the whole catch-up is recorded once per process.
          const res = runActivityQuery(activeDb, activeCtx, activityRequest(`r-${i}`, fromStart));
          return { events: res.events.length, caughtUp: res.caughtUp, through: res.through };
        }
        if (op === 'activity_world') {
          const res = runActivityQuery(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'activity.query', commandId: `r-${i}`, target: world, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          const roleSnapshots = res.events.filter(e => e.kind === 'activity.roleSnapshot').length;
          return { roleSnapshots, events: res.events.length, complete: res.position.complete };
        }
        if (op === 'activity_ceo') {
          const res = runActivityQuery(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'activity.query', commandId: `r-${i}`, target: world, params: { roleId: rawId } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          const roleSnapshots = res.events.filter(e => e.kind === 'activity.roleSnapshot').length;
          return { roleSnapshots, events: res.events.length, complete: res.position.complete };
        }
        if (op === 'inbox_list') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'inbox.list', commandId: `r-${i}`, target: world, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { items: res.items.length, complete: res.position.complete };
        }
        if (op === 'system_messages') {
          const res = runPublicView(activeDb, activeCtx, {
            request: { protocolMajor: 1, method: 'system.messages', commandId: `r-${i}`, target: world, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { messages: res.messages.length, complete: res.position.complete };
        }
        throw new Error(`Unknown op: ${op}`);
      };

      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        const t0 = performance.now();
        const summary = runOnce(i);
        const t1 = performance.now();
        sampleMem();
        if (i >= warmup) {
          timings.push(t1 - t0);
          lastResultSummary = summary;
        }
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();

      if (collectStats) {
        const diagDb = new DatabaseSync(readPath, { readOnly: true });
        const qs = instrumentQueryStats(diagDb);
        try {
          const diagCtx = makeReadCtx(diagDb);
          qs.reset();
          runOnce(warmup + iters, diagCtx, diagDb);
          queryStats = qs.snapshot();
        } finally {
          try { qs.restore(); } catch { /* ignore */ }
          diagDb.close();
        }
      }
      if (op === 'catchup_cold_activity' && collectStats) {
        lastResultSummary = { ...lastResultSummary, fullCatchUp: catchUpActivity(db, ctx) };
      }
      db.close();
    }
  } finally {
    if (workDirToCleanup && existsSync(workDirToCleanup)) {
      rmSync(workDirToCleanup, { recursive: true, force: true });
    }
  }

  const dbPath = join(tierDir, 'world.sqlite');
  let dbBytes = meta.dbBytes;
  let walBytes = meta.walBytes;
  if (dbBytes === undefined && existsSync(dbPath)) {
    const dbRO = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const m = readDatabaseMetrics(dbRO, dbPath);
      dbBytes = m.dbBytes;
      walBytes = m.walBytes;
    } finally {
      dbRO.close();
    }
  }

  const subMetrics = {};
  const subMetricsRaw = {};
  for (const [k, vals] of Object.entries(subRaw)) {
    subMetrics[k] = percentiles(vals, { round: true });
    subMetricsRaw[k] = percentiles(vals, { round: false });
  }
  const writerSegments = writerMeasuredSamples.length ? aggregateWriterSamples(writerMeasuredSamples) : null;
  const ru = hotRu ?? process.resourceUsage();

  return {
    tier,
    op,
    cold,
    warmup,
    iters,
    counts: meta.counts,
    dbBytes: dbBytes ?? 0,
    walBytes: walBytes ?? 0,
    finalWatermark,
    timingMs: percentiles(timings, { round: true }),
    timingMsRaw: percentiles(timings, { round: false }),
    rawTimingsMs: timings.map(x => Number(x.toFixed(3))),
    rawTimingsMsRaw: [...timings],
    ...(Object.keys(subMetrics).length && { subMetrics, subMetricsRaw }),
    ...(writerSegments && { writerSegments }),
    ...(sendCommitSequences.length && { sendCommitSequences }),
    ...(queryStats && { queryStats }),
    ...(txQueryStats && { txQueryStats }),
    load: { before: loadBefore, after: loadAfter },
    resultSummary: lastResultSummary,
    memory: {
      maxRssKB: ru.maxRSS,
      maxRssMB: Number((ru.maxRSS / 1024).toFixed(2)),
      maxRssMBRaw: ru.maxRSS / 1024,
      peakSampledRssMB: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
      peakHeapUsedMB: Number((peakHeapUsed / (1024 * 1024)).toFixed(2)),
      peakHeapUsedMBRaw: peakHeapUsed / (1024 * 1024),
    },
  };
}

if (isMainModule(import.meta.url)) {
  const { options } = parseCliArgs(process.argv.slice(2));
  const repoRoot = options.repo ?? defaultRepoRoot();
  const artifactRoot = options.artifact ?? repoRoot;
  const dbDir = options['db-dir'] ?? (options['work-dir'] ? join(options['work-dir'], 'dbs') : null);
  const tier = options.tier;
  const op = options.op;
  if (!tier || !op || !dbDir) {
    console.error('Usage: node scripts/performance/3g/bench-worker.mjs --db-dir <dir> --tier <tier> --op <op> [--iters N] [--warmup W] [--cold] [--work-dir <dir>] [--repo <path>] [--artifact <path>]');
    process.exit(2);
  }
  const res = await runBenchWorker({
    repoRoot,
    artifactRoot,
    dbDir,
    workDir: options['work-dir'],
    tier,
    op,
    cold: options.cold === true || options.cold === 'true',
    ...(options.iters !== undefined && { iters: Number(options.iters) }),
    ...(options.warmup !== undefined && { warmup: Number(options.warmup) }),
    ...(options['timeout-ms'] !== undefined && { timeoutMs: Number(options['timeout-ms']) }),
    collectStats: options['no-query-stats'] !== true,
  });
  console.log(JSON.stringify(res));
}
