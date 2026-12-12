import { expect, it } from 'vitest';
import { permissionMode } from '../../src/ui/features/desk/permission-modes.js';

const vendor = { displayName: 'Vendor mode', description: 'Run tools.', asks: true };

it('localizes each known permission mode by driver and key', () => {
  for (const [driver, keys] of Object.entries({
    claude: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
    codex: ['read-only', 'auto', 'full-access'],
    agy: ['default', 'accept-edits', 'plan', 'auto', 'full-access'],
  })) {
    for (const mode of keys) {
      const label = permissionMode(driver, { ...vendor, mode });
      expect(label.name).toMatch(/\p{Script=Han}/u);
      expect(label.description).toMatch(/\p{Script=Han}/u);
    }
  }
});

it('keeps only the vendor name for a mode unknown to this driver', () => {
  expect(permissionMode('codex', { ...vendor, mode: 'plan' })).toEqual({ mode: 'plan', name: 'Vendor mode', asks: true });
});
