import { statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertAllowedPath,
  createBatchTransactionPort,
  defaultRepoRoot,
  deterministicUuids,
  loadEngineModules,
  readDatabaseMetrics,
  resolvePresetsDir,
  setupInstanceRoot,
} from './lib.mjs';

export function makeRng(seed = 123456789) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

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

export async function buildWorld({
  repoRoot = defaultRepoRoot(),
  artifactRoot = repoRoot,
  root,
  dbPath,
  rolesCount,
  messageCount,
  mode = 'fast',
  fixedNowMs = 1765000000000,
  uuidPrefix = '00000000-0000-4000-8000-',
  unreadTargetPosts = 5,
  inboxAskCount,
  blindReplyCount,
  batchRoundSize = 10,
  offlineBacklog = 0,
  skipPragmasRestore = false,
  verbose = false,
}) {
  assertAllowedPath(repoRoot, 'repoRoot');
  assertAllowedPath(artifactRoot, 'artifactRoot');
  assertAllowedPath(root, 'root');
  assertAllowedPath(dbPath, 'dbPath');

  const mods = await loadEngineModules(artifactRoot);
  const uuid = deterministicUuids(uuidPrefix);
  const now = () => fixedNowMs;
  const presetsDir = resolvePresetsDir(artifactRoot, repoRoot);
  const instance = { deviceId: 'local', instanceId: 'bench-inst' };
  const { office, repo, profile } = setupInstanceRoot(root, instance, {
    estimatedMicros: 0,
  });

  const ownerCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const createCmdId = 'cmd-world-create';
  const createCmd = {
    protocolMajor: 1,
    method: 'organization.create',
    commandId: createCmdId,
    target: instance,
    params: { presetId: 'default', workspace: office },
  };
  const world = mods.presetMod.worldAddressFor(createCmd, ownerCaller);

  const db = mods.worldDb.openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  if (mode === 'fast') {
    db.exec('PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-65536;');
  }

  const basePort = mode === 'fast'
    ? createBatchTransactionPort(db, world, mods.writerMod, mods.sessionCaller.checkSessionWrite, { now })
    : mods.writerMod.worldTransactions(db, world, mods.sessionCaller.checkSessionWrite, { now });

  // The engine's collection rechecks registered letters after each commit and deletes every letter whose last
  // dependency is released. Seeding runs the same deletion transaction after each round and after the tail.
  const letters = mods.finalCollection.letterCompletion(db, world);
  const completeLetters = () => {
    while (letters.queued()) letters.complete(basePort, ownerCaller);
  };

  const startOptions = {
    endpoint: { instanceId: instance.instanceId, instanceRoot: root },
    instance,
    launch: 'bench-launch',
    buildId: 'bench-build',
    presets: presetsDir,
    build: { buildId: 'bench-build', artifactDigest: 'a'.repeat(64) },
    previous: [],
  };

  const collectionPort = {
    commit(command, caller, run) {
      return basePort.commit(command, caller, tx => run({
        ...tx,
        apply(changes) {
          tx.apply(changes);
          if (changes.events?.length) {
            for (const event of changes.events) {
              mods.roundActivity.collectControlEvent(db, tx, event, caller, now());
            }
          }
          for (const row of changes.rows ?? []) {
            const { ref, next } = row;
            if (ref.domain === 'wakeups.mail' && next.value.status === 'pending' && typeof next.value.messageId === 'string') {
              const role = next.value.recipient;
              const id = next.value.messageId;
              if (!tx.readRow(mods.deliveryMod.roundDeliveryRef(id, role))) {
                const mail = tx.readRow({ domain: 'conversations.message', id })?.value;
                if (mail?.commitSequence === tx.commitSequence) {
                  tx.apply(mods.deliveryMod.recordDelivery(tx, mods.deliveryMod.queuedDelivery(mail, role)));
                }
              }
            }
          }
        },
      }));
    },
  };

  const mailHandlerFor = mods.serverMod.mailHandlers(presetsDir, world);
  const trustedOwner = caller => caller.principal === 'owner' && caller.sourceGeneration === 1;
  const groups = mods.groupCommands.groupHandlers({
    trustedOwner,
    readBlindReply: (...args) => mods.groupRead.readBlindReply(db, ...args),
    now,
  });
  const inbox = mods.inboxCommands.inboxHandlers({
    trustedOwner,
    canReadSource: (_tx, viewer, source) => mods.groupRead.canReadMailSource(db, viewer, source),
    now,
  });
  const accounts = mods.accountCommands.accountHandlers({
    agentLogin(tx, _agent, _prev, loginRef) {
      const account = loginRef ? tx.readRow({ domain: 'occupancy.account', id: loginRef })?.value : undefined;
      return account?.registration ? { registration: account.registration, accountRef: account.accountRef } : undefined;
    },
  });
  const ordinarySend = mods.interveneMod.interventionMailHandler(mailHandlerFor('conversation.send'));
  const groupPostSend = mods.interveneMod.interventionMailHandler(groups['conversation.send']);

  const handlers = {
    'organization.create': mailHandlerFor('organization.create'),
    'organization.update': mailHandlerFor('organization.update'),
    'occupancy.registerAccount': accounts['occupancy.registerAccount'],
    'occupancy.selectAgent': accounts['occupancy.selectAgent'],
    ...groups,
    ...inbox,
    'conversation.send': {
      ...ordinarySend,
      versionedRow: ordinarySend.versionedRow,
      decide(tx, wire, caller) {
        return (wire.params.kind === undefined ? ordinarySend : wire.params.kind === 'post' ? groupPostSend : groups['conversation.send']).decide(tx, wire, caller);
      },
    },
  };

  function runCmd(method, target, params, caller = ownerCaller, expectedVersion, commandId = uuid()) {
    const cmd = {
      protocolMajor: 1,
      method,
      commandId,
      target,
      params,
      ...(expectedVersion !== undefined && { expectedVersion }),
    };
    const receipt = mods.executeMod.execute(collectionPort, cmd, caller, handlers[method]);
    if ('error' in receipt) {
      throw new Error(`Command ${method} failed: ${JSON.stringify(receipt.error)}`);
    }
    return receipt;
  }

  let internalSeq = 0;
  function writeTx(method, fn) {
    const commandId = `tx-${++internalSeq}`;
    let res;
    const receipt = collectionPort.commit(
      { protocolMajor: 1, method, commandId, target: world, params: {} },
      ownerCaller,
      tx => {
        res = fn(tx);
        return { commandId, commitSequence: tx.commitSequence, status: 'applied', result: {} };
      },
    );
    if ('error' in receipt) throw new Error(`Tx ${method} failed: ${JSON.stringify(receipt.error)}`);
    return res;
  }

  // 1. Create world + preset roles
  const createReceipt = runCmd('organization.create', instance, { presetId: 'default', workspace: office }, ownerCaller, undefined, createCmdId);
  const createdRoles = createReceipt.result?.roles ?? [];
  const roleIdByName = displayName => {
    const matched = createdRoles.find(r => r.displayName === displayName);
    if (matched) return matched.address.roleId;
    const rows = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='organization.role'").all();
    for (const r of rows) {
      const val = JSON.parse(String(r.value_json));
      if ((val.organization?.values?.displayName ?? val.displayName) === displayName) return String(r.id);
    }
    throw new Error(`Missing created preset role: ${displayName}`);
  };
  const rawId = roleIdByName('RAW');
  const leaderId = roleIdByName('Leader');
  const pmId = roleIdByName('PM');
  const workerId = roleIdByName('Worker');
  const bizRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.business' ORDER BY id LIMIT 1").get();
  if (!bizRow) throw new Error('Missing created node');
  const scopeId = String(bizRow.id);

  const bizObj = writeTx('readBiz', tx => tx.readRow({ domain: 'organization.business', id: scopeId }));
  runCmd('organization.update', world, {
    subject: { kind: 'node', id: scopeId },
    changes: {
      roots: {
        preferredRoot: office,
        roots: [{ kind: 'folder', workspace: office }, { kind: 'repository', workspace: repo }],
      },
    },
  }, ownerCaller, bizObj.version);

  // 2. Add roles up to rolesCount
  const roleIds = [rawId, leaderId, pmId, workerId];
  const bizScope = { scope: 'node', worldId: world.worldId, scopeId };
  const worldScope = { scope: 'world', worldId: world.worldId };
  for (let i = 4; i < rolesCount; i += 1) {
    const id = `role-${String(i).padStart(3, '0')}`;
    roleIds.push(id);
    runCmd('organization.create', world, {
      kind: 'role',
      id,
      displayName: `Role ${i}`,
      executionScope: bizScope,
      responsibility: `Handle tasks for ${id}`,
    });
  }

  // 3. Register account and bind roles
  const regReceipt = runCmd('occupancy.registerAccount', world, {
    execution: instance,
    driverId: 'claude',
    configRef: 'official',
    authMode: 'subscription',
  });
  const accountRef = regReceipt.result.accountRef;
  const agent = { execution: instance, driverId: 'claude' };

  for (const rid of roleIds) {
    runCmd('occupancy.selectAgent', { ...world, roleId: rid }, {
      scope: bizScope,
      occupancyGeneration: 0,
      agent,
      loginRef: accountRef,
      model: profile.model,
    }, ownerCaller, 0);
  }
  runCmd('occupancy.selectAgent', { ...world, roleId: rawId }, {
    scope: worldScope,
    occupancyGeneration: 0,
    agent,
    loginRef: accountRef,
    model: profile.model,
  }, ownerCaller, 0);

  if (basePort.flush) basePort.flush();

  const roleAddr = rid => ({ ...world, roleId: rid });
  const roleAuthor = rid => ({ ...world, kind: 'role', subjectId: rid });
  const roleCaller = rid => ({ source: instance, principal: 'role', subjectId: rid, sourceGeneration: 1 });
  const ownerAuthor = { ...world, kind: 'owner', subjectId: 'owner' };

  const idleMap = new Map();
  const budget = mods.roundConfig.budgetFor();

  function completeRound(rid, messages, scope, workspace) {
    const role = roleAddr(rid);
    const msgs = messages;
    if (mode === 'real') {
      const prepared = writeTx('execution.prepare', tx => {
        const withinWriter = (_m, decide) => decide(tx);
        const plan = mods.prepareRoundMod.prepareRound(
          { options: startOptions, world, db, commit: withinWriter, idle: idleMap, prepareWake: mods.wakeMod.prepareMailWake },
          role,
        );
        if (!plan) throw new Error(`prepareRound returned undefined for ${rid}`);
        const link = { local: instance, peer: instance, engineLaunchId: startOptions.launch, connectionGeneration: (plan.reuse?.generation ?? 0) + 1 };
        const dispatch = mods.dispatchMod.prepareDispatch(tx, plan.intent, link, startOptions.buildId);
        return dispatch && { ...plan, link, dispatch };
      });
      const { intent, dispatch, link, reuse, systemPrompt, configuration } = prepared;
      const round = intent.round;
      const secret = reuse?.cliSecret ?? writeTx('session.issue', tx => {
        const issued = mods.sessionCaller.issueSessionToken({
          role, execution: intent.execution, ...prepared.scope,
          occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId, tree: intent.tree,
        });
        tx.apply(issued.changes);
        return issued.secret;
      });
      idleMap.set(rid, {
        tree: intent.tree, generation: link.connectionGeneration, proxyHeader: dispatch.challenge.header,
        configuration, systemPrompt, through: 0, cliSecret: secret, occupancyGeneration: round.occupancyGeneration,
      });
      const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: link.connectionGeneration };
      writeTx('execution.openAndConsume', tx => {
        mods.dispatchMod.consumeOpenPermit(tx, budget, dispatch.frame.permit);
        mods.dispatchMod.confirmTree(tx, round.attemptId, link, {
          kind: 'tree.identity', tree: intent.tree, header: { ...dispatch.challenge.header, sender: instance, receiver: instance },
          challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
          fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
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
          now(),
        );
        mods.interveneMod.ingestInterventionReport(db, tx, budget, link, intent.tree, {
          kind: 'driver.consumed',
          header: { ...dispatch.challenge.header, requestId: `echo/${round.attemptId}` },
          target,
          messageIds: intent.messageIds,
          vendorRequestId: `vr/${round.attemptId}`,
          evidenceRef: `ev/${round.attemptId}`,
        }, now());
      });
      writeTx('execution.terminal', tx => {
        mods.interveneMod.ingestInterventionReport(db, tx, budget, link, intent.tree, {
          kind: 'driver.terminal',
          header: { ...dispatch.challenge.header, requestId: `term/${round.attemptId}` },
          target,
          state: 'completed',
          sourceRef: `src/${round.attemptId}`,
          finalText: `Completed round for ${msgs[0].messageId}`,
        }, now());
      });
      completeLetters();
      return;
    }

    // Fast path: reproduces equivalent DB mutations in batched transactions
    const first = msgs.find(m => m.messageId !== 'msg-reveal-0') ?? msgs[0];
    const prepared = writeTx('execution.prepare', tx => {
      const withinWriter = (_m, decide) => decide(tx);
      const currentId = tx.readRow({ domain: 'occupancy.current', id: rid })?.value.attemptId;
      const selection0 = { scope, workspace };
      const source = { selected: selection0, prior: undefined, currentId, wait: undefined, trigger: undefined };
      const input = mods.roundPrep.prepareLocalInput(
        { options: startOptions, world, db, commit: withinWriter, idle: idleMap, prepareWake: mods.wakeMod.prepareMailWake },
        tx, role, source, undefined,
      );
      if (!input) throw new Error(`prepareLocalInput returned undefined for ${rid}`);
      const { request } = input;
      const { round, tree, estimate } = request;
      const binding = mods.attemptMod.bind(tx, round);
      const { execution } = binding;
      const currentRef = { domain: 'occupancy.current', id: rid };
      const current = tx.readRow(currentRef);
      const { scope: _ok, worldId: _w, scopeId: _b, ...holder } = current.value;
      const value = {
        ...holder, ...scope, grantVersion: 0,
        ...(request.roleInput && { relationVersion: request.roleInput.relationVersion, settingsVersion: request.roleInput.settingsVersion }),
      };
      const admission = {
        world: tx.world,
        commitSequence: tx.commitSequence,
        findReceipt: key => tx.findReceipt(key),
        readRow: ref => (ref.domain === currentRef.domain && ref.id === currentRef.id ? { version: current.version, value } : tx.readRow(ref)),
      };
      const decision = mods.assignmentCommands.admitWorkRound(admission, budget, round, estimate);
      if ('paused' in decision || !decision.admitted) throw new Error(`admitWorkRound failed for ${rid}`);
      tx.apply(decision.changes);
      if (request.roleInput) tx.apply(mods.appliedSettingsMod.submitSettings(tx, round, request.roleInput));
      const intent = {
        round, tree, execution, workspace, scope,
        ...(request.roleInput && { roleInput: request.roleInput }),
        ...(request.launchProfile && { launchProfile: request.launchProfile }),
        causeId: first.messageId, commandId: first.commandId, conversationId: first.conversationId,
        credentials: [], intentId: estimate.intentId, messageIds: msgs.map(m => m.messageId),
      };
      mods.wakeMod.put(tx, mods.wakeMod.intentRef(round.attemptId), intent);
      tx.apply({
        outbox: [{
          actionId: JSON.stringify(['execution.openRound', round.attemptId]),
          kind: 'execution.openRound',
          commandId: first.commandId,
          payload: { attemptId: round.attemptId, launchId: tree.launchId },
        }],
      });
      for (const m of msgs) {
        mods.wakeMod.put(tx, mods.wakeMod.inputRef(mods.wakeMod.deliveryRef(m.messageId, rid)), { attemptId: round.attemptId });
      }
      const marker = tx.readRow(mods.mailMod.mailWakeupRef(role));
      if (marker) mods.wakeMod.put(tx, mods.mailMod.mailWakeupRef(role), { ...marker.value, status: 'inRound' });
      const plan = input.finish(intent);
      const link = { local: instance, peer: instance, engineLaunchId: startOptions.launch, connectionGeneration: (plan.reuse?.generation ?? 0) + 1 };
      const dispatch = mods.dispatchMod.prepareDispatch(tx, plan.intent, link, startOptions.buildId);
      return { ...plan, link, dispatch };
    });
    const { intent, dispatch, link, reuse, systemPrompt, configuration } = prepared;
    const round = intent.round;
    const secret = reuse?.cliSecret ?? writeTx('session.issue', tx => {
      const issued = mods.sessionCaller.issueSessionToken({
        role, execution: intent.execution, ...prepared.scope,
        occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId, tree: intent.tree,
      });
      tx.apply(issued.changes);
      return issued.secret;
    });
    idleMap.set(rid, {
      tree: intent.tree, generation: link.connectionGeneration, proxyHeader: dispatch.challenge.header,
      configuration, systemPrompt, through: 0, cliSecret: secret, occupancyGeneration: round.occupancyGeneration,
    });
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: link.connectionGeneration };
    writeTx('execution.openAndConsume', tx => {
      mods.dispatchMod.consumeOpenPermit(tx, budget, dispatch.frame.permit);
      mods.dispatchMod.confirmTree(tx, round.attemptId, link, {
        kind: 'tree.identity', tree: intent.tree, header: { ...dispatch.challenge.header, sender: instance, receiver: instance },
        challenge: dispatch.challenge.challenge, bootId: 'boot', executableDigest: 'a'.repeat(64),
        fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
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
        now(),
      );
      mods.interveneMod.ingestInterventionReport(db, tx, budget, link, intent.tree, {
        kind: 'driver.consumed',
        header: { ...dispatch.challenge.header, requestId: `echo/${round.attemptId}` },
        target,
        messageIds: intent.messageIds,
        vendorRequestId: `vr/${round.attemptId}`,
        evidenceRef: `ev/${round.attemptId}`,
      }, now());
    });
    writeTx('execution.terminal', tx => {
      const header = { ...dispatch.challenge.header, requestId: `term/${round.attemptId}` };
      const sourceRef = `src/${round.attemptId}`;
      const report = {
        kind: 'driver.terminal', header, target, state: 'completed', sourceRef,
        finalText: `Completed round for ${msgs[0].messageId}`,
      };
      const attempt = tx.readRow(mods.wakeMod.attemptRef(round.attemptId)).value;
      tx.apply(mods.admitRound.settleRound(tx, budget, dispatch.frame.permit.consumptionId, report));
      const { header: _h, ...wireFact } = report;
      const sourceIdRes = JSON.stringify([round.attemptId, 'result', sourceRef, null]);
      const scopeOwner = scope.scope === 'node'
        ? { scope: 'node', worldId: world.worldId, scopeId: scope.scopeId }
        : { scope: 'world', worldId: world.worldId };
      const sourceRes = {
        ...scopeOwner, sourceId: sourceIdRes, originalRef: sourceRef, commandId: intent.commandId, causeId: intent.causeId,
        holder: attempt.binding.execution, round, settingsVersion: attempt.binding.settingsVersion,
      };
      mods.wakeMod.put(tx, { domain: 'execution.finalEvidence', id: sourceIdRes }, {
        ...sourceRes, kind: 'result', body: JSON.stringify(wireFact),
        ...scopeOwner,
        conversationId: intent.conversationId, occurredAtMs: now(),
      });
      mods.wakeMod.put(tx, { domain: 'memory.roundSource', id: sourceIdRes }, sourceRes);
      const sourceIdReply = JSON.stringify([round.attemptId, 'reply', sourceRef, null]);
      const sourceReply = {
        ...scopeOwner, sourceId: sourceIdReply, originalRef: sourceRef, commandId: intent.commandId, causeId: intent.causeId,
        holder: attempt.binding.execution, round, settingsVersion: attempt.binding.settingsVersion,
      };
      mods.wakeMod.put(tx, { domain: 'execution.finalEvidence', id: sourceIdReply }, {
        ...sourceReply, kind: 'reply', body: report.finalText,
        ...scopeOwner,
        replyTo: { holder: instance, sourceId: intent.causeId },
        conversationId: `owner/${rid}`, occurredAtMs: now(),
      });
      const marker = tx.readRow(mods.mailMod.mailWakeupRef(role));
      if (marker && marker.value.status !== 'idle') {
        mods.wakeMod.put(tx, mods.mailMod.mailWakeupRef(role), { ...marker.value, status: 'idle' });
      }
      mods.wakeMod.put(tx, { domain: 'execution.report', id: JSON.stringify([round.attemptId, header.requestId]) }, {
        fact: wireFact, header, occurredAtMs: now(), commitSequence: tx.commitSequence,
      });
    });
    completeLetters();
  }

  // Open groups
  const coreMembers = roleIds.slice(0, Math.min(5, roleIds.length));
  runCmd('conversation.open', world, {
    conversationId: 'group-0',
    members: [ownerAuthor, ...coreMembers.map(roleAuthor)],
  });
  const extraGroups = [];
  if (rolesCount > 5) {
    for (let i = 5; i < rolesCount; i += 5) {
      const slice = roleIds.slice(i, Math.min(i + 5, rolesCount));
      const gid = `group-${Math.floor(i / 5)}`;
      extraGroups.push({ gid, members: slice });
      runCmd('conversation.open', world, {
        conversationId: gid,
        members: [ownerAuthor, ...slice.map(roleAuthor)],
      });
    }
  }
  runCmd('conversation.open', world, {
    conversationId: 'blind-0',
    members: coreMembers.map(roleAuthor),
    collector: roleAuthor(rawId),
  });

  const pendingByRoleAndWs = new Map();
  const scopeOfMsg = msg => (msg.scope === 'world' ? { scope: 'world', worldId: world.worldId } : bizScope);
  const scopeKeyOf = s => (s.scope === 'world' ? 'world' : `node:${s.scopeId}`);
  const trackDelivery = (rid, msg, wsObj) => {
    const scope = scopeOfMsg(msg);
    const key = `${rid}|${wsObj.rootId}|${scopeKeyOf(scope)}`;
    let bucket = pendingByRoleAndWs.get(key);
    if (!bucket) {
      bucket = { rid, wsObj, scope, msgs: [] };
      pendingByRoleAndWs.set(key, bucket);
    }
    bucket.msgs.push(msg);
  };

  const totalBlind = blindReplyCount ?? Math.max(1, Math.round(messageCount * 0.01));
  const totalAsk = inboxAskCount ?? (messageCount >= 10000 ? Math.round(messageCount * 0.01) : messageCount >= 1000 ? 120 : Math.max(1, Math.round(messageCount * 0.10)));
  const totalAskReplies = Math.floor(totalAsk * 0.8);
  const askMessageCount = totalAsk + totalAskReplies;
  const ceoDirectCount = Math.max(4, Math.round(messageCount * 0.10));
  const ceoPeerCount = Math.max(2, Math.round(messageCount * 0.05));
  const group0Count = Math.max(unreadTargetPosts + 2, Math.round(messageCount * 0.10));
  const revealCount = 1;
  const otherCount = Math.max(0, messageCount - ceoDirectCount - ceoPeerCount - group0Count - askMessageCount - revealCount);

  const rng = makeRng(42);
  let sentCount = 0;
  let flushOpCount = 0;
  let lastLoggedSent = 0;

  function flushRoleBatch(rid, wsObj, force = false) {
    const matching = [...pendingByRoleAndWs.values()]
      .filter(b => b.rid === rid && b.wsObj.rootId === wsObj.rootId && b.msgs.length > 0)
      .sort((a, b) => a.msgs[0].commitSequence - b.msgs[0].commitSequence);
    const ready = force ? matching : matching.filter(b => b.msgs.length >= batchRoundSize);
    for (const b of ready) completeRound(rid, b.msgs.splice(0, b.msgs.length), b.scope, b.wsObj);
  }

  for (let i = 0; i < totalBlind; i += 1) {
    const authorRid = coreMembers[(i % Math.max(1, coreMembers.length - 1)) + 1] ?? coreMembers[0];
    runCmd('conversation.send', world, {
      kind: 'blindReply',
      conversationId: 'blind-0',
      replyId: `blind-${i}`,
      body: `Blind evaluation ${i}`,
      sourceRefs: [],
    }, roleCaller(authorRid));
  }
  runCmd('conversation.send', world, {
    kind: 'reveal',
    conversationId: 'blind-0',
    replyId: 'blind-0',
    memberVersion: 1,
    messageId: 'msg-reveal-0',
    recipients: [roleAddr(leaderId)],
  }, roleCaller(rawId));
  {
    const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id: 'msg-reveal-0' }).value);
    trackDelivery(leaderId, msg, office);
    flushRoleBatch(leaderId, office);
  }
  sentCount += 1;

  const consumedGroup0 = Math.max(0, group0Count - unreadTargetPosts);
  let askDone = 0;
  let ceoDirectDone = 0;
  let ceoPeerDone = 0;
  let group0Done = 0;
  let otherDone = 0;

  function maybeCheckpoint() {
    flushOpCount += 1;
    if (mode === 'fast' && flushOpCount % 2000 === 0) {
      if (basePort.flush) basePort.flush();
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run();
    } else if (basePort.flush && flushOpCount % 500 === 0) {
      basePort.flush();
    }
  }

  while (askDone < totalAsk || ceoDirectDone < ceoDirectCount || ceoPeerDone < ceoPeerCount || group0Done < consumedGroup0 || otherDone < otherCount) {
    const candidates = [];
    if (askDone < totalAsk) candidates.push({ k: 'ask', ratio: askDone / totalAsk });
    if (ceoDirectDone < ceoDirectCount) candidates.push({ k: 'ceoDirect', ratio: ceoDirectDone / ceoDirectCount });
    if (ceoPeerDone < ceoPeerCount) candidates.push({ k: 'ceoPeer', ratio: ceoPeerDone / ceoPeerCount });
    if (group0Done < consumedGroup0) candidates.push({ k: 'group0', ratio: group0Done / consumedGroup0 });
    if (otherDone < otherCount) candidates.push({ k: 'other', ratio: otherDone / otherCount });
    candidates.sort((a, b) => a.ratio - b.ratio);
    const kind = candidates[0].k;

    if (kind === 'ask') {
      const i = askDone;
      askDone += 1;
      const rid = i % 3 === 0 ? rawId : roleIds[i % roleIds.length];
      const itemId = `ask-${i}`;
      const msgId = `msg-ask-${i}`;
      const convId = `owner/${rid}`;
      runCmd('inbox.ask', roleAddr(rid), {
        itemId,
        conversationId: convId,
        messageId: msgId,
        body: `Please review item ${i}`,
        recipient: ownerAuthor,
      }, roleCaller(rid));
      sentCount += 1;
      maybeCheckpoint();
      if (i < totalAskReplies) {
        const replyMsgId = `msg-ask-reply-${i}`;
        runCmd('inbox.reply', world, {
          kind: 'answer',
          itemId,
          messageId: replyMsgId,
          causeKind: 'message',
          causeId: msgId,
          body: `Approved ${i}`,
        }, ownerCaller, 1);
        sentCount += 1;
        const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id: replyMsgId }).value);
        trackDelivery(rid, msg, office);
        flushRoleBatch(rid, office);
        maybeCheckpoint();
      }
    } else if (kind === 'ceoDirect') {
      const i = ceoDirectDone;
      ceoDirectDone += 1;
      const id = `msg-oceo-${i}`;
      runCmd('conversation.send', world, {
        ...bizScope,
        workspace: office,
        recipients: [roleAddr(rawId)],
        mentions: [roleAddr(rawId)],
        messageId: id,
        conversationId: `owner/${rawId}`,
        body: `Owner to CEO message #${i}`,
      }, ownerCaller);
      sentCount += 1;
      const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
      trackDelivery(rawId, msg, office);
      flushRoleBatch(rawId, office);
      maybeCheckpoint();
    } else if (kind === 'ceoPeer') {
      const i = ceoPeerDone;
      ceoPeerDone += 1;
      const fromCeo = i % 2 === 0;
      const sender = fromCeo ? rawId : leaderId;
      const recipient = fromCeo ? leaderId : rawId;
      const id = `msg-peer-${i}`;
      runCmd('conversation.send', world, {
        ...bizScope,
        workspace: office,
        recipients: [roleAddr(recipient)],
        mentions: [roleAddr(recipient)],
        messageId: id,
        body: `Peer message #${i}`,
      }, roleCaller(sender));
      sentCount += 1;
      const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
      trackDelivery(recipient, msg, office);
      flushRoleBatch(recipient, office);
      maybeCheckpoint();
    } else if (kind === 'group0') {
      const i = group0Done;
      group0Done += 1;
      const sender = coreMembers[i % coreMembers.length];
      const others = coreMembers.filter(r => r !== sender);
      const id = `msg-g0-${i}`;
      runCmd('conversation.send', world, {
        kind: 'post',
        conversationId: 'group-0',
        messageId: id,
        body: `Group-0 post #${i}`,
        mentions: others.map(roleAddr),
      }, roleCaller(sender));
      sentCount += 1;
      const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
      for (const r of others) {
        trackDelivery(r, msg, office);
        flushRoleBatch(r, office);
      }
      maybeCheckpoint();
    } else {
      const i = otherDone;
      otherDone += 1;
      const pick = rng();
      const id = `msg-other-${i}`;
      if (extraGroups.length > 0 && pick < 0.30) {
        const grp = extraGroups[i % extraGroups.length];
        const sender = grp.members[i % grp.members.length];
        const mentionRid = grp.members[(i + 1) % grp.members.length];
        runCmd('conversation.send', world, {
          kind: 'post',
          conversationId: grp.gid,
          messageId: id,
          body: `Extra group post #${i}`,
          mentions: [roleAddr(mentionRid)],
        }, roleCaller(sender));
        const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
        // Every other member is a recipient; the unmentioned ones take the post into their next round.
        for (const r of grp.members.filter(member => member !== sender)) {
          trackDelivery(r, msg, office);
          flushRoleBatch(r, office);
        }
      } else if (pick < 0.65) {
        const rid = roleIds[1 + (i % Math.max(1, roleIds.length - 1))];
        runCmd('conversation.send', world, {
          ...bizScope,
          workspace: office,
          recipients: [roleAddr(rid)],
          mentions: [roleAddr(rid)],
          messageId: id,
          conversationId: `owner/${rid}`,
          body: `Owner to ${rid} #${i}`,
        }, ownerCaller);
        const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
        trackDelivery(rid, msg, office);
        flushRoleBatch(rid, office);
      } else {
        const aIdx = 1 + (i % Math.max(1, roleIds.length - 1));
        const bIdx = 1 + ((i + 1) % Math.max(1, roleIds.length - 1));
        const sender = roleIds[aIdx];
        const recipient = aIdx === bIdx ? leaderId : roleIds[bIdx];
        if (sender !== recipient) {
          runCmd('conversation.send', world, {
            ...bizScope,
            workspace: office,
            recipients: [roleAddr(recipient)],
            mentions: [roleAddr(recipient)],
            messageId: id,
            body: `Peer ${sender}->${recipient} #${i}`,
          }, roleCaller(sender));
          const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
          trackDelivery(recipient, msg, office);
          flushRoleBatch(recipient, office);
        } else {
          runCmd('conversation.send', world, {
            ...bizScope,
            workspace: office,
            recipients: [roleAddr(recipient)],
            mentions: [roleAddr(recipient)],
            messageId: id,
            conversationId: `owner/${recipient}`,
            body: `Owner to ${recipient} #${i}`,
          }, ownerCaller);
          const msg = writeTx('readMsg', tx => tx.readRow({ domain: 'conversations.message', id }).value);
          trackDelivery(recipient, msg, office);
          flushRoleBatch(recipient, office);
        }
      }
      sentCount += 1;
      maybeCheckpoint();
    }

    if (verbose && sentCount - lastLoggedSent >= 10000) {
      lastLoggedSent = sentCount;
      console.log(`  seeded ${sentCount}/${messageCount} messages (roles=${rolesCount})...`);
    }
  }

  for (const rid of roleIds) {
    flushRoleBatch(rid, office, true);
  }

  // Offline backlog: one role is stopped for an eight-hour shift while a letter arrives every five minutes.
  // One letter mentions it; the rest are posts of the same scope that its next round takes along.
  let offline;
  if (offlineBacklog > 0) {
    const roleId = roleIds[roleIds.length - 1];
    const conversationId = 'offline-0';
    runCmd('conversation.open', world, { conversationId, members: [ownerAuthor, roleAuthor(roleId)] });
    const messageIds = [];
    for (let i = 0; i < offlineBacklog; i += 1) {
      const messageId = `msg-offline-${i}`;
      runCmd('conversation.send', world, {
        kind: 'post',
        conversationId,
        messageId,
        body: `Offline backlog #${i}`,
        mentions: i === offlineBacklog - 1 ? [roleAddr(roleId)] : [],
      }, ownerCaller);
      messageIds.push(messageId);
      sentCount += 1;
    }
    offline = { roleId, conversationId, messageIds, mentioned: messageIds[messageIds.length - 1] };
  }

  // The in-flight tail: group posts to the core members. The last one mentions the Leader, so a measurement copy can
  // open the Leader's round and turn the tail received. In-flight letters register nothing until they are consumed.
  const tailIds = [];
  for (let i = 0; i < unreadTargetPosts; i += 1) {
    const messageId = `msg-unread-g0-${i}`;
    runCmd('conversation.send', world, {
      kind: 'post',
      conversationId: 'group-0',
      messageId,
      body: `Unread group post #${i}`,
      mentions: i === unreadTargetPosts - 1 ? [roleAddr(leaderId)] : [],
    }, ownerCaller);
    tailIds.push(messageId);
    sentCount += 1;
  }
  const tail = { messageIds: tailIds, mentioned: tailIds[tailIds.length - 1], roleId: leaderId };

  if (basePort.flush) basePort.flush();
  if (mode === 'fast') db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run();

  const metricsBeforeClose = readDatabaseMetrics(db, dbPath);
  db.close();
  if (!skipPragmasRestore) {
    mods.worldDb.checkpointWorld(dbPath, 'TRUNCATE');
  }
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : metricsBeforeClose.dbBytes;
  const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;

  return {
    world,
    instance,
    accountRef,
    profile,
    office,
    repo,
    roleIds,
    sentCount,
    tail,
    ...(offline && { offline }),
    finalWatermark: metricsBeforeClose.finalWatermark,
    counts: metricsBeforeClose.counts,
    byDomain: metricsBeforeClose.byDomain,
    dbBytes,
    walBytes,
  };
}
