import type { ExecutionScope, InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import { grantRef, type CredentialScope, type PrivacyReader } from './grant.js';

export function sourceCredentials(
  tx: PrivacyReader, role: RoleAddress, scope: ExecutionScope, execution: InstanceAddress, requested: readonly string[],
) {
  const { worldId, deviceId, instanceId } = tx.world;
  if (role.worldId !== worldId || role.deviceId !== deviceId || role.instanceId !== instanceId ||
      scope.worldId !== worldId) throw new Error('Source credential scope differs from the world');
  if (scope.scope !== 'business' || !scope.businessId) return [];
  return requested.flatMap(credentialRef => {
    const target: CredentialScope = { businessId: scope.businessId!, execution, credentialRef };
    const grant = tx.readRow(grantRef(target));
    return grant?.value.granted === true ? [{ target, version: grant.version }] : [];
  });
}
