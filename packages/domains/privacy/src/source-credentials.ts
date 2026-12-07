import { readExecutionScope, type ExecutionScope, type InstanceAddress, type RoleAddress } from '@rawdesk/contracts/base';
import { grantRef, type CredentialScope, type PrivacyReader } from './grant.js';

export function sourceCredentials(
  tx: PrivacyReader, role: RoleAddress, scope: ExecutionScope, execution: InstanceAddress, requested: readonly string[],
) {
  const { worldId, deviceId, instanceId } = tx.world;
  if (role.worldId !== worldId || role.deviceId !== deviceId || role.instanceId !== instanceId ||
      scope.worldId !== worldId) throw new Error('Source credential scope differs from the world');
  const owner = readExecutionScope(worldId, scope);
  return requested.flatMap(credentialRef => {
    const target: CredentialScope = { ...owner, execution, credentialRef };
    const grant = tx.readRow(grantRef(target));
    return grant?.value.granted === true ? [{ target, version: grant.version }] : [];
  });
}
