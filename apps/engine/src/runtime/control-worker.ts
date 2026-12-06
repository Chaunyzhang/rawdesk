import { spawn } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import type { MessagePort } from 'node:worker_threads';
import { pinReferences } from '@rawdesk/artifact-store/pin-references';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import {
  installedBuildPaths, runtimeBuildId, buildManifestFile, buildPublicKeyFile, type UpdaterPort,
} from '@rawdesk/command-runtime/update-ports';
import type { CommandError, CompanyAddress } from '@rawdesk/contracts/base';
import type {
  BuildRef, ProxyWatermark, SignedPlatformBuild, UpdateStatus, UpdateTicket, WriterIdentity,
} from '@rawdesk/contracts/update';
import { getValidator as updateValidator } from '@rawdesk/contracts/update/validate';
import { engineAt, localFailure, readLocalIdentity, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { prepareBaseline } from '@rawdesk/sqlite-store/backup/snapshot';
import { verifyCompany } from '@rawdesk/sqlite-store/company-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { createActivationPort } from './activate.js';
import { handoffWithSource, stoppedHandoffSource } from './handoff.js';
import { privateMethod, sources, companyFile } from './writer-config.js';

function nativeUpdater(file: string, company: CompanyAddress, toolPath: string): UpdaterPort {
  async function invoke(command: string, input: object) {
    const child = spawn(file, [command, company.instanceId, company.companyId], { env: { PATH: toolPath } });
    // The updater writes build output to stderr and ends failures with a diagnostic.
    let tail = '';
    child.stderr.pipe(process.stderr, { end: false });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-4096);
    });
    const [output, [code, signal]] = await Promise.all([
      text(child.stdout), once(child, 'close'), pipeline([JSON.stringify(input)], child.stdin).catch(error => {
        if (error.code !== 'EPIPE') throw error;
      }),
    ]);
    if (code !== 0) {
      const diagnostic = tail.trim().split(/\r?\n/).slice(-3).join('\n');
      throw new Error(diagnostic || `RawDeskUpdater ${command} failed (${signal ?? code})`);
    }
    return JSON.parse(output);
  }
  return { signBaseline: manifest => invoke('sign-baseline', manifest),
    buildCandidate: (ticket, baseline) => invoke('build-candidate', { ticket, baseline }) };
}

function buildFailureReason(error: unknown) {
  if (error instanceof Error) return error.message;
  const problem = (error as { error?: CommandError } | null)?.error;
  return problem ? problem.code + ' / ' + problem.location : String(error);
}

