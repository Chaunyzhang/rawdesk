import { codexAsksOwner, codexThreadSettings } from './capabilities.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { AccountReport, ApprovalOption, ApprovalPending, FormPending, HostSession, PreparedInputs, RequestedField, VendorRoundRef } from '@rawdesk/contracts/driver';
import { checkExecutionFrame, type AuthenticatedRoundLink, type ExecutionFrame, type LiveExecution, type MCPConnection, type RoleMcpServer,
  type SendEvidence, type SessionObservation, type TrustedExecutionPort } from '@rawdesk/contracts/harness';
import { accountSnapshot, CodexMeter, fields, string, turnObservations, vendorEvent, windowReadings,
  type AccountSnapshot, type Evidence, type Fields, type MeterCheckpoint, type TurnBinding } from './events.js';

type RpcId = string | number;
type Received = { result: Fields; evidence: Evidence };

// Implemented by the trusted host on its registered stdio endpoint. request
// resolves only the matching response and rejects RPC errors and disconnects.
// The host dispatches each server request without a threadId to exactly one
// CodexAppServer instance on the receiving connection.
export interface CodexStdio {
  request(method: string, params: Fields, id?: RpcId): Promise<Received>;
  // Enqueue this JSON-RPC reply on the receiving connection before reading the
  // next frame. Transport write failures follow the host's stdio error path.
  finishRequest(id: RpcId, reply: { result: Fields } | { error: { code: number; message: string } }): void;
  initialized(): Promise<void>;
  respond(id: RpcId, result: Fields): Promise<SendEvidence>;
}
export async function initializeCodex(io: CodexStdio) {
  registeredSkillRoots.delete(io);
  const response = await io.request('initialize', { clientInfo: { name: 'rawdesk', version: '1' },
    capabilities: { experimentalApi: true } });
  await io.initialized();
  return response;
}
export type ThreadSettings = { cwd: string; model?: string; developerInstructions: string;
  skillRoots?: readonly string[];
  // Only the host marks the endpoint returned by its verified tree launch.
  roleMcp: { name: string; url: string; source?: 'treeProxy' };
  // The role's chosen servers, credentials already in place, next to RawDesk's own.
  mcpServers?: readonly RoleMcpServer[];
  // The role's chosen preset (codexPermissionModes). Absent runs Full Access, as before.
  permissionMode?: string; shellEnv?: Record<string, string> };
export class CodexResumeRefused extends Error {
  constructor(readonly reason: 'sessionMismatch', readonly sourceRef: string, message = 'Codex resumed a different thread') {
    super(message);
  }
}
function isSkillRootsUnsupported(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /-32601\b/.test(message) || message.includes('unknown variant `skills/extraRoots/set`');
}
// Extra roots belong to the app-server connection, not a thread or an account.
// Share a pending registration, and replace (including clear) when the snapshot changes.
const registeredSkillRoots = new WeakMap<CodexStdio, { roots?: string[]; ready: Promise<void> }>();
function registerSkillRoots(io: CodexStdio, roots: readonly string[] = []) {
  const extraRoots = [...new Set(roots)];
  const previous = registeredSkillRoots.get(io);
  if (!previous && !extraRoots.length) return;
  if (previous && equal(previous.roots, extraRoots)) return previous.ready;
  const ready = (async () => {
    if (previous) await previous.ready.catch(() => {});
    try { await io.request('skills/extraRoots/set', { extraRoots }); }
    catch (error) { if (!isSkillRootsUnsupported(error)) throw error; }
  })();
  const registration = { roots: extraRoots, ready };
  registeredSkillRoots.set(io, registration);
  // An RPC failure leaves the previous roots uncertain. Even [] must then be sent.
  void ready.catch(() => {
    if (registeredSkillRoots.get(io) === registration) registeredSkillRoots.set(io, { ready: Promise.resolve() });
  });
  return ready;
}

