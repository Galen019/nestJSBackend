/**
 * Unit suite for the tracing preload.
 *
 * - starts tracing when imported with OTEL_ENABLED=true
 * - stays inert when OTEL_ENABLED=false
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeSDK } from '@opentelemetry/sdk-node';

vi.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: vi.fn(function NodeSDKMock() {
    return {
      start: vi.fn(),
      shutdown: vi.fn(async () => undefined),
    };
  }),
}));

describe('tracing preload', () => {
  const savedEnv = { ...process.env };

  afterEach(async () => {
    const { shutdownTracing } = await import('../tracing');
    await shutdownTracing();
    process.env = { ...savedEnv };
    vi.mocked(NodeSDK).mockClear();
    vi.resetModules();
  });

  it('initializes tracing on import when enabled', async () => {
    process.env.OTEL_ENABLED = 'true';
    const { isTracingStarted } = await import('../tracing');

    await import('./install');

    expect(isTracingStarted()).toBe(true);
    expect(NodeSDK).toHaveBeenCalledOnce();
  });

  it('stays inert on import when disabled', async () => {
    process.env.OTEL_ENABLED = 'false';
    const { isTracingStarted } = await import('../tracing');

    await import('./install');

    expect(isTracingStarted()).toBe(false);
    expect(NodeSDK).not.toHaveBeenCalled();
  });
});
