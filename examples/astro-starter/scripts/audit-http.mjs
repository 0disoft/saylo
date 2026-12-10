import { createHash } from 'node:crypto';

export class AuditLimitError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function createAuditReader({ maxRequests, maxDurationMs, maxResponseBytes, maxTotalBytes }, request = fetch) {
  const deadline = AbortSignal.timeout(maxDurationMs);
  const byteLimit = new AbortController();
  let requests = 0;
  let bytes = 0;
  let stopped = false;

  function globalLimit(code) {
    stopped = true;
    return new AuditLimitError(code);
  }

  async function readBody(stream, fingerprint) {
    const digest = fingerprint ? createHash('sha256') : undefined;
    if (!stream) return { body: '', ...(digest ? { sha256: digest.digest('hex') } : {}) };
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let body = '';
    let responseBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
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
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async function read(url, accepts, { followRedirects = false, fingerprint = false } = {}) {
    const signal = AbortSignal.any([deadline, byteLimit.signal, AbortSignal.timeout(10000)]);
    try {
      for (let hop = 0; ; hop++) {
        signal.throwIfAborted();
        if (requests >= maxRequests) throw globalLimit('audit-request-limit');
        requests++;
        const response = await request(url, { redirect: 'manual', signal });
        const contentType = response.headers.get('content-type');
        const location = response.headers.get('location');
        const payload = response.status === 200 && accepts(contentType)
          ? await readBody(response.body, fingerprint) : undefined;
        if (payload === undefined) await response.body?.cancel();
        if (!followRedirects || !redirectStatuses.has(response.status) || !location) {
          return { url: response.url || url, status: response.status, contentType, body: undefined, ...payload, ...(location ? { location } : {}) };
        }
        if (hop >= 20) throw new Error('Too many ads.txt redirects.');
        const next = new URL(location, url);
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
