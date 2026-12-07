import { parseWorldPreset, type ParsedWorldPreset } from '../../../src/world-preset.js';

/**
 * Unpublished test-only world preset: world root, zero nodes, zero supervision edges,
 * two peer roles, budget at world only, credentials explicitly carried on the world root.
 */
export const minimalPeerWorldPreset: ParsedWorldPreset = parseWorldPreset({
  id: 'test-flat',
  version: 1,
  nodeKinds: [],
  budgetNodeKinds: [],
  credentialNodeKinds: [],
  credentialRoot: 'world',
  nodes: [],
  roles: [
    {
      key: 'peer-a',
      displayName: 'Peer A',
      responsibility: '同级协作岗位甲，直接按消息与原单协作。',
      prompt: '在世界范围内与同级岗位协作，不假设存在业务节点或上下级边。',
      terminal: false,
    },
    {
      key: 'peer-b',
      displayName: 'Peer B',
      executionScope: { kind: 'world' },
      responsibility: '同级协作岗位乙，直接按消息与原单协作。',
      prompt: '在世界范围内与同级岗位协作，不假设存在业务节点或上下级边。',
      terminal: false,
    },
  ],
  relations: [],
});

/** Test-only manifest covering separate budget-only, credential-only, dual-carrier, and grouping node kinds. */
export const multiCarrierWorldPreset: ParsedWorldPreset = parseWorldPreset({
  id: 'test-multi-carrier',
  version: 1,
  nodeKinds: ['business', 'department', 'budget-only', 'credential-only'],
  budgetNodeKinds: ['business', 'budget-only'],
  credentialNodeKinds: ['business', 'credential-only'],
  nodes: [
    {
      key: 'biz',
      nodeKind: 'business',
      displayName: '主业务',
    },
    {
      key: 'dept',
      nodeKind: 'department',
      displayName: '分组部门',
      executionScope: { kind: 'node', nodeKey: 'biz' },
    },
    {
      key: 'cost-center',
      nodeKind: 'budget-only',
      displayName: '预算池',
    },
    {
      key: 'vault-scope',
      nodeKind: 'credential-only',
      displayName: '凭据域',
    },
  ],
  roles: [
    {
      key: 'operator',
      displayName: '执行岗',
      executionScope: { kind: 'node', nodeKey: 'biz' },
    },
  ],
  relations: [
    {
      key: 'dept-operator',
      kind: 'member',
      from: { kind: 'node', key: 'dept' },
      to: { kind: 'role', key: 'operator' },
      responsibility: '部门协作分工',
    },
  ],
});
