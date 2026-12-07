import { operations as devices } from '@rawdesk/contracts/devices/operations';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import { collaborationVariants } from '@rawdesk/command-runtime/collaboration-ports';
import { operations as accounting } from '@rawdesk/contracts/accounting/operations';
import { getValidator as priceValidator } from '@rawdesk/contracts/accounting/validate';
import { operations as base } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { operations as collaboration } from '@rawdesk/contracts/collaboration/operations';
import { getValidator as collaborationValidator } from '@rawdesk/contracts/collaboration/validate';
import { operations as organization } from '@rawdesk/contracts/organization/operations';
import { getValidator as organizationValidator } from '@rawdesk/contracts/organization/validate';
import { operations as harness } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { getValidator as interventionValidator } from '@rawdesk/contracts/intervention/validate';
import { operations as work } from '@rawdesk/contracts/work/operations';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';

// The collaboration branches include both the original inputs and the new variants.
const { 'conversation.send': _send, ...baseMethods } = base;
const { 'occupancy.interruptStatus': _status, 'conversation.deliveryStatus': _deliveryStatus, ...interventionMethods } = intervention;
export { accountingVariants } from '@rawdesk/command-runtime/pricing-ports';
export { getValidator as accountingValidator } from '@rawdesk/contracts/accounting/validate';
const { 'artifacts.read': _assetRead, 'artifacts.register': _assetRegister, 'assignments.deliver': _deliver, 'assignments.dispatch': _dispatch, 'assignments.read': _read, 'occupancy.close': _close, 'organization.spawnWorker': _spawn, ...workMethods } = work;
const { 'conversation.send': _variantSend, 'assignments.deliver': _variantDeliver, ...variants } = collaborationVariants;
export const publicGroups = [
  { operations: {
    'devices.status': devices['devices.status'],
    'devices.capabilities': devices['devices.capabilities'],
    'devices.attachVm': devices['devices.attachVm'],
    'devices.cancelMail': devices['devices.cancelMail'],
    'artifacts.read': devices['artifacts.read'],
    'artifacts.register': devices['artifacts.register'],
    'conversation.send': devices['conversation.send'],
    'conversation.deliveryStatus': devices['conversation.deliveryStatus'],
    'assignments.dispatch': devices['assignments.dispatch'],
    'assignments.deliver': devices['assignments.deliver'],
    'assignments.read': devices['assignments.read'],
    'devices.pair': devices['devices.pair'],
    'devices.unpair': devices['devices.unpair'],
    'workspaces.list': devices['workspaces.list'],
    'workspaces.find': devices['workspaces.find'],
    'workspaces.read': devices['workspaces.read'],
    'workspaces.write': devices['workspaces.write'],
    'workspaces.diff': devices['workspaces.diff'],
    'workspaces.transfer': devices['workspaces.transfer'],
    'workspaces.gitGraph': devices['workspaces.gitGraph'],
    'organization.spawnWorker': devices['organization.spawnWorker'],
    'occupancy.start': devices['occupancy.start'],
    'occupancy.replace': devices['occupancy.replace']
  }, getValidator: devicesValidator },
  { operations: accounting, getValidator: priceValidator },
  { operations: baseMethods, getValidator: baseValidator },
  { operations: interventionMethods, getValidator: interventionValidator },
  { operations: workMethods, getValidator: workValidator },
  { operations: organization, getValidator: organizationValidator },
  { operations: { ...collaboration, ...variants }, getValidator: collaborationValidator },
  { operations: {
    'occupancy.capacity': harness['occupancy.capacity'],
    'occupancy.capabilities': harness['occupancy.capabilities'],
    'occupancy.stopSubagent': harness['occupancy.stopSubagent'],
    'occupancy.close': harness['occupancy.close'],
    'occupancy.reset': harness['occupancy.reset'],
    'occupancy.recoveryStatus': harness['occupancy.recoveryStatus'],
    'occupancy.interruptStatus': harness['occupancy.interruptStatus'],
    'agents.login': harness['agents.login'],
    'occupancy.selectAgent': harness['occupancy.selectAgent'],
    'agents.rescan': harness['agents.rescan'],
    'agents.list': harness['agents.list'],
    'agents.bindings': harness['agents.bindings'],
    'occupancy.registerAccount': harness['occupancy.registerAccount'],
    'occupancy.bindAccount': harness['occupancy.bindAccount'], 'actions.reconcile': harness['actions.reconcile'],
  }, getValidator: harnessValidator },
];
