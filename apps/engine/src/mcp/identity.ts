import type { InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { checkInboundHeader, type AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens, sameInstance, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { SessionCallPort } from '@rawdesk/command-runtime/work-ports';
import { getValidator } from '@rawdesk/contracts/tree/validate';
import type { MCPRequest } from '@rawdesk/contracts/tree';
import { localFailure } from '@rawdesk/device-transport/local';

export function createSessionIdentity(
  readToken: (digest: string) => SessionToken | undefined,
  generationDigests: (tx: TransactionReader, role: RoleAddress, generation: number) => Iterable<string>,
) {
  return {
    authenticate(digest, peer) {
      const token = readToken(digest);
      if (token && !token.revoked && sameInstance(token.execution, peer)) return token;
    },
    revoke(tx, role, generation) {
      return revokeSessionTokens(tx, generationDigests(tx, role, generation));
    },
  } satisfies Pick<SessionCallPort, 'authenticate' | 'revoke'>;
}

export function authenticateSession(identity: Pick<SessionCallPort, 'authenticate'>, secret: string,
  peer: InstanceAddress, local: InstanceAddress, commandId: string) {
  const session = identity.authenticate(sessionDigest(secret), peer);
  if (!session) throw localFailure('ACCESS_DENIED', commandId);
  if (!sameInstance(session.role, local)) throw localFailure('INSTANCE_MISMATCH', commandId);
  return session;
}

const validateFrame = getValidator('#/definitions/McpRequest');
export function checkProxyRequest(link: AuthenticatedRoundLink, request: MCPRequest) {
  const id = request?.commandId;
  if (!validateFrame(request)) throw localFailure('INVALID_ARGUMENT', id);
  const invalid = checkInboundHeader(link, request.header);
  if (invalid) throw localFailure(invalid, request.commandId);
}
