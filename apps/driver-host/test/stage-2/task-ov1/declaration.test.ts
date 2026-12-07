import { expect, it } from 'vitest';
import { installedDriver } from '../../../src/installed-runtime.js';

it('declares only the resource and probe policies supported by the installed driver', () => {
  expect(installedDriver('agy')).toMatchObject({ sharedHost: true, coldStartSerialization: true,
    singleDeviceSubscription: true, boundUsageProbe: true });
  expect(installedDriver('claude')).toMatchObject({ sharedHost: true, coldStartSerialization: false,
    singleDeviceSubscription: false, boundUsageProbe: false });
  expect(installedDriver('codex')).toMatchObject({ sharedHost: true, coldStartSerialization: false,
    singleDeviceSubscription: false, boundUsageProbe: false });
  expect(installedDriver('fixture')).toMatchObject({ sharedHost: false });
});
