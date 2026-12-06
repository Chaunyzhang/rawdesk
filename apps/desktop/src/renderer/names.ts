import type { CompanyAddress, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';

// A role or worker is shown by its name. Only when another one has the same name is its role id added, to tell them apart.
// A role id found in no list stays as it is: there is no name to show for it.
export function roleName(roles: readonly RoleSummary[], role: Pick<RoleAddress, 'roleId'>): string {
  const found = roles.find(summary => summary.address.roleId === role.roleId);
  if (!found) return role.roleId;
  const twin = roles.some(summary => summary.displayName === found.displayName && summary.address.roleId !== role.roleId);
  return twin ? `${found.displayName} · ${role.roleId}` : found.displayName;
}

// The name a chat heading and its input box show for an address, by the same rule.
export const summaryOf = (roles: readonly RoleSummary[], address: RoleAddress): RoleSummary =>
  ({ address, displayName: roleName(roles, address) });

// The worker list as read for one company. A list read for another company is never used.
export interface WorkerNames {
  companyKey: string;
  workers: readonly RoleSummary[];
}

export const companyKey = ({ deviceId, instanceId, companyId }: CompanyAddress) => JSON.stringify([deviceId, instanceId, companyId]);

// The roster and the temporary workers of the company on screen, each role once.
export function namedRoles(roles: readonly RoleSummary[], read: WorkerNames | undefined, company: CompanyAddress | undefined): RoleSummary[] {
  const workers = read && company && read.companyKey === companyKey(company) ? read.workers : [];
  return [...roles, ...workers.filter(worker => !roles.some(role => role.address.roleId === worker.address.roleId))];
}

// The role a chat page shows. It is named from the current list, so a worker opened before its name was read gets its
// name once the list has it. A role in no list keeps the summary the page was opened with.
export function chatRole(named: readonly RoleSummary[], roleId: string | undefined, opened: RoleSummary | undefined): RoleSummary | undefined {
  const found = named.find(role => role.address.roleId === roleId);
  return found ? summaryOf(named, found.address) : opened;
}
