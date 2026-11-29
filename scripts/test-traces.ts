/**
 * CLI probe that verifies correlated HTTP and Redis spans reached Jaeger.
 *
 * - injects one W3C trace context into a POST and GET /redis
 * - fetches that exact trace from Jaeger and requires Redis child spans
 *
 * Usage: npx ts-node scripts/test-traces.ts
 */

import { randomBytes, randomUUID } from 'node:crypto';
import {
  bearerHeader,
  readTestPrivateKey,
  signTestToken,
  TEST_JWT_AUDIENCE,
  TEST_JWT_ISSUER,
} from '../test/auth-test.helper';

const JAEGER_URL = process.env.JAEGER_URL ?? 'http://localhost:16686';
const API_URL = process.env.API_URL ?? 'http://localhost:3000';
const TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 500;
const REDIS_PATH = '/redis';

/** Jaeger span fields used by the probe. */
export interface JaegerSpan {
  spanID: string;
  operationName: string;
  tags?: { key: string; value: string | number | boolean }[];
  references?: { refType: string; spanID: string }[];
}

/** Jaeger trace fields used by the probe. */
export interface JaegerTrace {
  traceID: string;
  spans: JaegerSpan[];
}

/** Probe calls with their expected Redis child spans. */
export const REDIS_PROBE_CALLS = [
  { method: 'POST', status: 201, spanName: 'redis-SET' },
  { method: 'GET', status: 200, spanName: 'redis-GET' },
] as const;

/** Checks one span tag. @param span Jaeger span. @param key Tag key. @param value Expected value. @return True on a match. */
function hasTag(
  span: JaegerSpan,
  key: string,
  value: string | number,
): boolean {
  return (
    span.tags?.some((tag) => tag.key === key && tag.value === value) === true
  );
}

/** Checks the Jaeger trace response. @param body Parsed body. @return True when `data` is an array. */
function isTraceResponse(body: unknown): body is { data: JaegerTrace[] } {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { data?: unknown }).data)
  );
}

/** Reports calls without a Redis child span in the injected trace.
 *
 * @param traces Jaeger traces from the query response.
 * @param traceId Trace ID injected into the REST calls.
 * @return Methods still missing a correlated trace.
 */
export function findMissingProbes(
  traces: readonly JaegerTrace[],
  traceId: string,
): string[] {
  return REDIS_PROBE_CALLS.filter(
    (call) =>
      !traces.some((trace) => {
        if (trace.traceID !== traceId) {
          return false;
        }
        const parents = new Set(
          trace.spans
            .filter(
              (span) =>
                hasTag(span, 'url.path', REDIS_PATH) &&
                hasTag(span, 'http.request.method', call.method) &&
                hasTag(span, 'http.response.status_code', call.status),
            )
            .map((span) => span.spanID),
        );
        return (
          parents.size > 0 &&
          trace.spans.some(
            (span) =>
              span.operationName === call.spanName &&
              span.references?.some(
                (reference) =>
                  reference.refType === 'CHILD_OF' &&
                  parents.has(reference.spanID),
              ) === true,
          )
        );
      }),
  ).map((call) => call.method);
}

/** Sends the authenticated REST calls with the injected trace context.
 *
 * @param key Unique key for this probe run.
 * @param traceId Trace ID injected into both calls.
 */
async function probeRest(key: string, traceId: string): Promise<void> {
  const token = signTestToken({
    privateKeyPem: readTestPrivateKey(),
    issuer: process.env.JWT_ISSUER ?? TEST_JWT_ISSUER,
    audience: process.env.JWT_AUDIENCE ?? TEST_JWT_AUDIENCE,
    expiresIn: '5m',
  });
  const headers = {
    Authorization: bearerHeader(token),
    'Content-Type': 'application/json',
    traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01`,
  };

  const written = await fetch(`${API_URL}${REDIS_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ key, value: 'trace-probe' }),
  });
  if (written.status !== 201) {
    throw new Error(`POST ${REDIS_PATH} failed with status ${written.status}`);
  }

  const read = await fetch(
    `${API_URL}${REDIS_PATH}?key=${encodeURIComponent(key)}`,
    { headers },
  );
  if (read.status !== 200) {
    throw new Error(`GET ${REDIS_PATH} failed with status ${read.status}`);
  }
}

/** Polls Jaeger once until the injected trace has both Redis child spans. @param traceId Trace ID injected into the REST calls. */
async function waitForSpans(traceId: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  let lastUrl = '';

  while (Date.now() < deadline) {
    lastUrl = new URL(`/api/traces/${traceId}`, JAEGER_URL).toString();
    try {
      const response = await fetch(lastUrl);
      const body: unknown = await response.json();
      if (
        response.ok &&
        isTraceResponse(body) &&
        findMissingProbes(body.data, traceId).length === 0
      ) {
        for (const call of REDIS_PROBE_CALLS) {
          console.log(`PASS: ${call.method} ${REDIS_PATH} -> ${call.spanName}`);
        }
        return;
      }
    } catch {
      // Retry until the deadline.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
  throw new Error(
    `No correlated Redis spans for trace ${traceId} at ${lastUrl}`,
  );
}

/** Runs the probe using Compose defaults or environment overrides. @return Resolves when both calls are correlated. */
async function main(): Promise<void> {
  const traceId = randomBytes(16).toString('hex');
  const key = `trace-probe-${randomUUID()}`;
  console.log(
    `Probing ${API_URL} with trace ${traceId} and querying ${JAEGER_URL}`,
  );
  await probeRest(key, traceId);
  await waitForSpans(traceId);
  console.log('All Redis trace probes passed');
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error('FAIL:', error);
    process.exitCode = 1;
  });
}
