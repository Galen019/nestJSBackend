/**
 * Tracing preload.
 *
 * - starts tracing as a module side effect
 * - must be imported before modules that require the Redis client
 */

import { initTracing } from '../tracing';

initTracing();