// This worker belongs to the locked supervisor. Its installed engine code supplies the
// compatible read-only reader even when the currently selected engine is offline.
export function serveRuntimeControl(port: MessagePort, endpoint: LocalEndpoint, key: string, toolPath: string) {
  const { instance } = readLocalIdentity(endpoint);
  const path = (company: CompanyAddress) => {
    if (company.instanceId !== instance.instanceId || company.deviceId !== instance.deviceId) throw localFailure('INSTANCE_MISMATCH');
    return companyFile({ endpoint }, company.companyId);
  };
  async function writerCall(writer: WriterIdentity, action: string, value: unknown, signal?: AbortSignal) {
    const reply = await engineAt(endpoint, writer.engineLaunchId).command({ method: privateMethod,
      protocolMajor: 1, commandId: randomUUID(), target: writer.company, params: { key, writer, action, value } }, signal);
    if ('error' in reply) throw { error: reply.error };
    return reply.result;
  }
  function manifestAt(directory: string): SignedPlatformBuild {
    const signed: SignedPlatformBuild = JSON.parse(readFileSync(join(directory, buildManifestFile), 'utf8'));
    if (!validSignedPlatformBuild(signed) || basename(directory) !== runtimeBuildId(signed.manifest.build))
      throw new Error('Installed manifest differs from its version directory');
    if (signed.manifest.platform !== process.platform || signed.manifest.arch !== process.arch)
      throw new Error('Installed manifest target differs from this host');
    const point = readFileSync(join(endpoint.instanceRoot, buildPublicKeyFile));
    const bytes = Buffer.from(canonicalOwnerJSON(signed.manifest));
    const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    if (point.length !== 65 || point[0] !== 4 || signed.proof.publicKeyRef !== 'sha256:' + digest(point) ||
        signed.proof.manifestDigest !== digest(bytes)) throw new Error('Invalid installed manifest or public key digest');
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    if (!verify('sha256', bytes, publicKey, Buffer.from(signed.proof.signature, 'base64'))) throw new Error('Invalid build signature');
    return signed;
  }
  async function prepareMerge(writer: WriterIdentity, actionId: string, repository: string, updateId: string = randomUUID(), stoppedLaunchId?: string) {
    const root = endpoint.instanceRoot;
    const running = installedBuildPaths(writer.build);
    let step = '登记更新票据';
    try {
      const { sourceRepository } = manifestAt(join(root, running.directory)).manifest;
      if (repository !== sourceRepository) return;
      const registration = await writerCall(writer, 'registerMerge', { actionId, sourceRepository, updateId });
      const ticket = registration.ticket as UpdateTicket | undefined;
      if (!ticket) return;
      updateId = ticket.updateId;
      port.postMessage({ buildStatus: registration.status });
      step = '准备基线';
      const updater = nativeUpdater(join(root, running.updater), writer.company, toolPath);
      const baseline = await mergeBaseline(writer, updateId, updater, stoppedLaunchId);
      if (baseline.state === 'active') return;
      step = '构建候选';
      const signed = await updater.buildCandidate(ticket, baseline.baseline);
      step = '核对候选';
      if (!validSignedBuild(signed) || !isDeepStrictEqual(signed,
        manifestAt(join(root, installedBuildPaths(signed.manifest.build).directory)))) {
        throw new Error('Updater result differs from the installed signed candidate');
      }
      step = '发布候选';
      const { status } = await writerCall(writer, 'publishCandidate', { actionId, updateId, signed });
      port.postMessage({ buildStatus: status });
    } catch (error) {
      const reason = `候选没有构建成功，停在${step}。原因：${buildFailureReason(error)}`;
      const { status } = await writerCall(writer, 'buildFailed', { actionId, updateId, reason });
      port.postMessage({ buildStatus: status });
    }
  }
  async function mergeBaseline(writer: WriterIdentity, updateId: string, updater: UpdaterPort, stoppedLaunchId?: string) {
    const root = endpoint.instanceRoot;
    const { company } = writer;
    const database = { company, path: path(company) };
    const directory = dirname(database.path);
    const configurations = new Map<string, string>();
    return prepareBaseline({
      instanceRoot: root, database, engineLaunchId: writer.engineLaunchId, ...(stoppedLaunchId && { stoppedLaunchId }),
      write: request => writerCall(writer, 'baselineMutation', request),
      async configurationFile(version) {
        const { contents } = await writerCall(writer, 'configurationBytes', version) as { contents: string };
        const digest = createHash('sha256').update(contents).digest('hex');
        configurations.set(digest, contents);
        return { file: digest, digest };
      },
      async pinReferences(files, dest) {
        const configuration = await mkdtemp(join(dest, '.configuration-'));
        try {
          for (const [digest, contents] of configurations) await writeFile(join(configuration, digest), contents, { mode: 0o600 });
          return await pinReferences(files, dest, { configuration, asset: join(directory, 'artifacts'), segment: join(root, 'archive') });
        } finally { await rm(configuration, { recursive: true, force: true }); }
      },
      updater,
    }, updateId);
  }
  function* companyDatabases() {
    const directory = join(endpoint.instanceRoot, 'companies');
    for (const entry of existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : []) {
      if (!entry.isDirectory() || !entry.name.startsWith('company-')) continue;
      const company = { ...instance, companyId: decodeURIComponent(entry.name.slice(8)) };
      if (!existsSync(path(company))) continue;
      const db = new DatabaseSync(path(company), { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout=500; BEGIN');
        verifyCompany(db, company);
        yield { company, db };
      } finally { db.close(); }
    }
  }
  async function handle(message: { action: string; value: any; stopped?: boolean; positions?: ProxyWatermark[]; signal?: AbortSignal }) {
    const { action, value, stopped, positions = [] } = message;
    const cut = { proxyWatermarks: positions };
    async function stoppedCall<T>(writer: WriterIdentity, run: (source: ReturnType<typeof stoppedHandoffSource>) => T) {
      const db = openRuntimeDatabase({ company: writer.company, path: path(writer.company) });
      try { return await run(stoppedHandoffSource(db, writer, sources({ endpoint }, cut))); }
      finally { db.close(); }
    }
    const activation = createActivationPort({
      databasePath: path,
      handoffSource: writer => ({
        handoff: request => stopped
          ? stoppedCall(writer, source => source.handoff(handoffWithSource(endpoint.instanceRoot, request)))
          : writerCall(writer, 'handoff', { request, positions }),
      }),
      endpoint: writer => ({
        activate: selection => writerCall(writer, 'activate', selection),
        acquire: ticket => writerCall(writer, 'acquire', ticket),
      }),
    });
    switch (action) {
      case 'prepareMerge': return prepareMerge(value.writer, value.actionId, value.repository, value.updateId, value.stoppedLaunchId);
      case 'buildStatus': {
        let latest: { status: UpdateStatus; updatedAtMs: number } | undefined;
        for (const { db } of companyDatabases()) {
          const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='runtime.buildStatus'
            AND (? IS NULL OR value_json ->> '$.status.updateId' = ?)
            ORDER BY commit_sequence DESC LIMIT 1`).get(value.updateId ?? null, value.updateId ?? null);
          if (row) {
            const build = JSON.parse(String(row.value_json));
            if (!latest || build.updatedAtMs > latest.updatedAtMs) latest = build;
          }
        }
        return latest;
      }
      case 'recordRollback': {
        const { writer, updateId, source } = value;
        // The outgoing epoch normally recorded the event with the handoff.
        // A command joining an interrupted or completed rollback still needs an event.
        const db = new DatabaseSync(path(writer.company), { readOnly: true });
        try {
          verifyCompany(db, writer.company);
          const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.rollbackCommand' AND id=?").get(source.key);
          if (row && JSON.parse(String(row.value_json)).updateId === updateId) return;
        } finally { db.close(); }
        return writerCall(writer, 'recordRollback', { updateId, source });
      }
      case 'readExecution': return activation.readExecution(value.company, value.updateId);
      case 'handoff': return activation.handoff(value);
      case 'acquire': return activation.acquire(value);
      case 'activate': return activation.activate(value);
      case 'prepared': return stopped
        ? stoppedCall(value.previousWriter, source => source.prepared(value))
        : writerCall(value.previousWriter, 'prepared', value);
      case 'writer': return writerCall(value.writer, value.action, value.value, message.signal);
      case 'inspect': {
        const writers: WriterIdentity[] = [];
        const initial: CompanyAddress[] = [];
        const merges: { company: CompanyAddress; actionId: string; repository: string; updateId?: string; retentionOwner?: string }[] = [];
        const publications: { ticket: UpdateTicket; candidate: BuildRef; initiatingRoleId: string }[] = [];
        for (const { db, company } of companyDatabases()) {
          const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.writer' AND id='current'").get();
          if (row) writers.push(JSON.parse(String(row.value_json)));
          else initial.push(company);
          const pending = db.prepare(`SELECT r.id, a.value_json ->> '$.binding.target.pullRequest.repository' AS repository,
              h.value_json ->> '$.job.engineLaunchId' AS owner, t.value_json ->> '$.updateId' AS updateId
            FROM current_rows r JOIN current_rows a ON a.domain='approvals.action' AND a.id=r.id
            JOIN current_rows d ON d.domain='approvals.mergeBranch' AND d.id=r.id
              AND d.value_json ->> '$.defaultBranch'=a.value_json ->> '$.binding.target.targetBranch'
            LEFT JOIN current_rows s ON s.domain='runtime.buildStatus' AND s.id=r.id
            LEFT JOIN current_rows t ON t.domain='runtime.updateTicket' AND t.id=r.value_json ->> '$.consumptionId'
            LEFT JOIN current_rows b ON b.domain='runtime.build' AND b.id=t.value_json ->> '$.updateId'
            LEFT JOIN current_rows h ON h.domain='backups.retention' AND h.id='company'
            WHERE r.domain='approvals.result' AND r.value_json ->> '$.state'='confirmed'
              AND a.value_json ->> '$.binding.target.kind'='pullRequestMerge' AND b.id IS NULL
              AND s.value_json ->> '$.status.stage' IS NOT 'failed'
            ORDER BY r.commit_sequence`);
          for (const merge of pending.iterate()) merges.push({ company, actionId: String(merge.id), repository: String(merge.repository),
            ...(typeof merge.updateId === 'string' && { updateId: merge.updateId }),
            ...(typeof merge.owner === 'string' && { retentionOwner: merge.owner }) });
          const builds = db.prepare(`SELECT b.value_json AS build,t.value_json AS ticket,
            a.value_json ->> '$.binding.mailbox.role.roleId' AS role FROM current_rows b
            JOIN current_rows t ON t.domain='runtime.updateTicket' AND t.value_json ->> '$.updateId'=b.id
            JOIN current_rows a ON a.domain='approvals.action' AND a.id=t.value_json ->> '$.mergeReceipt.actionId'
            WHERE b.domain='runtime.build' ORDER BY b.commit_sequence`);
          for (const pub of builds.all()) publications.push({ ticket: JSON.parse(String(pub.ticket)),
            candidate: JSON.parse(String(pub.build)).manifest.build, initiatingRoleId: String(pub.role) });
        }
        return { writers, initial, merges, publications };
      }
      case 'manifest': return manifestAt(value.directory);
      default: throw new Error('Unknown supervisor control request');
    }
  }
  port.on('message', ({ id, ...message }) => {
    void handle(message).then(result => port.postMessage({ id, result }), error => port.postMessage({ id, error }));
  });
}
const validSignedPlatformBuild = updateValidator('#/definitions/SignedPlatformBuild');
const validSignedBuild = updateValidator('#/definitions/SignedBuild');