// Keep the native policy attached to this thread's authenticated endpoint.
// The header selects a catalog. The engine checks each collaboration operation
// and its arguments. The unrestricted tools_call must still go through Codex.
function collaborationConfig({ roleMcp, mcpServers, permissionMode }: ThreadSettings) {
  if (permissionMode !== 'read-only' || roleMcp.source !== 'treeProxy' || roleMcp.name !== 'rawdesk' ||
      mcpServers?.some(server => server.name.toLowerCase() === 'rawdesk')) return;
  // Endpoint::bind issues a 32-byte base64url path on a fresh loopback port.
  const endpoint = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/([A-Za-z0-9_-]{43})$/.exec(roleMcp.url);
  if (!endpoint || Number(endpoint[1]) > 65535 || Buffer.from(endpoint[2]!, 'base64url').toString('base64url') !== endpoint[2]) return;
  return {
    http_headers: { 'X-RawDesk-Collaboration': '1' },
    tools: {
      tools_search: { approval_mode: 'approve' },
      tools_describe: { approval_mode: 'approve' },
      tools_collaborate: { approval_mode: 'approve' },
      organization_read: { approval_mode: 'approve' },
    },
  };
}

export async function openCodexThread(io: CodexStdio, settings: ThreadSettings, resumeId?: string) {
  const { roleMcp, developerInstructions, skillRoots, shellEnv } = settings;
  await registerSkillRoots(io, skillRoots);
  const pinnedEnv = Object.fromEntries(Object.entries(shellEnv ?? {}).map(([key, value]) => [`shell_environment_policy.set.${key}`, value]));
  const { sandbox, approvalPolicy } = codexThreadSettings(settings.permissionMode);
  const collaboration = collaborationConfig(settings);
  const { result, evidence } = await io.request(resumeId ? 'thread/resume' : 'thread/start', {
    ...(resumeId && { threadId: resumeId }), cwd: settings.cwd, ...(settings.model && { model: settings.model }),
    approvalPolicy, sandbox, developerInstructions,
    config: {
      ...Object.fromEntries((settings.mcpServers ?? []).map(server => ['mcp_servers.' + server.name, server.transport === 'stdio'
        ? { command: server.command, args: server.args, env: server.env, enabled: true }
        : { url: server.url, http_headers: server.headers, enabled: true }])),
      ['mcp_servers.' + roleMcp.name]: { url: roleMcp.url, enabled: true, ...collaboration },
      'features.default_mode_request_user_input': false,
      'tools.experimental_request_user_input': { enabled: false },
      ...pinnedEnv,
    },
  });
  const thread = fields(result.thread);
  const threadId = string(thread.id);
  if (resumeId && threadId !== resumeId) throw new CodexResumeRefused('sessionMismatch', evidence.sourceRef);
  return { threadId, persisted: typeof thread.path === 'string' && thread.path.length > 0, history: Array.isArray(thread.turns) ? thread.turns : [], evidence,
    collaboration: !!collaboration,
    cliVersion: thread.cliVersion, model: result.model, cwd: result.cwd, sandbox: result.sandbox,
    approvalPolicy: result.approvalPolicy, approvalsReviewer: result.approvalsReviewer };
}

// Codex's runtime state of each chosen server from mcpServerStatus/list. A server it does not list reads unknown.
export function codexMcpStates(names: readonly string[], listed: readonly Fields[]): MCPConnection[] {
  return names.map(name => {
    const status = listed.find(item => item.name === name)?.runtimeStatus;
    if (status === 'connected') return { name, source: 'role', state: 'connected' };
    if (status === 'starting' || status === 'notStarted') return { name, source: 'role', state: 'pending' };
    if (typeof status !== 'string') return { name, source: 'role', state: 'unknown' };
    // Only the status word: Codex's error text may quote the server's settings, credentials included.
    return { name, source: 'role', state: 'failed', detail: status };
  });
}

export interface CodexHost {
  readonly session: HostSession;
  readonly vendorConnectionGeneration: number;
  readonly accountRef: string;
  // Re-read the registered connection, request, permit and decision at dispatch.
  live(frame: ExecutionFrame): { link: AuthenticatedRoundLink; execution: LiveExecution };
  // Durable compare-and-claim before I/O. For submit this consumes the permit;
  // interrupt is keyed by the original attempt. Return the prior receipt on replay.
  claim(frame: ExecutionFrame): SendEvidence | undefined;
  // Upsert the original pair, including subsequent observed model changes.
  bindTurn(binding: TurnBinding): void;
  lookupTurn(threadId: string, turnId: string): TurnBinding | undefined;
  activeTurn(threadId: string): TurnBinding | undefined;
  // Publish evidence at session scope when the vendor supplied no bound round.
  sessionEvent(frame: Fields, evidence: Evidence): void;
  report(observation: SessionObservation): void;
  credential(ref: string, frame?: ExecutionFrame): string | undefined | Promise<string | undefined>;
}

