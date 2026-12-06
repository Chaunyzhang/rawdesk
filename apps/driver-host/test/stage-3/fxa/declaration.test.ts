import { expect, it } from 'vitest';
import { installedDriver } from '../../../src/installed-runtime.js';

it('declares the interpreter only for the driver that starts Node scripts', () => {
  expect(installedDriver('claude')).toMatchObject({ scriptEntryWithNode: true, legacyConfig: true });
  for (const id of ['agy', 'codex']) expect(installedDriver(id)).toMatchObject({ scriptEntryWithNode: false, legacyConfig: false });
});
