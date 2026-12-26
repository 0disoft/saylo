import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { reviewPage } from './review-page.js';

const REVIEW_LIMITS = {
  bodyBytes: 256 * 1024,
  pendingRequests: 32,
  requestTimeoutMs: 10_000,
  headersTimeoutMs: 15_000,
  keepAliveTimeoutMs: 3_000,
} as const;
const TOKEN_BYTES = 32, CSP_NONCE_BYTES = 16;
export type ReviewAction = 'state' | 'preview' | 'save' | 'approve' | 'resolve' | 'batch-preview' | 'batch-apply' | 'batch-approve';

export class RequestError extends Error {
  constructor(readonly status: number, message: string, readonly writtenFiles?: readonly string[]) { super(message); }
}
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, 'Use application/json.');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size <= REVIEW_LIMITS.bodyBytes) chunks.push(bytes);
  }
  if (size > REVIEW_LIMITS.bodyBytes) throw new RequestError(413, 'Draft request is too large.');
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Invalid draft request.');
  return value as Record<string, unknown>;
}

function authorizeReviewApi(headers: IncomingMessage['headers'], expected: Buffer, origin: string,
  method: string | undefined, pathname: string): ReviewAction {
  const supplied = Buffer.from(headers.authorization ?? '');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw new RequestError(403, 'Review authorization required.');
  if (headers.origin !== undefined && headers.origin !== origin) throw new RequestError(403, 'Invalid review origin.');
  if (method === 'GET' && pathname === '/api/state') return 'state';
  const action = pathname.slice('/api/'.length);
  if (method !== 'POST' || !pathname.startsWith('/api/') ||
      (action !== 'preview' && action !== 'save' && action !== 'approve' && action !== 'resolve' &&
       action !== 'batch-preview' && action !== 'batch-apply' && action !== 'batch-approve'))
    throw new RequestError(404, 'Unknown review endpoint.');
  if (headers.origin !== origin) throw new RequestError(403, 'Review writes require the same origin.');
  return action;
}

export function createReviewHttp(options: { readonly port?: number; readonly page?: string; readonly signal?: AbortSignal }) {
  options.signal?.throwIfAborted();
  const preview=options.page?new URL(options.page):undefined;
  if(preview && (preview.protocol!=='http:'||!['localhost','127.0.0.1'].includes(preview.hostname)||
    preview.username||preview.password||preview.search||preview.hash||!preview.port||Number(preview.port)===options.port))
    throw new TypeError('Review page must use a separate loopback HTTP port without credentials or query.');
  const token = randomBytes(TOKEN_BYTES).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const controller = new AbortController();
  let queue = Promise.resolve(), pending = 0, origin = '';

  return async function listen(runReviewAction: (action: ReviewAction, body: Record<string, unknown> | undefined,
    query: URLSearchParams, signal: AbortSignal) => Promise<unknown>) {
    const server = createServer(async (request, response) => {
      const send = (status: number, value: unknown) => {
        if (response.destroyed) return;
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.end(JSON.stringify(value));
      };
      const aborted = new AbortController();
      const abort = () => { if (!response.writableEnded) aborted.abort(new Error('Review client disconnected.')); };
      request.once('aborted', abort); response.once('close', abort);
      let admitted = false;
      try {
        if (request.headers.host !== new URL(origin).host) throw new RequestError(403, 'Invalid review host.');
        const url = new URL(request.url ?? '/', origin);
        if (request.method === 'GET' && url.pathname === '/') {
          const nonce = randomBytes(CSP_NONCE_BYTES).toString('hex');
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
            'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ${preview?'frame-src '+preview.origin+'; ':''}frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
          response.end(reviewPage(nonce,preview)); return;
        }
        const action = authorizeReviewApi(request.headers, expected, origin, request.method, url.pathname);
        if (pending >= REVIEW_LIMITS.pendingRequests) throw new RequestError(503, 'Review queue is busy.');
        pending++; admitted = true;
        const body = action === 'state' ? undefined : await readBody(request);
        const signal = AbortSignal.any([controller.signal, aborted.signal]);
        const result = queue.then(() => runReviewAction(action, body, url.searchParams, signal));
        queue = result.then(() => undefined, () => undefined);
        send(200, await result);
      } catch (error) {
        send(error instanceof RequestError ? error.status : 400, { error: error instanceof Error ? error.message : String(error),
          ...(error instanceof RequestError && error.writtenFiles ? { writtenFiles: error.writtenFiles } : {}) });
      }
      finally { if (admitted) pending--; request.off('aborted', abort); response.off('close', abort); }
    });
    server.requestTimeout = REVIEW_LIMITS.requestTimeoutMs;
    server.headersTimeout = REVIEW_LIMITS.headersTimeoutMs;
    server.keepAliveTimeout = REVIEW_LIMITS.keepAliveTimeoutMs;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      controller.abort(new Error('Review server stopped.'));
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await queue;
      options.signal?.removeEventListener('abort', onAbort);
    })();
    const onAbort = () => { void close(); };
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') { await close(); throw new Error('Cannot resolve review address.'); }
    origin = `http://127.0.0.1:${address.port}`;
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) { await close(); options.signal.throwIfAborted(); }
    return { url: origin, launchUrl: `${origin}/#${token}`, close };
  };
}