type Pending = { id: RpcId; method: string; params: Fields; report: ApprovalPending | FormPending;
  sent?: boolean; closed?: boolean };
const permissionMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval']);

function networkOption(amendment: unknown, index: number, rawDecision: unknown): ApprovalOption | undefined {
  const net = amendment && typeof amendment === 'object' && !Array.isArray(amendment) ? fields(amendment) : undefined;
  const host = net && typeof net.host === 'string' && net.host ? net.host : undefined;
  const action = net && typeof net.action === 'string' ? net.action : undefined;
  if (!host || (action !== 'allow' && action !== 'deny')) return;
  return {
    optionId: 'applyNetworkPolicyAmendment:' + index,
    label: (action === 'deny' ? 'Deny' : 'Allow') + ' network access to ' + host + ' for session',
    kind: action === 'deny' ? 'reject_always' : 'allow_always',
    payload: { decision: rawDecision },
  };
}

function commandApprovalOptions(p: Fields): [ApprovalOption, ...ApprovalOption[]] {
  if (Array.isArray(p.availableDecisions)) {
    const options: ApprovalOption[] = [];
    for (let i = 0; i < p.availableDecisions.length; i++) {
      const item = p.availableDecisions[i];
      if (item === 'accept') options.push({ optionId: 'accept', label: 'Accept once', kind: 'allow_once' });
      else if (item === 'acceptForSession') options.push({ optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' });
      else if (item === 'decline') options.push({ optionId: 'decline', label: 'Decline', kind: 'reject_once' });
      else if (item === 'cancel') options.push({ optionId: 'cancel', label: 'Cancel', kind: 'cancel' });
      else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = fields(item);
        if (obj.acceptWithExecpolicyAmendment) {
          options.push({ optionId: 'acceptWithExecpolicyAmendment', label: 'Accept & remember command rule', kind: 'allow_always',
            payload: { decision: item } });
        } else if (obj.applyNetworkPolicyAmendment) {
          const opt = networkOption(fields(obj.applyNetworkPolicyAmendment).network_policy_amendment, options.length, item);
          if (opt) options.push(opt);
        }
      }
    }
    if (options.length) return [options[0]!, ...options.slice(1)];
  }
  const rest: ApprovalOption[] = [
    { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
  ];
  if (Array.isArray(p.proposedExecpolicyAmendment) && p.proposedExecpolicyAmendment.length) {
    rest.push({
      optionId: 'acceptWithExecpolicyAmendment',
      label: 'Accept & remember command rule',
      kind: 'allow_always',
      payload: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: p.proposedExecpolicyAmendment } } },
    });
  }
  if (Array.isArray(p.proposedNetworkPolicyAmendments)) {
    p.proposedNetworkPolicyAmendments.forEach((raw, index) => {
      const opt = networkOption(raw, index, { applyNetworkPolicyAmendment: { network_policy_amendment: raw } });
      if (opt) rest.push(opt);
    });
  }
  rest.push(
    { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
    { optionId: 'cancel', label: 'Cancel', kind: 'cancel' },
  );
  return [{ optionId: 'accept', label: 'Accept once', kind: 'allow_once' }, ...rest];
}

