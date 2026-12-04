import type { FailedReceipt, Receipt, WorkspaceRef } from '@rawdesk/contracts/base';
import type { InstalledSkillVersion } from '@rawdesk/contracts/organization';
import type { SessionToken } from '@rawdesk/contracts/work';
import { currentSkillVersion, publishSkillVersion, skillPackageRef } from '@rawdesk/extensions/skills';
import { hasRole } from '@rawdesk/organization/workers';
import { execute, type CommandHandler } from './execute.js';
import { skillVersionRef, type OrganizationRequest, type SkillVersionReadPort } from './organization-ports.js';
import type { AuthenticatedCaller, TransactionPort } from './ports.js';
import { sameInstance } from './session-caller.js';

type SkillMethod = 'extensions.installSkill' | 'extensions.updateSkill' | 'extensions.shareSkill';
type SkillRequest = OrganizationRequest<SkillMethod>;
type SkillCaller = AuthenticatedCaller & { session?: SessionToken };
type PreparedSkill = Omit<InstalledSkillVersion, 'source' | 'roleIds'>;

export interface SkillPackagePort {
  prepare(source: WorkspaceRef, packageId?: string): Promise<PreparedSkill>;
  share(installed: InstalledSkillVersion, destination: WorkspaceRef): Promise<void>;
}

export const skillVersions: SkillVersionReadPort = {
  read(tx, skill) {
    return tx.readRow(skillVersionRef(skill))?.value as InstalledSkillVersion | undefined;
  },
};

const retry = {
  ACCESS_DENIED: 'none',
  INVALID_ARGUMENT: 'correctInput',
  NOT_FOUND: 'correctInput',
  WRITE_CONFLICT: 'reconcileFirst',
  EXTERNAL_UNAVAILABLE: 'sameCommand',
} as const;

function failed(command: SkillRequest, code: keyof typeof retry, location: string): FailedReceipt {
  return { commandId: command.commandId, status: 'failed',
    error: { correlationId: command.commandId, code, location, retry: retry[code] } };
}

function allowed(command: SkillRequest, caller: SkillCaller) {
  if (caller.principal === 'owner') return sameInstance(caller.source, command.target);
  const session = caller.session;
  return caller.principal === 'role' && session !== undefined &&
    sameInstance(session.role, command.target) && session.role.companyId === command.target.companyId &&
    session.role.roleId === caller.subjectId && session.occupancyGeneration === caller.sourceGeneration;
}

export function skillCommands(writer: TransactionPort, packages: SkillPackagePort) {
  return async function perform(command: SkillRequest, caller: SkillCaller): Promise<Receipt> {
    if (!allowed(command, caller)) return failed(command, 'ACCESS_DENIED', 'caller');
    const sharing = command.method === 'extensions.shareSkill';
    const updating = command.method === 'extensions.updateSkill';
    const location = sharing ? 'params.destination' : 'params.source';
    const conditional = updating
      ? { versionedRow: () => skillPackageRef(command.params.packageId) }
      : {};
    let prepare: (() => Promise<CommandHandler>) | undefined;

    // Use the normal writer to check authority, command replay and CAS before any file I/O.
    // A fresh request sets up preparation and leaves this transaction without writing.
    const previous = execute(writer, command, caller, {
      ...conditional,
      decide(tx) {
        if (sharing) {
          const { skill, destination } = command.params;
          const installed = skillVersions.read(tx, skill);
          if (!installed) return failed(command, 'NOT_FOUND', 'params.skill');
          prepare = async () => {
            await packages.share(installed, destination);
            return { decide: () => ({ changes: {}, status: 'applied',
              result: { skill, digest: installed.digest, destination } }) };
          };
        } else {
          const { source, roleIds } = command.params;
          const packageId = updating ? command.params.packageId : undefined;
          if (packageId !== undefined && !currentSkillVersion(tx, packageId)) {
            return failed(command, 'NOT_FOUND', 'params.packageId');
          }
          if (roleIds?.some(roleId => !hasRole(tx, { ...tx.company, roleId }))) {
            return failed(command, 'INVALID_ARGUMENT', 'params.roleIds');
          }
          prepare = async () => {
            const prepared = await packages.prepare(source, packageId);
            return { ...conditional, decide(currentTx) {
              const current = currentSkillVersion(currentTx, prepared.packageId);
              const roleIdsBefore = current && skillVersions.read(currentTx, current)?.roleIds;
              const version: InstalledSkillVersion = { ...prepared, source, roleIds: roleIds ?? roleIdsBefore ?? [] };
              if (roleIds?.some(roleId => !hasRole(currentTx, { ...currentTx.company, roleId }))) {
                return failed(command, 'INVALID_ARGUMENT', 'params.roleIds');
              }
              const changes = publishSkillVersion(currentTx, skillVersionRef(version), version, updating);
              if ('error' in changes) return failed(command, changes.error, 'skill.version');
              return { changes, result: version, status: 'applied' };
            } };
          };
        }
        return failed(command, 'EXTERNAL_UNAVAILABLE', location);
      },
    });
    if (!prepare) return previous;

    let handler: CommandHandler;
    try {
      handler = await prepare();
    } catch (error) {
      const problem = error as (NodeJS.ErrnoException & { location?: string }) | undefined;
      const code = problem?.code;
      const detail = problem?.location ?? location;
      if (code === 'INVALID_ARGUMENT' || code === 'WRITE_CONFLICT' || code === 'NOT_FOUND') {
        return failed(command, code, detail);
      }
      if (code === 'ENOENT' && !sharing) return failed(command, 'NOT_FOUND', location);
      return failed(command, 'EXTERNAL_UNAVAILABLE', detail);
    }
    return execute(writer, command, caller, handler);
  };
}
