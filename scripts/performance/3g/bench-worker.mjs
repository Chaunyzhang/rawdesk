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
  parseCliArgs,
  percentiles,
  readDatabaseMetrics,
  resolvePresetsDir,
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
    const bizRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.business' ORDER BY id LIMIT 1").get();
    if (!bizRow) throw new Error('Missing organization.business row');
    const businessId = String(bizRow.id);
    const roles = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='organization.role'").all();
    const roleByKey = key => {
      for (const r of roles) {
        const val = JSON.parse(String(r.value_json));
        const orgKey = val?.organization?.values?.presetRoleKey;
        const displayName = val?.organization?.values?.displayName ?? val?.displayName;
        if (r.id === key || orgKey === key || displayName?.toLowerCase() === key) return String(r.id);
      }
      throw new Error(`Missing role for preset key ${key}`);
    };
    return {
      businessId,
      bizScope: { scope: 'business', worldId: world.worldId, businessId },
      rawId: roleByKey('raw'),
      leaderId: roleByKey('leader'),
    };
  }

  const mods = await loadEngineModules(artifactRoot);
  const presetsDir = resolvePresetsDir(artifactRoot, repoRoot);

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
            for (const row of changes.rows ?? []) {
              const { ref, next } = row;
              if (ref.domain === 'conversations.message') {
                const mail = next.value;
                const localRecipient = mail.recipients.find(r =>
                  r.worldId === world.worldId && r.deviceId === world.deviceId && r.instanceId === world.instanceId,
                );
                const role = mail.sender.kind === 'role' && mail.sender.worldId === world.worldId
                  ? { ...world, roleId: mail.sender.subjectId }
                  : localRecipient;
                if (role) {
                  const ownerScope = mail.scope
                    ? { scope: mail.scope, worldId: mail.worldId ?? world.worldId, ...(mail.businessId && { businessId: mail.businessId }) }
                    : mail.businessId
                      ? { businessId: mail.businessId }
                      : mods.assignmentCommands.workScope(tx, {}, localRecipient ?? role);
                  const ctxRef = { domain: 'execution.mailContext', id: ref.id };
                  if (!tx.readRow(ctxRef)) {
                    mods.wakeMod.put(tx, ctxRef, { occurredAtMs: Date.now(), ...ownerScope, role });
                  }
                }
                const cmdKey = { domain: 'execution.mailCommand', id: mail.commandId };
                const prior = tx.readRow(cmdKey)?.value.messageIds;
                mods.wakeMod.put(tx, cmdKey, { messageIds: [...(prior ?? []), mail.messageId] });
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

  const timings = [];
  const subRaw = {};
  const writerMeasuredSamples = [];
  const sendCommitSequences = [];
  let lastResultSummary = {};
  let queryStats = null;
  let hotRu = null;
  let loadBefore = null;
  let loadAfter = null;
  let workDirToCleanup;

  try {
    if (op === 'wake') {
      const { workDir, workRoot, workDb } = makeWorkCopy();
      workDirToCleanup = workDir;
      const db = mods.worldDb.openWorldDatabase({ path: workDb, world });
      const { bizScope, rawId } = resolveOrgIds(db);
      const writerInst = instrumentWriterDatabase(db);
      const createWakeWiring = () => {
        const baseWriter = mods.writerMod.worldTransactions(db, world, mods.sessionCaller.checkSessionWrite);
        const colPort = createCollectionCommit(db, baseWriter);
        const mailHandlerFor = mods.serverMod.mailHandlers(presetsDir, world);
        const sendHandler = mods.interveneMod.interventionMailHandler(mailHandlerFor('conversation.send'));
        return { baseWriter, colPort, sendHandler };
      };
      let wiring = createWakeWiring();
      const budget = mods.roundConfig.budgetFor();
      const startOptions = {
        endpoint: { instanceId: instance.instanceId, instanceRoot: workRoot },
        instance,
        launch: 'bench-launch',
        buildId: 'bench-build',
        presets: presetsDir,
        build: { buildId: 'bench-build', artifactDigest: 'a'.repeat(64) },
        previous: [],
      };
      let seqId = 0;
      const tx_conversation_send = [];
      const tx_recover_wake = [];
      const tx_execution_prepare = [];
      const tx_session_issue = [];
      const tx_driver_consumed = [];
      const tx_driver_terminal = [];

      const writeTx = (method, fn) => {
        seqId += 1;
        const commandId = `bench-w-${seqId}`;
        let out;
        const rcpt = wiring.colPort.commit({ protocolMajor: 1, method, commandId, target: world, params: {} }, ownerCaller, tx => {
          out = fn(tx);
          return { commandId, commitSequence: tx.commitSequence, status: 'applied', result: {} };
        });
        if ('error' in rcpt) throw new Error(`Tx ${method} failed: ${JSON.stringify(rcpt.error)}`);
        return out;
      };

      const ceo = roleAddr(rawId);

      const executeWakeIteration = async (i, recordMetrics) => {
        const msgId = `bench-wake-msg-${i}`;
        const sendWrapper = fn => (recordMetrics
          ? writerInst.runTransaction('conversation.send', fn, () => mods.worldDb.watermark(db))
          : fn());
        const tSend0 = performance.now();
        const sendRcpt = sendWrapper(() => mods.executeMod.execute(wiring.colPort, {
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
        }, ownerCaller, wiring.sendHandler));
        const tSend1 = performance.now();
        if ('error' in sendRcpt) throw new Error(`send failed: ${JSON.stringify(sendRcpt.error)}`);

        const tStart = performance.now();
        const tr0 = performance.now();
        const wakeWork = mods.triggersMod.recoverWakeWork(db, Date.now());
        const tr1 = performance.now();
        if (!wakeWork.mail.some(r => r.roleId === rawId)) {
          throw new Error(`Expected pending mail wakeup for ${rawId}`);
        }

        const peerRes = await mods.roundAdmission.drivePeerRound({ world, db, commit: (m, fn) => writeTx(m, fn) }, ceo);
        if (peerRes !== 'local') throw new Error(`Expected local seat, got ${peerRes}`);

        const execWrapper = (txOp, fn) => (recordMetrics
          ? writerInst.runTransaction(txOp, fn, () => mods.worldDb.watermark(db))
          : fn());

        const tp0 = performance.now();
        const prepared = execWrapper('execution.prepare', () => writeTx('execution.prepare', tx => {
          const withinWriter = (_m, decide) => decide(tx);
          const plan = mods.prepareRoundMod.prepareRound(
            { options: startOptions, world, db, commit: withinWriter, idle: new Map(), prepareWake: mods.wakeMod.prepareMailWake },
            ceo,
          );
          if (!plan) throw new Error('prepareRound returned undefined');
          const link = { local: instance, peer: instance, engineLaunchId: startOptions.launch, connectionGeneration: (plan.reuse?.generation ?? 0) + 1 };
          const dispatch = mods.dispatchMod.prepareDispatch(tx, plan.intent, link, startOptions.buildId);
          return dispatch && { ...plan, link, dispatch };
        }));
        const tp1 = performance.now();

        const { intent, dispatch, link } = prepared;
        const round = intent.round;
        const ts0 = performance.now();
        execWrapper('session.issue', () => writeTx('session.issue', tx => {
          const issued = mods.sessionCaller.issueSessionToken({
            role: ceo,
            execution: intent.execution,
            ...prepared.scope,
            occupancyGeneration: round.occupancyGeneration,
            sessionId: round.sessionId,
            tree: intent.tree,
          });
          tx.apply(issued.changes);
          return issued.secret;
        }));
        const ts1 = performance.now();
        const tEnd = performance.now();

        const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: link.connectionGeneration };
        writeTx('execution.openRound', tx => {
          mods.dispatchMod.consumeOpenPermit(tx, budget, dispatch.frame.permit);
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
            db,
            tx,
            budget,
            link,
            intent.tree,
            buildRoundOpenedV2Report({ dispatch, intent, startOptions, instance, target, round }),
            Date.now(),
          );
        });

        const tc0 = performance.now();
        execWrapper('driver.consumed', () => writeTx('execution.report', tx => {
          mods.interveneMod.ingestInterventionReport(db, tx, budget, link, intent.tree, {
            kind: 'driver.consumed',
            header: { ...dispatch.challenge.header, requestId: `echo/${round.attemptId}` },
            target,
            messageIds: intent.messageIds,
            vendorRequestId: `vr/${round.attemptId}`,
            evidenceRef: `ev/${round.attemptId}`,
          }, Date.now());
        }));
        const tc1 = performance.now();

        const tt0 = performance.now();
        execWrapper('driver.terminal', () => writeTx('execution.report', tx => {
          mods.interveneMod.ingestInterventionReport(db, tx, budget, link, intent.tree, {
            kind: 'driver.terminal',
            header: { ...dispatch.challenge.header, requestId: `term/${round.attemptId}` },
            target,
            state: 'completed',
            sourceRef: `src/${round.attemptId}`,
            finalText: `Bench reply ${i}`,
          }, Date.now());
        }));
        const tt1 = performance.now();

        if (recordMetrics) {
          timings.push(tEnd - tStart);
          tx_conversation_send.push(tSend1 - tSend0);
          sendCommitSequences.push(Number(sendRcpt.commitSequence));
          tx_recover_wake.push(tr1 - tr0);
          tx_execution_prepare.push(tp1 - tp0);
          tx_session_issue.push(ts1 - ts0);
          tx_driver_consumed.push(tc1 - tc0);
          tx_driver_terminal.push(tt1 - tt0);
          lastResultSummary = { pickedMessageCount: intent.messageIds.length };
        }
      };

      loadBefore = captureLoadSnapshot();
      for (let i = 0; i < warmup + iters; i += 1) {
        const recordMetrics = i >= warmup;
        await executeWakeIteration(i, recordMetrics);
        sampleMem();
      }
      loadAfter = captureLoadSnapshot();
      hotRu = process.resourceUsage();

      subRaw.tx_conversation_send = tx_conversation_send;
      subRaw.tx_recoverWakeWork = tx_recover_wake;
      subRaw.tx_execution_prepare = tx_execution_prepare;
      subRaw.tx_session_issue = tx_session_issue;
      subRaw.tx_driver_consumed = tx_driver_consumed;
      subRaw.tx_driver_terminal = tx_driver_terminal;
      writerMeasuredSamples.push(...writerInst.samples());
      writerInst.restore();

      const meanMs = timings.reduce((a, b) => a + b, 0) / Math.max(1, timings.length);
      if (collectStats) {
        const diagBudgetMs = timeoutMs / 4;
        if (meanMs > diagBudgetMs) {
          queryStats = {
            skipped: true,
            reason: `mean iteration ${round3(meanMs)}ms exceeded diagnostic pass guard ${round3(diagBudgetMs)}ms (timeoutMs=${timeoutMs})`,
          };
        } else {
          const qs = instrumentQueryStats(db);
          wiring = createWakeWiring();
          qs.reset();
          await executeWakeIteration(warmup + iters, false);
          queryStats = qs.snapshot();
          qs.restore();
        }
      }
      db.close();
    } else if (op.startsWith('subscribe_push_')) {
      const { workDir, workDb } = makeWorkCopy();
      workDirToCleanup = workDir;
      const writeDb = mods.worldDb.openWorldDatabase({ path: workDb, world });
      const readDb = new DatabaseSync(workDb, { readOnly: true });
      const writerInst = instrumentWriterDatabase(writeDb);

      const createPushWiring = () => {
        const baseWriter = mods.writerMod.worldTransactions(writeDb, world, mods.sessionCaller.checkSessionWrite);
        const colPort = createCollectionCommit(writeDb, baseWriter);
        const mailHandlerFor = mods.serverMod.mailHandlers(presetsDir, world);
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
        ? { afterSequence: after }
        : { conversationId: `owner/${rawId}`, afterSequence: after });

      const tx_conversation_send = [];
      let emptyPacketCount = 0;
      let nonEmptyPacketCount = 0;
      let totalMessagesReceived = 0;
      let totalDeliveriesReceived = 0;

      const executePushIteration = (i, recordMetrics) => {
        const prevWatermark = mods.worldDb.watermark(readDb);
        const sendWrapper = fn => (recordMetrics
          ? writerInst.runTransaction('conversation.send', fn, () => mods.worldDb.watermark(writeDb))
          : fn());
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
          after: prevWatermark,
        };
        const t0 = performance.now();
        const res = runPublicView(readDb, wiring.readCtx, query);
        const t1 = performance.now();
        if (recordMetrics) {
          timings.push(t1 - t0);
          tx_conversation_send.push(tSend1 - tSend0);
          sendCommitSequences.push(Number(rcpt.commitSequence));
          const msgCount = res.messages.length;
          const delivCount = res.deliveries.length;
          totalMessagesReceived += msgCount;
          totalDeliveriesReceived += delivCount;
          if (msgCount === 0 && delivCount === 0 && (res.replies?.length ?? 0) === 0) {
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
            messages: msgCount,
            deliveries: delivCount,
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

      const meanMs = timings.reduce((a, b) => a + b, 0) / Math.max(1, timings.length);
      if (collectStats) {
        const diagBudgetMs = timeoutMs / 4;
        if (meanMs > diagBudgetMs) {
          queryStats = {
            skipped: true,
            reason: `mean iteration ${round3(meanMs)}ms exceeded diagnostic pass guard ${round3(diagBudgetMs)}ms (timeoutMs=${timeoutMs})`,
          };
        } else {
          const qsRead = instrumentQueryStats(readDb);
          wiring = createPushWiring();
          qsRead.reset();
          executePushIteration(warmup + iters, false);
          queryStats = qsRead.snapshot();
          qsRead.restore();
        }
      }
      readDb.close();
      writeDb.close();
    } else {
      const db = new DatabaseSync(join(tierDir, 'world.sqlite'), { readOnly: true });
      const ctx = makeReadCtx(db);
      const { rawId } = resolveOrgIds(db);
      const ceo = roleAddr(rawId);
      const ownerConv = `owner/${rawId}`;
      const gap50Row = db.prepare("SELECT commit_sequence AS seq FROM current_rows WHERE domain='conversations.message' ORDER BY commit_sequence DESC LIMIT 1 OFFSET 50").get();
      const gap50After = gap50Row ? Math.max(0, Number(gap50Row.seq) - 1) : Math.max(0, finalWatermark - 50);

      const runOnce = (i, activeCtx = ctx) => {
        if (op === 'read_owner_ceo') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: { conversationId: ownerConv } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { messages: res.messages.length, deliveries: res.deliveries.length, replies: res.replies?.length ?? 0 };
        }
        if (op === 'read_group0') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: { conversationId: 'group-0' } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { messages: res.messages.length, deliveries: res.deliveries.length };
        }
        if (op === 'read_whole_mailbox') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.read', commandId: `r-${i}`, target: ceo, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { messages: res.messages.length, deliveries: res.deliveries.length, blindReplies: res.blindReplies?.length ?? 0 };
        }
        if (op === 'catchup_gap50_scoped') {
          const after = gap50After;
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.subscribe', commandId: `r-${i}`, target: ceo, params: { conversationId: ownerConv, afterSequence: after } },
            caller: ownerCaller,
            trustedOwner: true,
            after,
          });
          return { after, messages: res.messages.length, deliveries: res.deliveries.length };
        }
        if (op === 'catchup_gap50_whole') {
          const after = gap50After;
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.subscribe', commandId: `r-${i}`, target: ceo, params: { afterSequence: after } },
            caller: ownerCaller,
            trustedOwner: true,
            after,
          });
          return { after, messages: res.messages.length, deliveries: res.deliveries.length };
        }
        if (op === 'catchup_cold_subscribe') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'conversation.subscribe', commandId: `r-${i}`, target: ceo, params: { conversationId: ownerConv, afterSequence: 0 } },
            caller: ownerCaller,
            trustedOwner: true,
            after: 0,
          });
          return { messages: res.messages.length, deliveries: res.deliveries.length };
        }
        if (op === 'catchup_cold_inbox') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'inbox.subscribe', commandId: `r-${i}`, target: world, params: { afterSequence: 0 } },
            caller: ownerCaller,
            trustedOwner: true,
            after: 0,
          });
          return { items: res.items.length };
        }
        if (op === 'catchup_cold_activity') {
          const res = runActivityQuery(db, activeCtx, {
            request: { protocolMajor: 1, method: 'activity.subscribe', commandId: `r-${i}`, target: world, params: { afterSequence: 0 } },
            caller: ownerCaller,
            trustedOwner: true,
            after: 0,
          });
          return { events: res.events.length };
        }
        if (op === 'activity_world') {
          const res = runActivityQuery(db, activeCtx, {
            request: { protocolMajor: 1, method: 'activity.query', commandId: `r-${i}`, target: world, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          const roleSnapshots = res.events.filter(e => e.kind === 'activity.roleSnapshot').length;
          return { roleSnapshots, events: res.events.length, complete: res.position.complete };
        }
        if (op === 'activity_ceo') {
          const res = runActivityQuery(db, activeCtx, {
            request: { protocolMajor: 1, method: 'activity.query', commandId: `r-${i}`, target: world, params: { roleId: rawId } },
            caller: ownerCaller,
            trustedOwner: true,
          });
          const roleSnapshots = res.events.filter(e => e.kind === 'activity.roleSnapshot').length;
          return { roleSnapshots, events: res.events.length, complete: res.position.complete };
        }
        if (op === 'inbox_list') {
          const res = runPublicView(db, activeCtx, {
            request: { protocolMajor: 1, method: 'inbox.list', commandId: `r-${i}`, target: world, params: {} },
            caller: ownerCaller,
            trustedOwner: true,
          });
          return { items: res.items.length, complete: res.position.complete };
        }
        if (op === 'system_messages') {
          const res = runPublicView(db, activeCtx, {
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

      const meanMs = timings.reduce((a, b) => a + b, 0) / Math.max(1, timings.length);
      if (collectStats) {
        const diagBudgetMs = timeoutMs / 4;
        if (meanMs > diagBudgetMs) {
          queryStats = {
            skipped: true,
            reason: `mean iteration ${round3(meanMs)}ms exceeded diagnostic pass guard ${round3(diagBudgetMs)}ms (timeoutMs=${timeoutMs})`,
          };
        } else {
          const qs = instrumentQueryStats(db);
          const diagCtx = makeReadCtx(db);
          qs.reset();
          runOnce(warmup + iters, diagCtx);
          queryStats = qs.snapshot();
          qs.restore();
        }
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
