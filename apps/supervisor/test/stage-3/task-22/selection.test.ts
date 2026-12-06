import { expect, it } from 'vitest';

const { setStage3Environment } = await import(new URL('../../../../../scripts/stage-3-environment.mjs', import.meta.url).href) as {
  setStage3Environment(phase: string, values: Record<string, string | boolean>, env: Record<string, string>): number | undefined;
};

it('selects formal workloads only from this invocation and clears the prior test session', () => {
  const inherited = { PATH: 'node', RAWDESK_INSTANCE_ID: 'earlier-instance', RAWDESK_S3_SAMPLE: 'small',
    RAWDESK_S3_TREES: '2', RAWDESK_S3_HOT_PERCENT: '100', RAWDESK_S3_NATIVE_BUILD: '/earlier',
    RAWDESK_S3_BOOT_FIXTURE: '/fixture' };
  const attachment = { ...inherited };
  expect(setStage3Environment('attachment', {}, attachment)).toBeUndefined();
  expect(attachment).toEqual({ PATH: 'node' });

  const pressure = { ...inherited };
  expect(setStage3Environment('pressure', { machine: 'host', 'native-build': '/candidate' }, pressure)).toBe(50);
  expect(pressure).toEqual({ PATH: 'node', RAWDESK_S3_NATIVE_BUILD: '/candidate', RAWDESK_S3_TREES: '50' });

  const capacity = { ...inherited };
  expect(() => setStage3Environment('capacity', {}, capacity)).toThrow('--native-build');
  expect(setStage3Environment('capacity', { small: true, 'native-build': '/candidate' }, capacity)).toBe(2);
  expect(capacity).toEqual({ PATH: 'node', RAWDESK_S3_SAMPLE: 'small', RAWDESK_S3_BOOT_FIXTURE: '/fixture',
    RAWDESK_S3_NATIVE_BUILD: '/candidate', RAWDESK_S3_TREES: '2' });
});
