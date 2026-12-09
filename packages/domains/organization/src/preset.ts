import { createHash } from 'node:crypto';
import type {
  ActivityEvent, CreateWorldRequest, CreatedOrganization, InstanceAddress, MessageAuthor, WorldAddress, WorkspaceRef,
} from '@rawdesk/contracts/base';
import {
  instantiateWorldPreset,
  loadWorldPresetDirectory,
  presetConfigDocument,
  parseWorldPreset,
  toContractProvenance,
  type InstantiatedWorldPreset,
  type ParsedWorldPreset,
  type WorldPreset,
} from './world-preset.js';

export type { InstantiatedWorldPreset, ParsedWorldPreset, WorldPreset };
export { loadWorldPresetDirectory, parseWorldPreset, presetConfigDocument };

type CreationCaller = {
  source: InstanceAddress;
  principal: MessageAuthor['kind'];
  subjectId: string;
  sourceGeneration: number;
};

// Resolve before opening the world DB. A replay from the same authenticated
// source must reach the same world and hence the same command receipt.
export function worldAddressFor(command: CreateWorldRequest, caller: CreationCaller): WorldAddress {
  const { deviceId, instanceId } = command.target;
  const creationKey = [deviceId, instanceId, caller.source.deviceId, caller.principal,
    caller.subjectId, caller.sourceGeneration, command.commandId];
  const worldId = createHash('sha256').update(JSON.stringify(creationKey)).digest('hex');
  return { deviceId, instanceId, worldId };
}

/** Instantiate a WorldPreset into the world creation receipt and initial row writes. */
export function applyWorldPreset(
  command: CreateWorldRequest,
  caller: CreationCaller,
  preset: WorldPreset,
): {
  result: CreatedOrganization & { workspace: WorkspaceRef };
  changes: { rows: InstantiatedWorldPreset['rows']; events: Omit<ActivityEvent, 'commitSequence'>[] };
  instantiated: InstantiatedWorldPreset;
} {
  const world = worldAddressFor(command, caller);
  const { workspace } = command.params;
  const instantiated = instantiateWorldPreset(preset, { world, office: workspace });
  const installedPresets = instantiated.world.installedPresets.map(entry => ({
    presetId: entry.presetId,
    version: entry.version,
    manifest: entry.manifest,
  }));
  const relationProvenances = instantiated.relations.map(edge => ({
    relation: edge.relation,
    ...edge.provenance,
  }));
  const objects = [
    {
      ...instantiated.world.organization,
      provenance: toContractProvenance({
        kind: 'world',
        worldId: world.worldId,
        builtinRawRoleId: instantiated.world.builtinRawRoleId,
        installedPresets: installedPresets.map(({ presetId, version }) => ({ presetId, version })),
      }),
    },
    {
      ...instantiated.raw.organization,
      provenance: toContractProvenance({
        kind: 'role',
        roleId: instantiated.raw.id,
        origin: 'builtin',
        owner: 'world',
        ...(instantiated.raw.overlayProvenance !== undefined && { rawOverlay: instantiated.raw.overlayProvenance }),
      }),
    },
    ...instantiated.nodes.map(node => ({ ...node.organization, provenance: toContractProvenance(node.provenance) })),
    ...instantiated.roles.map(role => ({ ...role.organization, provenance: toContractProvenance(role.provenance) })),
  ];
  const roles: CreatedOrganization['roles'] = [
    { address: instantiated.raw.address, displayName: instantiated.raw.organization.values.displayName! },
    ...instantiated.roles.map(role => ({ address: role.address, displayName: role.organization.values.displayName! })),
  ];
  const result: CreatedOrganization & { workspace: WorkspaceRef } = {
    world,
    version: 1,
    workspace,
    roles,
    structure: {
      objects,
      installedPresets,
      ...(relationProvenances.length > 0 && { relationProvenances }),
    },
  };
  const events: Omit<ActivityEvent, 'commitSequence'>[] = [{
    eventId: JSON.stringify(['organization.created', world.worldId]),
    kind: 'organization.created',
    target: world,
    commandId: command.commandId,
    data: { presetId: instantiated.preset.id, presetVersion: instantiated.preset.version },
  }];
  return { result, changes: { rows: instantiated.rows, events }, instantiated };
}
