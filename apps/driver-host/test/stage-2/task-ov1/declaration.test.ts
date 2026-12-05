import { expect, it } from 'vitest';
import { installedDriver } from '../../../src/installed-runtime.js';

it('declares only the resource and probe policies supported by the installed driver', () => {
  expect(installedDriver('agy')).toMatchObject({ sharedHost: true, legacySharedHost: true, coldStartSerialization: true,
    singleDeviceSubscription: true, boundUsageProbe: true, legacyConfig: false });
  expect(installedDriver('claude')).toMatchObject({ sharedHost: true, legacySharedHost: false, coldStartSerialization: false,
    singleDeviceSubscription: false, boundUsageProbe: false, legacyConfig: true });
  expect(installedDriver('codex')).toMatchObject({ sharedHost: true, legacySharedHost: true, coldStartSerialization: false,
    singleDeviceSubscription: false, boundUsageProbe: false, legacyConfig: false });
  expect(installedDriver('fixture')).toMatchObject({ sharedHost: false });
});
