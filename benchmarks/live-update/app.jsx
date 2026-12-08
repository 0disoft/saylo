import React, { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createSayloReact } from '@0disoft/saylo-react';
import { connect, instance } from './connection.mjs';
import { beginBrowserSample, finishBrowserSample } from 'virtual:saylo-benchmark/browser-profile';
import { catalogReceipt } from './catalog-receipt.mjs';

const { SayloProvider, useI18n } = createSayloReact();
let active;
let ready = false;
let inputNode;
const receipts = new Map();
async function request(route, data) {
  const response = await fetch(`/__bench/${route}`, data === undefined ? {} : { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
const fail = error => { void request('fail', { message: String(error) }).catch(() => {}); };
const receive = event => payload => {
  const receivedAt = performance.now();
  const receipt = catalogReceipt(event, payload);
  if (receipt && receipt.source === active?.expected && !receipts.has(receipt.source)) receipts.set(receipt.source, receivedAt);
};
const listeners = ['saylo:catalog', 'saylo:catalog-push', 'saylo:eager-snapshot', 'saylo:eager-delta']
  .map(event => [event, receive(event)]);
for (const [event, listener] of listeners) import.meta.hot.on(event, listener);
let connected;
const connection = new Promise(resolve => { connected = resolve; });
connect({ hot: import.meta.hot, onSyncState: state => { if (state.status === 'connected') connected(); },
  onDiagnostic: diagnostic => { if (diagnostic.message) fail(diagnostic.message); } });

async function control() {
  await connection;
  inputNode.focus();
  inputNode.value = 'preserved input';
  await request('ready', { userAgent: navigator.userAgent, react: React.version });
  while (true) {
    const command = await request('command');
    if (command.kind === 'done') return;
    if (command.kind === 'calibrate') { await request('ack', { token: command.token }); continue; }
    let resolve;
    const completed = new Promise(yes => { resolve = yes; });
    active = { ...command, resolve, acknowledging: false };
    beginBrowserSample();
    await request('armed', { token: command.token });
    await completed;
  }
}

function Probe() {
  const snapshot = useI18n();
  const input = useRef(null);
  const [state] = useState('preserved state');
  const text = snapshot.t('bench:probe');
  const unchanged = snapshot.t('bench:message1', { name: 'benchmark' });
  useLayoutEffect(() => {
    if (!ready) { ready = true; inputNode = input.current; void control().catch(fail); }
    if (!active || active.acknowledging || text !== active.expected) return;
    const committedAt = performance.now();
    const receivedAt = receipts.get(text);
    if (!Number.isFinite(receivedAt) || document.getElementById('probe').textContent !== text ||
        input.current !== inputNode || input.current.value !== 'preserved input' ||
        document.activeElement !== inputNode || state !== 'preserved state') {
      fail('Missing wire receipt, incorrect DOM, or lost input, focus, or component state.'); return;
    }
    active.acknowledging = true;
    const sample = active;
    let browserStages;
    try { browserStages = finishBrowserSample(); } catch (error) { fail(error); return; }
    void request('ack', { token: sample.token, text, browserStages, receiveToCommitMs: committedAt - receivedAt,
      commitToAckDispatchMs: performance.now() - committedAt }).then(() => {
      receipts.delete(text); active = undefined; sample.resolve();
    }).catch(fail);
  }, [snapshot]);
  return <main><h1>Saylo live update benchmark</h1><p id="probe">{text}</p><p>{unchanged}</p>
    <input ref={input} defaultValue="" aria-label="preserved input" /><p>{state}</p></main>;
}

const root = createRoot(document.getElementById('root'));
root.render(<SayloProvider instance={instance}><Probe /></SayloProvider>);
function cleanup() {
  for (const [event, listener] of listeners) import.meta.hot.off(event, listener);
  receipts.clear(); root.unmount(); instance.dispose();
}
window.addEventListener('pagehide', cleanup, { once: true });
if (import.meta.hot) import.meta.hot.dispose(cleanup);
