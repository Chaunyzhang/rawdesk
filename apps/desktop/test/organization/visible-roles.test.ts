import { afterEach, expect, it, vi } from 'vitest';
import { worlds } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { orgView, sidebarView } from '../../src/ui/features/desk/view.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('hides roles of an archived organization instead of moving them to RAW, and reports each once across snapshots', async () => {
  vi.useFakeTimers();
  const company = structuredClone(worlds.typical.organization.worlds[0]!);
  company.structure!.orgs![0]!.archived = true;
  const reports: unknown[] = [];
  const offline = async () => ({ ok: false });
  vi.stubGlobal('document', { visibilityState: 'hidden', addEventListener() {} });
  vi.stubGlobal('window', {
    rawdeskMail: { current: async () => ({ ok: true, value: { company } }), follow: () => () => {} },
    rawdeskOrganization: { query: async () => ({ ok: true, value: { worlds: [structuredClone(company)] } }) },
    rawdeskWork: { query: offline },
    rawdeskOwner: { inboxList: offline, systemMessages: offline },
    rawdeskCollaboration: { query: offline },
    rawdeskDiagnostics: { report: async (report: unknown) => reports.push(report) },
  });
  const desk = new RealDesk();
  await vi.advanceTimersByTimeAsync(1500);
  for (const view of [sidebarView(desk.world), orgView(desk.world)]) {
    expect(view.top.map((role) => role.id)).toEqual(['ceo']);
    expect(view.orgs.flatMap((org) => org.roles.map((role) => role.id))).toEqual(['b1-r0', 'b1-r1']);
  }
  expect(reports).toEqual(['b0-r0', 'b0-r1', 'b0-r2'].map((correlationId) => ({ kind: 'fault', segment: 'orphanRole', code: 'ORG_ARCHIVED', correlationId })));
});

it('excludes roles below a broken node chain even when their organization and cached chart still exist', () => {
  const world = structuredClone(worlds.typical);
  const objects = world.organization.worlds[0]!.structure!.objects;
  objects.find((obj) => obj.subject.id === 'business-0')!.parentId = 'missing';
  expect(sidebarView(world, 'org-0').orgs[0]!.roles).toEqual([]);
  expect(orgView(world).orgs[0]!.roles).toEqual([]);
});
