/**
 * Unit suite for the tracing bootstrap.
 *
 * - enable toggle (defaults, explicit values, garbage warns and stays enabled)
 * - health-request matching for the HTTP ignore hook
 * - HTTP instrumentation redacts the `key` query param on server spans
 * - Redis serialization keeps keys out of span attributes
 * - enabled `initTracing` registers Redis instrumentation with that serializer
 * - disabled `initTracing` stays a noop and never starts the SDK.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis';
import {
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_SERVICE_NAME,
  REDACTED_QUERY_PARAMS_SERVER,
  buildHttpInstrumentation,
  initTracing,
  isHealthRequest,
  isTracingStarted,
  parseEnabled,
  serializeRedisCommand,
  shutdownTracing,
} from './tracing';

vi.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: vi.fn(function NodeSDKMock() {
    return {
      start: vi.fn(),
      shutdown: vi.fn(async () => undefined),
    };
  }),
}));

describe('tracing enabled toggle', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is enabled by default', () => {
    expect(parseEnabled(undefined)).toBe(true);
    expect(parseEnabled('')).toBe(true);
    expect(parseEnabled('true')).toBe(true);
    expect(parseEnabled('1')).toBe(true);
    expect(parseEnabled('yes')).toBe(true);
  });

  it('is disabled by explicit values', () => {
    expect(parseEnabled('false')).toBe(false);
    expect(parseEnabled('FALSE')).toBe(false);
    expect(parseEnabled('0')).toBe(false);
    expect(parseEnabled('no')).toBe(false);
  });

  it('warns and stays enabled on garbage', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(parseEnabled('bogus')).toBe(true);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('bogus');
  });
});

describe('tracing query redaction', () => {
  it('redacts the redis key param on top of the SDK defaults', () => {
    expect(REDACTED_QUERY_PARAMS_SERVER).toContain('key');
    expect(REDACTED_QUERY_PARAMS_SERVER).toEqual(
      expect.arrayContaining([
        'sig',
        'Signature',
        'AWSAccessKeyId',
        'X-Goog-Signature',
        'X-Amz-Signature',
        'X-Amz-Credential',
        'X-Amz-Security-Token',
      ]),
    );
  });

  it('wires the redaction list and the health hook into the instrumentation', () => {
    const config = buildHttpInstrumentation().getConfig();

    expect(config.redactedQueryParamsServer).toEqual([
      ...REDACTED_QUERY_PARAMS_SERVER,
    ]);
    expect(typeof config.ignoreIncomingRequestHook).toBe('function');
  });

  it('keeps Redis keys out of serialized span attributes', () => {
    expect(serializeRedisCommand('GET')).toBe('GET');
    expect(serializeRedisCommand('SET')).toBe('SET');
  });
});

describe('tracing health exclusion', () => {
  it('matches only the live and ready probes', () => {
    expect(isHealthRequest('/health/live')).toBe(true);
    expect(isHealthRequest('/health/live/')).toBe(true);
    expect(isHealthRequest('/health/live?full=1')).toBe(true);
    expect(isHealthRequest('/health/ready')).toBe(true);
    expect(isHealthRequest('/health/ready/')).toBe(true);
    expect(isHealthRequest('/health/ready?full=1')).toBe(true);
  });

  it('rejects bare health paths, other routes, and odd input', () => {
    expect(isHealthRequest('/health')).toBe(false);
    expect(isHealthRequest('/health/')).toBe(false);
    expect(isHealthRequest('/health/details')).toBe(false);
    expect(isHealthRequest('/redis?key=a')).toBe(false);
    expect(isHealthRequest('/healthz')).toBe(false);
    expect(isHealthRequest('/api/health')).toBe(false);
    expect(isHealthRequest(undefined)).toBe(false);
    expect(isHealthRequest('')).toBe(false);
    expect(isHealthRequest(':::')).toBe(false);
  });
});

describe('tracing lifecycle', () => {
  const savedEnv = { ...process.env };

  afterEach(async () => {
    process.env = { ...savedEnv };
    await shutdownTracing();
    vi.mocked(NodeSDK).mockClear();
  });

  it('stays unstarted and noop when OTEL_ENABLED=false', async () => {
    process.env.OTEL_ENABLED = 'false';
    initTracing();
    expect(isTracingStarted()).toBe(false);
    await shutdownTracing();
    expect(isTracingStarted()).toBe(false);
  });

  it('registers Redis instrumentation with the key-safe serializer when enabled', async () => {
    process.env.OTEL_ENABLED = 'true';
    initTracing();

    expect(isTracingStarted()).toBe(true);
    const config = vi.mocked(NodeSDK).mock.calls.at(-1)?.[0];
    const instrumentations = config?.instrumentations?.flat() ?? [];
    const redis = instrumentations.find(
      (entry): entry is RedisInstrumentation =>
        entry instanceof RedisInstrumentation,
    );
    expect(redis).toBeInstanceOf(RedisInstrumentation);
    const serializer = redis?.getConfig().dbStatementSerializer;
    expect(serializer).toBe(serializeRedisCommand);
    expect(serializer?.('GET', ['probe-secret'])).toBe('GET');
    expect(serializer?.('SET', ['probe-secret', 'value'])).toBe('SET');
    await shutdownTracing();
  });

  it('keeps the documented endpoint and service defaults', () => {
    expect(DEFAULT_OTLP_ENDPOINT).toBe('http://jaeger:4317');
    expect(DEFAULT_SERVICE_NAME).toBe('nestJS-server');
  });
});
