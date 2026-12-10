import { PluginRegistryError } from '@rawdesk/extensions/registry';
import { describe, expect, it } from 'vitest';
import { pluginErrorReceipt } from '../../src/runtime/world-runtime.js';

describe('plugin error receipt correlation', () => {
  it('binds correlationId to commandId on thrown error objects from plugins', () => {
    const templateFailure = {
      error: {
        code: 'INVALID_ARGUMENT' as const,
        location: 'params.input.nodeId',
        correlationId: 'params.input.nodeId',
        retry: 'correctInput' as const,
      },
      hint: 'Check nodeId.',
    };

    const receipt = pluginErrorReceipt('cmd-plugin-42', templateFailure);
    expect(receipt).toEqual({
      commandId: 'cmd-plugin-42',
      status: 'failed',
      error: {
        code: 'INVALID_ARGUMENT',
        location: 'params.input.nodeId',
        correlationId: 'cmd-plugin-42',
        retry: 'correctInput',
      },
      hint: 'Check nodeId.',
    });
    // Must not mutate the original error object shared by caller/plugin.
    expect(templateFailure.error.correlationId).toBe('params.input.nodeId');
  });

  it('keeps commandId correlation for PluginRegistryError and local failure fallback', () => {
    const registryErr = new PluginRegistryError('ACCESS_DENIED', 'plugin.permissions', 'Denied', 'Needs approval');
    expect(pluginErrorReceipt('cmd-reg-1', registryErr)).toEqual({
      commandId: 'cmd-reg-1',
      status: 'failed',
      error: {
        code: 'ACCESS_DENIED',
        location: 'plugin.permissions',
        correlationId: 'cmd-reg-1',
        retry: 'none',
      },
      hint: 'Needs approval',
    });

    const fallback = pluginErrorReceipt('cmd-unknown-2', new Error('unexpected'));
    expect(fallback.status).toBe('failed');
    expect(fallback.commandId).toBe('cmd-unknown-2');
    expect(fallback.error.correlationId).toBe('cmd-unknown-2');
    expect(fallback.error.code).toBe('INVALID_ARGUMENT');
  });
});
