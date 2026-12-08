import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { browserMetrics } from './browser-profile.mjs';
import { catalogReceipt } from './catalog-receipt.mjs';

export function createChannel({ scenario, target, samples, warmup, calibrations, timeoutMs, stageProbe, cpuProbe, browserStages, runtimeProbe }) {
  const results = [];
  const roundTrips = [];
  let current;
  let sequence = 0;
  let ready = false;
  let browser;
  let finished = false;
  let timer;
  let settle, reject;
  let server;
  const clients = new Map();
  const completion = new Promise((yes, no) => { settle = yes; reject = no; });
  // Attach early so a startup failure is never an unhandled rejection while Vite is initializing.
  completion.catch(() => {});
  function fail(error) { if (finished) return; finished = true; clearTimeout(timer); reject(error); }
  function armTimeout(label) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const frame = current?.catalogReply;
      const sent = frame ? ` after ${Buffer.byteLength(JSON.stringify(frame))} catalog frame bytes` : '';
      fail(new Error(`${scenario.id}: timeout waiting for ${label}${sent}`));
    }, timeoutMs);
  }
  function reply(res, value) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); }
  function command() {
    const token = `${scenario.id}:${++sequence}`;
    if (roundTrips.length < calibrations) return { kind: 'calibrate', token, sentAt: performance.now() };
    if (results.length < warmup + samples) return { kind: 'edit', token, expected: `saylo:${token}` };
    return { kind: 'done' };
  }
  async function handle(req, res) {
    const route = req.url.split('?')[0];
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 8192) throw new Error('Oversized benchmark request.'); }
    const data = body ? JSON.parse(body) : {};
    if (finished && route !== '/command') throw new Error('Benchmark is no longer active.');
    if (route === '/ready') {
      if (ready) throw new Error('Unexpected page reload invalidated the benchmark.');
      for (const client of server.ws.clients) {
        const original = client.send;
        const instrumented = function (...args) {
          const frame = args[0];
          if (current?.kind === 'edit') {
            const receipt = catalogReceipt(frame?.event, frame?.data);
            if (receipt?.source === current.expected) {
              current.catalogReply = frame;
              current.catalogReceipt = receipt;
            }
          }
          return original.apply(this, args);
        };
        clients.set(client, { original, instrumented });
        client.send = instrumented;
      }
      ready = true; browser = { ...data, readyAt: performance.now() }; armTimeout('command'); reply(res, {});
    } else if (route === '/command') {
      if (!ready || current) throw new Error('Overlapping or premature command.');
      current = command();
      reply(res, current);
      if (current.kind === 'done') {
        const cpuProfile = await cpuProbe.finish();
        finished = true; clearTimeout(timer); settle({ browser, roundTrips, results, cpuProfile });
      } else armTimeout('ack');
    } else if (route === '/armed') {
      if (current?.kind !== 'edit' || data.token !== current.token || current.saveFinishedAt !== undefined) throw new Error('Invalid edit arm.');
      target.messages.probe = current.expected;
      const text = JSON.stringify(target.messages); // Content preparation excluded from save/commit measurement.
      if (results.length === warmup) await cpuProbe.start();
      runtimeProbe?.start(); stageProbe.begin();
      current.writeStartedAt = performance.now();
      await writeFile(target.file, text);
      current.saveFinishedAt = performance.now();
      reply(res, {});
    } else if (route === '/ack') {
      const acknowledgedAt = performance.now();
      if (!current || data.token !== current.token) throw new Error('Late or incorrect DOM acknowledgement.');
      if (current.kind === 'calibrate') roundTrips.push(acknowledgedAt - current.sentAt);
      else {
        if (data.text !== current.expected || !Number.isFinite(current.saveFinishedAt) ||
            !Number.isFinite(current.broadcastAt) || !Number.isFinite(data.receiveToCommitMs) || data.receiveToCommitMs < 0 ||
            !Number.isFinite(data.commitToAckDispatchMs) || data.commitToAckDispatchMs < 0 || !current.catalogReply) throw new Error('Invalid sample timing or DOM text.');
        // Serialize only after the ack clock is captured, keeping size accounting out of latency.
        const catalog = current.catalogReceipt.result;
        if (browserStages && browserMetrics.some(metric => !Number.isFinite(data.browserStages?.timings?.[metric]) ||
            data.browserStages.timings[metric] < 0 || !Number.isSafeInteger(data.browserStages?.calls?.[metric]) ||
            data.browserStages.calls[metric] < 1)) throw new Error('Invalid browser stage timings.');
        results.push({ token: current.token, warmup: results.length < warmup,
          saveToAckMs: acknowledgedAt - current.saveFinishedAt,
          saveToManifestBroadcastMs: current.broadcastAt - current.saveFinishedAt,
          fileWriteMs: current.saveFinishedAt - current.writeStartedAt,
          receiveToCommitMs: data.receiveToCommitMs, commitToAckDispatchMs: data.commitToAckDispatchMs,
          serverStages: stageProbe.finish(),
          ...(browserStages ? { browserStages: data.browserStages } : {}),
          catalogReplyKind: catalog.status, catalogReplyTransport: current.catalogReceipt.transport,
          catalogReplyBytes: Buffer.byteLength(JSON.stringify(current.catalogReply)),
          manifestBroadcastBytes: Buffer.byteLength(JSON.stringify(current.manifestBroadcast)),
          changedMessages: catalog.status === 'patch' ? catalog.upsert.length : Object.keys(catalog.catalog.messages).length,
          positionUpdates: catalog.status === 'patch' ? (catalog.positionShift ? catalog.messageCount - catalog.upsert.length : catalog.positions.length) : 0 });
        if (results.length % 10 === 0) console.log(`[bench] ${scenario.id}: ${results.length}/${warmup + samples} edits acknowledged`);
      }
      current = undefined; armTimeout('next command'); reply(res, {});
    } else if (route === '/fail') throw new Error(`Browser failure: ${data.message}`);
    else throw new Error('Unknown benchmark route.');
  }
  return { completion, fail, start: () => armTimeout('browser readiness'),
    plugin: { name: 'saylo-benchmark-channel', configureServer(devServer) {
      server = devServer;
      const original = server.ws.send;
      const instrumented = function (...args) {
        const event = args[0];
        if (current?.kind === 'edit' && event?.event === 'saylo:manifest' && event.data.kind === 'update') {
          current.broadcastAt = performance.now();
          current.manifestBroadcast = event;
        }
        return original.apply(this, args);
      };
      server.ws.send = instrumented;
      server.httpServer.once('close', () => { if (server.ws.send === instrumented) server.ws.send = original; });
      server.middlewares.use('/__bench', (req, res) => { void handle(req, res).catch(error => {
        fail(error); if (!res.writableEnded) { res.statusCode = 500; res.end(error.message); }
      }); });
    } },
    dispose() {
      clearTimeout(timer);
      for (const [client, hooks] of clients) if (client.send === hooks.instrumented) client.send = hooks.original;
      clients.clear();
    },
  };
}
