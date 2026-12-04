import type { ExecutionScope, InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import { grantRef, type CredentialScope, type PrivacyReader } from './grant.js';

export function sourceCredentials(
  tx: PrivacyReader, role: RoleAddress, scope: ExecutionScope, execution: InstanceAddress, requested: readonly string[],
) {
  const { companyId, deviceId, instanceId } = tx.company;
  if (role.companyId !== companyId || role.deviceId !== deviceId || role.instanceId !== instanceId ||
      scope.companyId !== companyId) throw new Error('Source credential scope differs from the company');
  if (scope.scope !== 'business' || !scope.businessId) return [];
  return requested.flatMap(credentialRef => {
    const target: CredentialScope = { businessId: scope.businessId!, execution, credentialRef };
    const grant = tx.readRow(grantRef(target));
    return grant?.value.granted === true ? [{ target, version: grant.version }] : [];
  });
}
