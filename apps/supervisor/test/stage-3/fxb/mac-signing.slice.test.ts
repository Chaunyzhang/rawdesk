import { it } from 'vitest';
import { testUpdater } from '../../../../../packages/system-integrations/test/install/updater-proof.js';

it.runIf(process.platform === 'darwin')('requires bin/rawdesk_owner.node in the macOS signing plan', async () => {
  await testUpdater('testSigningPlanRequiresDeviceAddon');
});
