/**
 * Unit suite for the Jaeger trace probe.
 *
 * - reports calls that have no correlated trace
 * - accepts Redis spans parented by fresh REST spans
 * - rejects orphan spans and spans from another trace
 */

import { describe, expect, it } from 'vitest';
import {
  findMissingProbes,
  type JaegerSpan,
  type JaegerTrace,
} from './test-traces';

const TRACE_ID = 'injected-trace';

/**
 * Builds an HTTP server span for the Redis route.
 *
 * @param method HTTP method of the probe call.
 * @param statusCode Expected response status.
 * @return The HTTP span fixture.
 */
function httpSpan(method: 'POST' | 'GET', statusCode: number): JaegerSpan {
  return {
    spanID: `http-${method}`,
    operationName: method,
    tags: [
      { key: 'url.path', value: '/redis' },
      { key: 'http.request.method', value: method },
      { key: 'http.response.status_code', value: statusCode },
    ],
  };
}

/**
 * Builds a Redis client span.
 *
 * @param operationName Emitted span name.
 * @param parentSpanId Parent span ID, or undefined for an orphan.
 * @return The Redis span fixture.
 */
function redisSpan(
  operationName: string,
  parentSpanId: string | undefined,
): JaegerSpan {
  return {
    spanID: `redis-${operationName}`,
    operationName,
    references:
      parentSpanId === undefined
        ? []
        : [{ refType: 'CHILD_OF', spanID: parentSpanId }],
  };
}

/**
 * Wraps spans in a Jaeger trace.
 *
 * @param traceID Trace ID returned by Jaeger.
 * @param spans Spans belonging to that trace.
 * @return The trace fixture.
 */
function trace(traceID: string, spans: JaegerSpan[]): JaegerTrace {
  return { traceID, spans };
}

describe('trace probe correlation', () => {
  it('reports every call when Jaeger has no traces', () => {
    expect(findMissingProbes([], TRACE_ID)).toEqual(['POST', 'GET']);
  });

  it('accepts Redis spans parented by the injected REST spans', () => {
    const traces = [
      trace(TRACE_ID, [
        httpSpan('POST', 201),
        redisSpan('redis-SET', 'http-POST'),
      ]),
      trace(TRACE_ID, [
        httpSpan('GET', 200),
        redisSpan('redis-GET', 'http-GET'),
      ]),
    ];

    expect(findMissingProbes(traces, TRACE_ID)).toEqual([]);
  });

  it('rejects Redis spans that are not children of the REST span', () => {
    const traces = [
      trace(TRACE_ID, [
        httpSpan('POST', 201),
        redisSpan('redis-SET', 'unrelated-span'),
      ]),
      trace(TRACE_ID, [
        httpSpan('GET', 200),
        redisSpan('redis-GET', 'unrelated-span'),
      ]),
    ];

    expect(findMissingProbes(traces, TRACE_ID)).toEqual(['POST', 'GET']);
  });

  it('rejects correlated spans from another trace', () => {
    const traces = [
      trace('other-trace', [
        httpSpan('POST', 201),
        redisSpan('redis-SET', 'http-POST'),
      ]),
      trace('other-trace', [
        httpSpan('GET', 200),
        redisSpan('redis-GET', 'http-GET'),
      ]),
    ];

    expect(findMissingProbes(traces, TRACE_ID)).toEqual(['POST', 'GET']);
  });
});
