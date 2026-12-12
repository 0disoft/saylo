import { createHash } from 'node:crypto';
import { untilAborted } from '../scheduling.js';

export class AuditLimitError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function createAuditReader({ maxRequests, maxDurationMs, maxResponseBytes, maxTotalBytes }, request = fetch) {
  return createAuditReaderWithLimit({ maxRequests, maxDurationMs, maxResponseBytes, maxTotalBytes }, request);
}

/**
 * @param {{ maxRequests: number, maxDurationMs: number, maxResponseBytes: number, maxTotalBytes: number }} limits
 * @param {typeof fetch} [request]
 * @param {import('../scheduling.js').AcquireRequestSlot} [acquireRequest]
 */
export function createAuditReaderWithLimit({ maxRequests, maxDurationMs, maxResponseBytes, maxTotalBytes }, request = fetch, acquireRequest) {
  const deadline = AbortSignal.timeout(maxDurationMs);
  const byteLimit = new AbortController();
  let requests = 0;
  let bytes = 0;
  let stopped = false;

  function globalLimit(code) {
    stopped = true;
    return new AuditLimitError(code);
  }

  async function readBody(stream, fingerprint, signal) {
    const digest = fingerprint ? createHash('sha256') : undefined;
    if (!stream) return { body: '', ...(digest ? { sha256: digest.digest('hex') } : {}) };
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let body = '';
    let responseBytes = 0;
    let cancellation;
    const cancel = () => { cancellation ??= reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) return { body: body + decoder.decode(), ...(digest ? { sha256: digest.digest('hex') } : {}) };
        bytes += value.byteLength;
        responseBytes += value.byteLength;
        if (bytes > maxTotalBytes) {
          const error = globalLimit('audit-total-byte-limit');
          byteLimit.abort(error);
          throw error;
        }
        if (responseBytes > maxResponseBytes) throw new AuditLimitError('audit-response-byte-limit');
        digest?.update(value);
        body += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      cancel();
      await cancellation;
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  function assertCanRequest(signal) {
    signal.throwIfAborted();
    if (requests >= maxRequests) throw globalLimit('audit-request-limit');
  }

  async function readResponse(url, accepts, fingerprint, signal) {
    assertCanRequest(signal);
    const release = acquireRequest ? await acquireRequest(signal) : undefined;
    try {
      if (release) assertCanRequest(signal);
      requests++;
      const response = await request(url, { redirect: 'manual', signal });
      if (signal.aborted) {
        await response.body?.cancel(signal.reason);
        throw signal.reason;
      }
      const contentType = response.headers.get('content-type');
      const location = response.headers.get('location');
      const payload = response.status === 200 && accepts(contentType)
        ? await readBody(response.body, fingerprint, signal) : undefined;
      if (payload === undefined) await response.body?.cancel();
      return { url: response.url || url, status: response.status, contentType, body: undefined, ...payload, ...(location ? { location } : {}) };
    } finally {
      release?.();
    }
  }

  async function read(url, accepts, { followRedirects = false, fingerprint = false } = {}) {
    const signal = AbortSignal.any([deadline, byteLimit.signal, AbortSignal.timeout(10000)]);
    try {
      for (let hop = 0; ; hop++) {
        // Stop waiting at the deadline, but keep the shared slot until the transport finishes cleanup.
        const observation = await untilAborted(readResponse(url, accepts, fingerprint, signal), signal);
        if (!followRedirects || !redirectStatuses.has(observation.status) || !observation.location) return observation;
        if (hop >= 20) throw new Error('Too many ads.txt redirects.');
        const next = new URL(observation.location, url);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new Error('ads.txt redirect must use HTTP or HTTPS.');
        }
        if (next.username || next.password) throw new Error('ads.txt redirect URL cannot contain credentials.');
        url = next.href;
      }
    } catch (error) {
      if (byteLimit.signal.aborted) throw byteLimit.signal.reason;
      if (deadline.aborted) throw globalLimit('audit-time-limit');
      throw error;
    }
  }

  return { read, get stopped() { return stopped; }, get requests() { return requests; }, get bytes() { return bytes; } };
}
