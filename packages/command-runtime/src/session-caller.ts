import { createHash, randomBytes } from 'node:crypto';
import type { CommandError, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from './ports.js';

export const tokenRef = (id: string) => ({ domain: 'session.token', id });
export const sessionDigest = (secret: string) => createHash('sha256').update(secret).digest('hex');

type TokenBinding = Omit<SessionToken<'wire'>, 'tokenDigest' | 'revoked'>;

export function registerSessionToken(binding: TokenBinding, tokenDigest: string): DomainChanges {
  const value: SessionToken<'wire'> = { ...binding, tokenDigest, revoked: false };
  return { rows: [{ ref: tokenRef(tokenDigest), expectedVersion: 0, next: { version: 1, value } }] };
}

export function issueSessionToken(binding: TokenBinding) {
  const secret = randomBytes(32).toString('base64url');
  return { secret, changes: registerSessionToken(binding, sessionDigest(secret)) };
}

export function sameInstance(left: InstanceAddress, right: InstanceAddress) {
  return left.deviceId === right.deviceId && left.instanceId === right.instanceId;
}

export function isLocalOwner(caller: AuthenticatedCaller, instance: InstanceAddress) {
  return caller.principal === 'owner' && sameInstance(caller.source, instance);
}

// Supply the generation's digest keys from the same company writer transaction as the release.
export function revokeSessionTokens(tx: TransactionReader, digests: Iterable<string>, sessionId?: string): DomainChanges {
  const rows = [];
  for (const digest of digests) {
    const ref = tokenRef(digest);
    const row = tx.readRow(ref)!;
    if (sessionId !== undefined && (row.value.sessionId !== sessionId || row.value.revoked)) continue;
    rows.push({ ref, expectedVersion: row.version, next: { version: row.version + 1, value: { ...row.value, revoked: true } } });
  }
  return { rows };
}

export function sessionCaller<Token extends SessionToken<'wire'>>(session: Token) {
  return {
    source: session.execution, principal: 'role' as const, subjectId: session.role.roleId,
    sourceGeneration: session.occupancyGeneration, session,
  } satisfies AuthenticatedCaller & { session: SessionToken<'wire'> };
}

// Install on the writer so a queued command cannot overtake a committed generation revocation.
export function checkSessionWrite(tx: TransactionReader, command: WireCommandEnvelope, caller: AuthenticatedCaller) {
  if (!('session' in caller)) return;
  const binding = caller.session as SessionToken<'wire'>;
  const current = tx.readRow(tokenRef(binding.tokenDigest))?.value as SessionToken<'wire'> | undefined;
  if (!current || current.revoked || !sameInstance(current.role, tx.company) ||
      current.role.companyId !== tx.company.companyId) {
    const error: CommandError = { code: 'ACCESS_DENIED', location: 'session', correlationId: command.commandId, retry: 'none' };
    throw { error };
  }
}
