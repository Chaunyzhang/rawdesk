import { createHash } from 'node:crypto';
import type {
  CommandError, CompanyAddress, CreateCompanyRequest, CreatedOrganization, InstanceAddress, MessageAuthor, RoleAddress,
} from '@rawdesk/contracts/base';
import type { OrganizationRelation } from '@rawdesk/contracts/organization';

export type CompanyPreset = {
  id: string;
  version: number;
  businessKey: string;
  roles: string[];
  relations: { kind: string; from: string; to: string }[];
};

export type PresetRole = {
  key: string;
  displayName: string;
  scope: string;
  responsibility: string;
  contextHint: string;
  escalationHint: string;
  permissionTags: string[];
  terminal: boolean;
};

type CreationCaller = {
  source: InstanceAddress;
  principal: MessageAuthor['kind'];
  subjectId: string;
  sourceGeneration: number;
};

// Resolve before opening the company DB. A replay from the same authenticated
// source must reach the same company and hence the same command receipt.
export function companyAddressFor(command: CreateCompanyRequest, caller: CreationCaller): CompanyAddress {
  const { deviceId, instanceId } = command.target;
  const creationKey = [deviceId, instanceId, caller.source.deviceId, caller.principal,
    caller.subjectId, caller.sourceGeneration, command.commandId];
  const companyId = createHash('sha256').update(JSON.stringify(creationKey)).digest('hex');
  return { deviceId, instanceId, companyId };
}

function initialRow(domain: string, id: string, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } };
}

// Read the manifest and its named roles before entering the writer transaction.
export function applyPreset(
  command: CreateCompanyRequest, caller: CreationCaller,
  preset: CompanyPreset, definitions: readonly PresetRole[],
) {
  const invalidPreset = (location: string, message: string) => Object.assign(new Error(message), {
    code: 'INVALID_ARGUMENT', location, retry: 'correctInput', correlationId: command.commandId,
  } satisfies CommandError);
  const company = companyAddressFor(command, caller);
  const { workspace } = command.params;
  if (preset.roles.length === 0) throw invalidPreset('preset.roles', 'A company preset needs a source role for its owner inbox');
  const byKey = new Map(definitions.map(role => [role.key, role]));
  const addresses = new Map<string, RoleAddress>();
  const roles = preset.roles.map(key => {
    const role = byKey.get(key);
    if (!role || addresses.has(key)) throw invalidPreset('preset.roles', `Invalid preset role: ${key}`);
    const address = { ...company, roleId: key };
    addresses.set(key, address);
    return { ...role, address };
  });
  const result: CreatedOrganization = {
    company, version: 1, workspace, roles: roles.map(({ address, displayName }) => ({ address, displayName })),
  };
  const relations: OrganizationRelation[] = preset.relations.map(edge => {
    if (!addresses.has(edge.from) || !addresses.has(edge.to)) {
      throw invalidPreset('preset.relations', 'Unknown role in preset relation');
    }
    return { relationId: JSON.stringify([edge.kind, edge.from, edge.to]), kind: edge.kind,
      from: { kind: 'role', id: edge.from }, to: { kind: 'role', id: edge.to } };
  });
  if (new Set(relations.map(edge => edge.relationId)).size !== relations.length) {
    throw invalidPreset('preset.relations', 'Duplicate preset relation');
  }
  const rows = [
    initialRow('organization.company', company.companyId, {
      company, presetId: preset.id, presetVersion: preset.version, businessId: preset.businessKey,
      roleIds: roles.map(role => role.address.roleId), office: workspace,
      organization: { archived: false, values: { executionScope: { scope: 'company', companyId: company.companyId },
        office: workspace, relations } },
    }),
    initialRow('organization.business', preset.businessKey, { company, workspace }),
    ...roles.map(role => initialRow('organization.role', role.address.roleId, {
      ...role, presetId: preset.id, presetVersion: preset.version,
      ...(role.scope === 'company' ? {} : { businessId: preset.businessKey }),
    })),
    ...relations.map(edge => initialRow('organization.relation', edge.relationId, {
      kind: edge.kind, from: addresses.get(edge.from.id), to: addresses.get(edge.to.id), presetVersion: preset.version,
    })),
  ];
  const events = [{
    eventId: JSON.stringify(['organization.created', company.companyId]), kind: 'organization.created',
    target: company, commandId: command.commandId, data: { presetId: preset.id, presetVersion: preset.version },
  }];
  return { result, changes: { rows, events } };
}