function codexApprovalPresentation(method: string, p: Fields) {
  const options: [ApprovalOption, ...ApprovalOption[]] = method === 'item/permissions/requestApproval'
    ? [
        { optionId: 'grantTurn', label: 'Grant for turn', kind: 'allow_once', payload: { scope: 'turn' } },
        { optionId: 'grantSession', label: 'Grant for session', kind: 'allow_always', payload: { scope: 'session' } },
        { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
      ]
    : method === 'item/fileChange/requestApproval'
      ? [
          { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
          { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
          { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
          { optionId: 'cancel', label: 'Cancel', kind: 'cancel' },
        ]
      : commandApprovalOptions(p);
  const title = method === 'item/commandExecution/requestApproval' && typeof p.command === 'string' && p.command
    ? p.command
    : typeof p.reason === 'string' && p.reason ? p.reason : undefined;
  const description = typeof p.reason === 'string' && p.reason ? p.reason : undefined;
  const blockedPath = typeof p.grantRoot === 'string' && p.grantRoot ? p.grantRoot : undefined;
  return {
    options,
    supportsMessage: false,
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
    ...(blockedPath !== undefined && { blockedPath }),
  };
}

// Secret questions are still consumed via item/tool/requestUserInput; Codex's built-in non-secret UI prompt is disabled.
function requestedFields(p: Fields): RequestedField[] {
  if (!Array.isArray(p.questions) || !p.questions.length) throw Error('Missing Codex questions');
  return p.questions.map(raw => {
    const q = fields(raw);
    const fieldId = string(q.id);
    if (q.isSecret !== true) throw Error('Unsupported non-secret Codex question');
    return { kind: 'secret', fieldId, label: fieldId };
  });
}

function elicitedFields(p: Fields): RequestedField[] | undefined {
  if (!['form', 'openai/form', 'openaiForm'].includes(String(p.mode))) return;
  const properties = fields(fields(p.requestedSchema).properties);
  const result: RequestedField[] = [];
  for (const [fieldId, raw] of Object.entries(properties)) {
    const property = fields(raw);
    if (property.type !== 'string') return;
    const label = typeof property.title === 'string' && property.title ? property.title : fieldId;
    const options = Array.isArray(property.oneOf) ? property.oneOf.map(o => {
      const entry = fields(o);
      return { optionId: string(entry.const), label: string(entry.title) };
    }) : Array.isArray(property.enum) ? property.enum.map(o => ({ optionId: string(o), label: string(o) })) : [];
    result.push(options.length ? { kind: 'choice', fieldId, label, options: [options[0]!, ...options.slice(1)] }
      : { kind: 'text', fieldId, label });
  }
  return result;
}

// One instance per bound account, thread and vendor connection. A reconnect to
// the engine keeps this object; a new app-server never inherits a live callback.
export class CodexAppServer implements TrustedExecutionPort {
  readonly meter: CodexMeter;
  private readonly pending = new Map<string, Pending>();
  private readonly interrupts = new Map<string, Promise<SendEvidence>>();
  private readonly speechDrafts = new Map<string, Map<string, string>>();
  private readonly reasoningStarts = new Map<string, Map<string, number>>();
  // Only an exact userMessage echo on the bound turn proves input consumption.
  // Keep a digest instead of retaining message bodies or injecting an extra nonce.
  private readonly echoes = new Map<string, { turnId: string; vendorRequestId: string; messageIds: [string, ...string[]] }>();
  private echoKey(turnId: string, text: string) {
    return createHash('sha256').update(turnId).update('\0').update(text).digest('hex');
  }
  private starting = 0;
  private readonly awaitingBinding: { frame: Fields; evidence: Evidence }[] = [];
  account?: AccountSnapshot;
  constructor(private readonly io: CodexStdio, private readonly host: CodexHost,
    readonly threadId: string, origin: 'start' | 'resume', checkpoint?: MeterCheckpoint, private threadModel?: string,
    // The selected reasoning effort. turn/start takes it; thread/start and thread/resume have no such field.
    private readonly effort?: string,
    // The role's chosen preset: which of Codex's own requests go to the owner.
    private readonly permissionMode?: string) {
    if (checkpoint && checkpoint.threadId !== threadId) throw Error('Codex checkpoint thread mismatch');
    this.meter = new CodexMeter(checkpoint ?? { threadId }, origin === 'start');
  }

  async setModel(model: string) {
    const reply = await this.io.request('thread/settings/update', { threadId: this.threadId, model });
    const observed = reply.result.model;
    this.threadModel = typeof observed === 'string' && observed ? observed : undefined;
    return reply;
  }
  async reloadMcp() { return this.io.request('config/mcpServer/reload', {}); }

  async readRateLimits(publish = true) {
    const { result, evidence } = await this.io.request('account/rateLimits/read', {});
    this.account = accountSnapshot(this.host.accountRef, 'account/rateLimits/read', result, evidence);
    const report = this.accountReport(this.account, evidence);
    if (report && publish) this.host.report(report);
    return this.account;
  }

  private accountReport(snapshot: AccountSnapshot, evidence: Evidence): AccountReport | undefined {
    const binding = this.host.activeTurn(this.threadId);
    if (!binding || binding.target.vendorSessionId !== this.threadId ||
        binding.target.vendorConnectionGeneration !== this.host.vendorConnectionGeneration) return;
    return { kind: 'driver.accountState', header: evidence.header, session: this.host.session, target: binding.target,
      account: { accountRef: snapshot.accountRef, state: 'unknown', observedAtMs: snapshot.observedAtMs,
        sourceRef: snapshot.sourceRef, windows: windowReadings(snapshot) } };
  }

  // The dedicated host connection has no separate controller for child threads.
  rejectForeignRequest(frame: Fields, evidence: Evidence, parent?: VendorRoundRef): SessionObservation[] {
    return this.unsupported(frame, evidence, parent, true);
  }

  private unsupported(frame: Fields, evidence: Evidence, target?: VendorRoundRef, foreignThread = false): SessionObservation[] {
    // Secret questions expose only their IDs, including when no round can own them.
    if (frame.method === 'item/tool/requestUserInput' && frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params)) {
      const p = fields(frame.params);
      if (Array.isArray(p.questions)) {
        frame = { ...frame, params: { ...p, questions: p.questions.map(q => q?.isSecret ? { id: q.id, isSecret: true } : q) } };
      }
    }
    const observations = target ? [vendorEvent(frame, target, evidence)] : [];
    if (!target) this.host.sessionEvent(frame, evidence);
    if (typeof frame.id === 'number' || typeof frame.id === 'string') {
      if (foreignThread) {
        this.io.finishRequest(frame.id, { error: { code: -32601, message: 'Codex request is unsupported on this child thread: ' + frame.method } });
      } else if (frame.method === 'mcpServer/elicitation/request') {
        this.io.finishRequest(frame.id, { result: { action: 'cancel', content: null, _meta: null } });
      } else if (frame.method === 'item/tool/call') {
        this.io.finishRequest(frame.id, { result: { success: false, contentItems: [{ type: 'inputText', text: 'Unsupported Codex tool call' }] } });
      } else {
        this.io.finishRequest(frame.id, { error: { code: -32601, message: 'Unsupported Codex request: ' + frame.method } });
      }
    }
    return observations;
  }

  observe(frame: Fields, evidence: Evidence, foreignTarget?: VendorRoundRef): SessionObservation[] {
    const method = string(frame.method);
    const p = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params) ? fields(frame.params) : {};
    if (method === 'serverRequest/resolved') {
      const key = JSON.stringify(p.requestId);
      const request = this.pending.get(key);
      if (request) {
        this.pending.delete(key);
        return [vendorEvent(frame, request.report.target, evidence)];
      }
    }
    const foreign = p.threadId != null && p.threadId !== this.threadId;
    if (foreign && !foreignTarget) return [];
    if (!foreign && method === 'account/rateLimits/updated') {
      this.account = accountSnapshot(this.host.accountRef, method, p, evidence, this.account);
      const report = this.accountReport(this.account, evidence);
      return report ? [report] : this.unsupported(frame, evidence);
    }
    const turnId = p.turnId ?? (p.turn && typeof p.turn === 'object' && !Array.isArray(p.turn) ? fields(p.turn).id : undefined);
    // Only elicitation permits a nullable turn in the official request protocol.
    if ('id' in frame && (permissionMethods.has(method) || method === 'item/tool/requestUserInput') &&
        ((!foreign && p.threadId !== this.threadId) || typeof turnId !== 'string')) return this.unsupported(frame, evidence, foreignTarget);
    // A resolution has only the RPC ID; it can follow a held request in the same read.
    if (!foreign && this.starting && this.awaitingBinding.length && method === 'serverRequest/resolved' && p.threadId === this.threadId) {
      this.awaitingBinding.push({ frame, evidence });
      return [];
    }
    const binding = foreignTarget ? undefined
      : typeof turnId === 'string' ? this.host.lookupTurn(this.threadId, turnId) : this.host.activeTurn(this.threadId);
    const target = foreignTarget ?? binding?.target;
    if (!target || (!foreignTarget && turnId != null && target.vendorRoundId !== turnId) ||
        (!foreignTarget && target.vendorSessionId !== this.threadId) ||
        target.vendorConnectionGeneration !== this.host.vendorConnectionGeneration) {
      if (!foreign && this.starting && p.threadId === this.threadId && (typeof turnId === 'string' || method === 'mcpServer/elicitation/request')) {
        this.awaitingBinding.push({ frame, evidence });
        return [];
      }
      return this.unsupported(frame, evidence, foreignTarget);
    }
    if ('id' in frame) {
      const id = frame.id;
      if (typeof id !== 'string' && typeof id !== 'number') throw Error('Invalid Codex request id');
      const vendorRequestId = JSON.stringify(id);
      const parameterDigest = createHash('sha256').update(canonicalJson({ method, params: p })).digest('hex');
      const base = { vendorRequestId, parameterDigest, target, header: evidence.header, sourceRef: evidence.sourceRef };
      let report: ApprovalPending | FormPending;
      if (method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request') {
        let questions: RequestedField[] | undefined;
        try {
          questions = method === 'item/tool/requestUserInput' ? requestedFields(p) : elicitedFields(p);
        } catch {
          return this.unsupported(frame, evidence, target);
        }
        if (!questions) return this.unsupported(frame, evidence, target);
        report = { kind: 'driver.formPending', ...base, session: this.host.session, fields: questions };
      } else if (permissionMethods.has(method)) {
        report = { kind: 'driver.approvalPending', ...base, toolCallId: string(p.itemId), toolName: method, input: p,
          ...codexApprovalPresentation(method, p),
          ...(codexAsksOwner(this.permissionMode) && { ownerAsk: true as const }) };
      } else return this.unsupported(frame, evidence, target);
      const prior = this.pending.get(vendorRequestId);
      if (prior && !prior.closed) {
        if (prior.report.parameterDigest !== parameterDigest) throw Error('Codex reused a live request id');
        return [];
      }
      this.pending.set(vendorRequestId, { id, method, params: p, report });
      if (method !== 'mcpServer/elicitation/request') return [report];
      const activityEvidence = { ...evidence, header: { ...evidence.header,
        requestId: JSON.stringify([evidence.header.requestId, 'driver.activity']) } };
      return [vendorEvent(frame, target, activityEvidence), report];
    }
    if (!binding || typeof turnId !== 'string' || p.threadId !== this.threadId) return [vendorEvent(frame, target, evidence)];
    if (method === 'model/rerouted' && typeof p.toModel === 'string') this.host.bindTurn({ ...binding, model: p.toModel });
    let drafts = this.speechDrafts.get(turnId);
    if (!drafts && method === 'item/agentMessage/delta') {
      drafts = new Map();
      this.speechDrafts.set(turnId, drafts);
    }
    let starts = this.reasoningStarts.get(turnId);
    if (!starts && method === 'item/started') {
      starts = new Map();
      this.reasoningStarts.set(turnId, starts);
    }
    const observed = { ...binding, ...(drafts && { speechDrafts: drafts }), ...(starts && { reasoningStarts: starts }) };
    const reports = turnObservations(method, p, observed, this.meter, this.host.session, evidence, frame);
    const echoed = method === 'item/completed' ? fields(p.item) : undefined;
    if (echoed?.type === 'userMessage' && Array.isArray(echoed.content)) {
      const text = echoed.content[0];
      if (text?.type === 'text' && typeof text.text === 'string') {
        const key = this.echoKey(turnId, text.text);
        const sent = this.echoes.get(key);
        if (sent && sent.turnId === turnId) {
          this.echoes.delete(key);
          reports.push({ kind: 'driver.consumed', target, vendorRequestId: sent.vendorRequestId, messageIds: sent.messageIds,
            evidenceRef: evidence.sourceRef, header: { ...evidence.header, requestId: JSON.stringify([evidence.header.requestId, 'driver.consumed']) } });
        }
      }
    }
    if (observed.hasSpeech) binding.hasSpeech = true;
    for (const report of reports) {
      if (report.kind !== 'driver.terminal' || report.error?.code !== 'ACCOUNT_QUOTA_EXHAUSTED' ||
          report.error.retryAtMs !== undefined || !this.account) continue;
      const resets = Object.values(this.account.buckets).flatMap(bucket => [bucket.primary, bucket.secondary])
        .flatMap(window => window && window.usedPercent >= 100 && window.resetsAt && window.resetsAt <= 8640000000000 &&
          window.resetsAt * 1000 > evidence.observedAtMs ? [window.resetsAt * 1000] : []);
      if (resets.length) report.error.retryAtMs = Math.max(...resets);
    }
    if (reports.some(report => report.kind === 'driver.terminal')) {
      for (const [key, sent] of this.echoes) if (sent.turnId === turnId) this.echoes.delete(key);
      this.interrupts.delete(turnId);
      this.speechDrafts.delete(turnId);
      this.reasoningStarts.delete(turnId);
      // Retain the original binding for a later serverRequest/resolved notification.
      for (const request of this.pending.values()) {
        if (request.report.kind === 'driver.formPending' && request.report.target.vendorRoundId === turnId) request.closed = true;
      }
    }
    return reports;
  }

  disconnectPermissions(matches: (request: ApprovalPending) => boolean = () => true) {
    const closed: ApprovalPending[] = [];
    for (const [id, pending] of this.pending) {
      if (pending.report.kind !== 'driver.approvalPending' || pending.sent || pending.closed || !matches(pending.report)) continue;
      this.pending.delete(id);
      const result = pending.method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' };
      this.io.finishRequest(pending.id, { result });
      closed.push(pending.report);
    }
    return closed;
  }

  // media carries the inputs as the vendor should read them (attachments with their read-only paths) and the
  // images to show; without it the inputs go exactly as before.
  async execute(frame: ExecutionFrame, media?: PreparedInputs): Promise<SendEvidence> {
    const { link, execution } = this.host.live(frame);
    const error = checkExecutionFrame(link, frame, execution);
    if (error) throw Error(error);
    const { target, intent } = frame;
    if (!equal(frame.session, this.host.session) || frame.permit.binding.accountRef !== this.host.accountRef ||
        target.vendorSessionId !== this.threadId || target.vendorConnectionGeneration !== this.host.vendorConnectionGeneration) {
      throw Error('Codex connection mismatch');
    }
    if (intent.kind === 'permissionReply' || intent.kind === 'formReply') return this.reply(frame, intent);
    if (intent.kind !== 'submit' && intent.kind !== 'intervene' && intent.kind !== 'interrupt') {
      throw Error('Unsupported Codex execution intent: ' + intent.kind);
    }
    if (intent.kind !== 'submit' && !target.vendorRoundId) throw Error('Codex turn id pending');
    if (intent.kind === 'interrupt') {
      const inFlight = this.interrupts.get(target.vendorRoundId!);
      if (inFlight) return inFlight;
    }
    const previous = this.host.claim(frame);
    if (previous) return previous;
    const requestId = frame.header.requestId;
    const threadId = this.threadId;
    if (intent.kind === 'interrupt') {
      const sent = this.io.request('turn/interrupt', { threadId, turnId: target.vendorRoundId }, requestId).then(({ evidence }) => {
        this.host.report({ kind: 'driver.vendorReply', target, vendorRequestId: requestId, outcome: 'acknowledged',
          header: evidence.header, sourceRef: evidence.sourceRef });
        return { state: 'vendorAccepted' as const, sourceRef: evidence.sourceRef };
      });
      this.interrupts.set(target.vendorRoundId!, sent);
      return sent;
    }
    const shown = (media?.inputs ?? intent.inputs) as typeof intent.inputs;
    const inputs = intent.kind === 'intervene'
      ? shown.map(i => 'sender' in i && i.sender.kind === 'owner' ? { ...i, priority: '老板，优先' } : i)
      : shown;
    const text = intent.kind === 'submit' ? JSON.stringify({ self: target.round.role, inputs })
      : '以下为轮中来信。\n' + JSON.stringify(inputs);
    const input = [{ type: 'text', text, text_elements: [] },
      ...(media?.images ?? []).map(image => ({ type: 'localImage', path: image.path }))];
    if (intent.kind === 'submit') {
      this.starting++;
      try {
        const { result, evidence } = await this.io.request('turn/start', { threadId, input, ...(this.effort && { effort: this.effort }) }, requestId);
        const opened = { ...target, vendorRoundId: string(fields(result.turn).id) };
        this.host.bindTurn({ target: opened, consumptionId: frame.permit.consumptionId,
          ...(this.threadModel && { model: this.threadModel }) });
        const [first, ...rest] = intent.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []);
        if (first) this.echoes.set(this.echoKey(opened.vendorRoundId, text), {
          turnId: opened.vendorRoundId, vendorRequestId: requestId, messageIds: [first, ...rest] });
        if (first) this.host.report({ kind: 'driver.accepted', target: opened, header: evidence.header,
          evidenceRef: evidence.sourceRef, vendorRequestId: requestId, messageIds: [first, ...rest] });
        this.host.report({ kind: 'driver.cancelReady', target: opened, evidenceRef: evidence.sourceRef, header: evidence.header });
        return { state: 'vendorAccepted', sourceRef: evidence.sourceRef };
      } finally {
        // A stdout read may deliver later frames before the request promise resumes.
        this.starting--;
        for (const held of this.awaitingBinding.splice(0)) {
          for (const report of this.observe(held.frame, held.evidence)) this.host.report(report);
        }
      }
    }
    const [first, ...rest] = intent.inputs;
    const turnId = target.vendorRoundId!;
    const key = this.echoKey(turnId, text);
    this.echoes.set(key, { turnId, vendorRequestId: requestId, messageIds: [first.messageId, ...rest.map(i => i.messageId)] });
    const { evidence } = await this.io.request('turn/steer', { threadId, expectedTurnId: turnId, input }, requestId)
      .catch(error => { this.echoes.delete(key); throw error; });
    this.host.report({ kind: 'driver.accepted', target, header: evidence.header, evidenceRef: evidence.sourceRef,
      vendorRequestId: requestId, messageIds: [first.messageId, ...rest.map(i => i.messageId)] });
    return { state: 'vendorAccepted', sourceRef: evidence.sourceRef };
  }

  private async reply(frame: ExecutionFrame, intent: Extract<ExecutionFrame['intent'], { kind: 'permissionReply' | 'formReply' }>): Promise<SendEvidence> {
    const { originalRequestId } = frame;
    const pending = this.pending.get(originalRequestId);
    const notSent: SendEvidence = { state: 'notSent', sourceRef: frame.header.requestId };
    if (intent.kind === 'formReply' && (!pending || pending.closed)) return notSent;
    if (!pending || pending.sent || !equal(pending.report.target, frame.target) ||
        pending.report.parameterDigest !== frame.parameterDigest) throw Error('Codex request no longer matches');
    const stillPending = () => this.pending.get(originalRequestId) === pending && !pending.closed && !pending.sent;
    let result: Fields;
    if (intent.kind === 'permissionReply') {
      if (pending.report.kind !== 'driver.approvalPending' || pending.report.toolCallId !== intent.toolCallId) throw Error('Codex approval mismatch');
      if (intent.basis === 'ownerAnswer' && !pending.report.ownerAsk) throw Error('ACCESS_DENIED');
      const selected = intent.optionId !== undefined
        ? pending.report.options?.find(option => option.optionId === intent.optionId)
        : undefined;
      if (intent.optionId !== undefined && !selected) throw Error('Unknown Codex approval option');
      if (pending.method === 'item/permissions/requestApproval') {
        const permissions = fields(pending.params.permissions);
        const granted = selected ? selected.kind === 'allow_once' || selected.kind === 'allow_always' : intent.decision === 'allow';
        const scope = selected?.payload && typeof selected.payload.scope === 'string' ? selected.payload.scope : 'turn';
        result = { permissions: granted ? Object.fromEntries(Object.entries(permissions).filter(([, v]) => v != null)) : {}, scope };
      } else if (selected) {
        result = { decision: selected.payload && 'decision' in selected.payload ? selected.payload.decision : selected.optionId };
      } else {
        result = { decision: intent.decision === 'allow' ? 'accept' : 'decline' };
      }
    } else {
      if (pending.report.kind !== 'driver.formPending') throw Error('Codex form mismatch');
      const form = pending.report;
      const answers: Record<string, { answers: string[] }> = Object.create(null);
      const content: Fields = Object.create(null);
      for (const a of intent.answers) {
        const field = form.fields.find(f => f.fieldId === a.fieldId);
        if (!field) throw Error('Unknown Codex field');
        let value: string | undefined;
        if (field.kind === 'secret' && a.credentialRef) {
          try { value = await this.host.credential(a.credentialRef, frame); }
          catch { return notSent; }
          if (value === undefined || !stillPending()) return notSent;
        } else if (field.kind === 'choice' && field.options?.some(o => o.optionId === a.optionId)) value = a.optionId;
        else if (field.kind === 'text') value = a.text;
        if (value === undefined) throw Error('Invalid Codex answer');
        if (pending.method === 'item/tool/requestUserInput') (answers[a.fieldId] ??= { answers: [] }).answers.push(value);
        else content[a.fieldId] = value;
      }
      result = pending.method === 'item/tool/requestUserInput' ? { answers } : { action: 'accept', content, _meta: null };
    }
    if (!stillPending()) return notSent;
    const previous = this.host.claim(frame);
    if (previous) return previous;
    pending.sent = true;
    return this.io.respond(pending.id, result);
  }
}
