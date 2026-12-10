import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { scheduler } from '../../../scripts/test/helpers/scheduler.mjs';
import { createBaseSchema, createStore, parseCatalog, freezeCatalogs as freezeCoreCatalogs } from '@0disoft/saylo-core';
import { connectDev, freezeCatalogs } from '../dist/client.js';
import { acceptOutcome, readManifest } from '../../core/dist/loading-registry.js';
import { isDeepFrozen } from '../../core/dist/diagnostics.js';
import { DIAGNOSTIC_EVENT, EAGER_DELTA_EVENT, REQUEST_EVENT, SNAPSHOT_EVENT } from '../dist/types.js';
import { createEagerDelta } from '../dist/eager-catalog-delta.js';
import { CatalogRegistry } from '../dist/catalog-registry.js';

const catalog = text => parseCatalog(JSON.stringify({ hello: text }), { locale: 'ko', namespace: 'demo' });
const payload = (revision, text, sessionId = 'one') => JSON.parse(JSON.stringify({ kind: 'update', baseRevision: revision - 1, sessionId, revision, baseLocale: 'ko', catalogs: [catalog(text)] }));
const reply = (request, revision, text, sessionId = 'one') => ({ ...payload(revision, text, sessionId), kind: 'snapshot', request });
function fixture(t) {
  const store = createStore({ baseLocale: 'ko', locale: 'ko', catalogs: [catalog('초기')] });
  t.after(() => store.dispose());
  const hot = new EventEmitter();
  const disposers = [];
  const pruners = [];
  hot.dispose = callback => disposers.push(callback);
  hot.prune = callback => pruners.push(callback);
  const requests = [];
  hot.send = (event, request) => {
    requests.push(request);
    assert.equal(event, REQUEST_EVENT);
    assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 1);
    assert.equal(hot.listenerCount(DIAGNOSTIC_EVENT), 1);
    hot.emit(SNAPSHOT_EVENT, { ...payload(0, '초기'), ...hot.snapshot, kind: 'snapshot', request });
  };
  return { hot, store, disposers, pruners, requests };
}

test('transport freezing shares core trust and acceptance does not revisit the catalog tree', () => {
  const base = catalog('base');
  const fingerprint = createBaseSchema(base).fingerprint;
  const received = JSON.parse(JSON.stringify({ ...base, locale: 'en' }));
  let visits = 0;
  Object.defineProperty(received.messages.hello.ast[0], 'value', { enumerable: true, get() { visits++; return 'translated'; } });
  const list = [received];
  assert.equal(freezeCatalogs(list), list);
  assert.ok(Object.isFrozen(list) && isDeepFrozen(received) && isDeepFrozen(received.messages.hello.ast[0]));
  assert.equal(visits, 1);
  assert.equal(freezeCoreCatalogs(list), list);
  freezeCatalogs([received]);
  const key = { locale: 'en', namespace: 'demo' };
  const meta = key => ({ key, status: 'present', catalogVersion: 1, namespaceSchemaFingerprint: fingerprint });
  const manifest = readManifest({ sessionId: 'test', registryRevision: 1, baseLocale: 'ko',
    availableLocales: ['ko', 'en'], availableNamespaces: ['demo'], catalogs: [meta({ locale: 'ko', namespace: 'demo' }), meta(key)] });
  const outcome = { ...meta(key), sessionId: 'test', catalog: received };
  const accepted = acceptOutcome(manifest, key, outcome);
  assert.equal(accepted.catalog, received);
  assert.ok(Object.isFrozen(accepted) && Object.isFrozen(accepted.key));
  assert.equal(visits, 1, 'acceptance must not enumerate the trusted AST again');
});

test('transport freezing traverses externally shallow-frozen catalogs and nested ICU data', () => {
  const parsed = catalog('{count, plural, one {{at, date, ::yMMMd}} other {<b>{name}</b>}}');
  const received = Object.freeze(JSON.parse(JSON.stringify(parsed)));
  const list = Object.freeze([received]);
  assert.equal(Object.isFrozen(received.messages), false);
  assert.equal(freezeCatalogs(list), list);
  function check(value) {
    if (value === null || typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value) && isDeepFrozen(value));
    for (const child of Object.values(value)) check(child);
  }
  check(list);
  assert.deepEqual(received, JSON.parse(JSON.stringify(parsed)));
  assert.throws(() => { received.messages.hello.ast.push({ type: 0, value: 'mutated' }); }, TypeError);
});

test('connect registers before request, dedupes revisions, and accepts a new session', t => {
  const { hot, store } = fixture(t);
  const updates = [];
  const stop = connectDev(store, { hot, onUpdate: catalogs => updates.push(catalogs) });
  t.after(stop);
  hot.emit(SNAPSHOT_EVENT, payload(1, '새 문구'));
  hot.emit(SNAPSHOT_EVENT, payload(1, '중복'));
  hot.emit(SNAPSHOT_EVENT, payload(1, '오래된 문구'));
  assert.equal(store.t('demo:hello'), '새 문구');
  assert.equal(updates.length, 2);
  assert.ok(Object.isFrozen(updates[1][0].messages.hello.ast));
  hot.snapshot = payload(1, '새 세션', 'two');
  hot.emit(SNAPSHOT_EVENT, payload(1, '새 세션 알림', 'two'));
  assert.equal(store.t('demo:hello'), '새 세션');
});

test('disconnect ignores late packets and reconnect requests the current snapshot', t => {
  const { hot, store, pruners } = fixture(t);
  const stop = connectDev(store, { hot });
  const late = hot.listeners(SNAPSHOT_EVENT)[0];
  stop();
  late(payload(9, '해제 후 늦은 응답'));
  assert.equal(store.t('demo:hello'), '초기');
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 10, '재연결 최신 문구'));
  connectDev(store, { hot });
  assert.equal(store.t('demo:hello'), '재연결 최신 문구');
  pruners[0]();
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 0);
  assert.equal(hot.listenerCount(DIAGNOSTIC_EVENT), 0);
});

test('opt-in eager deltas commit complete catalogs atomically, and recover gaps and reconnects with snapshots', t => {
  const { hot, store, requests } = fixture(t);
  const foreign = text => parseCatalog(JSON.stringify({ hello: text }), { locale: 'en', namespace: 'demo' });
  let current = [catalog('base'), foreign('old')];
  const registry = new CatalogRegistry('one', 'ko', current);
  const errors = [];
  const updates = [];
  const advance = next => {
    const previous = registry.manifest();
    current = next;
    registry.replace(next);
    return JSON.parse(JSON.stringify(createEagerDelta(registry, previous)));
  };
  const receive = delta => hot.emit(EAGER_DELTA_EVENT, delta);
  const answer = request => hot.emit(SNAPSHOT_EVENT, {
    kind: 'snapshot', request, baseLocale: 'ko', sessionId: 'one', revision: registry.manifest().registryRevision,
    catalogs: JSON.parse(JSON.stringify(current)),
  });
  hot.send = (event, request) => { assert.equal(event, REQUEST_EVENT); requests.push(request); };
  const stop = connectDev(store, { hot, eagerUpdates: 'delta-v1', onUpdate: catalogs => updates.push(catalogs),
    onDiagnostic: diagnostic => errors.push(diagnostic) });
  assert.equal(requests[0].eagerUpdates, 'delta-v1');
  answer(requests[0]);
  store.setLocale('en');
  const nearest = advance([current[0], foreign('edited')]);
  assert.equal(nearest.outcomes[0].status, 'patch');
  receive(nearest);
  assert.equal(store.t('demo:hello'), 'edited');
  assert.equal(updates[1][0], updates[0][0], 'Unchanged catalog objects stay shared');
  assert.ok(Object.isFrozen(updates[1]));

  const deletion = advance([current[0]]);
  assert.equal(deletion.outcomes[0].status, 'missing');
  receive(deletion);
  assert.equal(store.t('demo:hello'), 'base');
  assert.deepEqual(store.getSnapshot().availableLocales, ['ko']);
  receive(nearest);
  assert.equal(updates.length, 3, 'An out-of-order update must not undo a deletion');

  const addition = advance([current[0], foreign('recreated')]);
  assert.equal(addition.outcomes[0].status, 'compact');
  const afterGap = advance([current[0], foreign('later')]);
  receive(afterGap);
  receive(addition);
  assert.equal(requests.length, 2);
  assert.deepEqual(store.getSnapshot().availableLocales, ['ko'], 'Hold last good state during recovery');
  answer(requests[1]);
  store.setLocale('en');
  assert.equal(store.t('demo:hello'), 'later');

  const invalid = advance([catalog('new base'), foreign('latest')]);
  invalid.outcomes[1].base.catalogVersion = 99;
  const before = store.getSnapshot();
  receive(invalid);
  assert.equal(store.getSnapshot(), before, 'A bad outcome cannot commit another changed pair');
  assert.match(errors[0].message, /immutable baseline/);
  assert.equal(requests.length, 3);
  hot.emit('vite:ws:disconnect');
  answer(requests[2]);
  receive(invalid);
  assert.equal(store.getSnapshot(), before);
  hot.emit('vite:ws:connect');
  assert.equal(requests[3].eagerUpdates, 'delta-v1');
  answer(requests[3]);
  assert.equal(store.t('demo:hello'), 'latest');
  receive(advance([current[0], foreign('after reconnect')]));
  assert.equal(store.t('demo:hello'), 'after reconnect');
  const { baseRevision, revision } = advance([current[0], foreign('legacy full update')]);
  hot.emit(SNAPSHOT_EVENT, { kind: 'update', sessionId: 'one', baseLocale: 'ko', baseRevision, revision,
    catalogs: JSON.parse(JSON.stringify(current)) });
  assert.equal(store.t('demo:hello'), 'legacy full update');
  receive(advance([current[0], foreign('patch from full baseline')]));
  assert.equal(store.t('demo:hello'), 'patch from full baseline');
  stop();
  assert.equal(hot.listenerCount(EAGER_DELTA_EVENT), 0);
});

test('failed initial request releases binding so connect can be retried', t => {
  const { hot, store } = fixture(t);
  hot.send = () => { throw new Error('socket unavailable'); };
  assert.throws(() => connectDev(store, { hot }), /socket unavailable/);
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 0);
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 0, '다시 연결'));
  const stop = connectDev(store, { hot });
  assert.equal(store.t('demo:hello'), '다시 연결');
  stop();
});

test('store disposal releases its bridge without closing another store binding', t => {
  const { hot, store } = fixture(t);
  const other = createStore({ baseLocale: 'ko', locale: 'ko', catalogs: [catalog('다른 store')] });
  t.after(() => other.dispose());
  connectDev(store, { hot });
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 0, '다른 store'));
  connectDev(other, { hot });
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 2);
  store.dispose();
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 1);
  hot.emit(SNAPSHOT_EVENT, payload(1, '다른 store 갱신'));
  assert.equal(other.t('demo:hello'), '다른 store 갱신');
  other.dispose();
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 0);
  assert.equal(hot.listenerCount(DIAGNOSTIC_EVENT), 0);
});

test('single store binding and idempotent stop/dispose remove all listeners', t => {
  const { hot, store, disposers } = fixture(t);
  const stop = connectDev(store, { hot });
  assert.equal(connectDev(store, { hot }), stop);
  stop(); stop();
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 0);
  const again = connectDev(store, { hot });
  assert.notEqual(again, stop);
  assert.equal(disposers.length, 1);
  disposers[0](); disposers[0]();
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 0);
  assert.equal(hot.listenerCount(DIAGNOSTIC_EVENT), 0);
});

test('malformed envelope, wrong base and invalid registry retain last good store', t => {
  const { hot, store } = fixture(t);
  const errors = [];
  const stop = connectDev(store, { hot, onDiagnostic: d => errors.push(d) });
  t.after(stop);
  hot.emit(SNAPSHOT_EVENT, null);
  hot.emit(SNAPSHOT_EVENT, { ...payload(1, 'wrong'), baseLocale: 'en' });
  hot.emit(SNAPSHOT_EVENT, { ...payload(1, 'wrong'), catalogs: [] });
  assert.equal(errors.length, 3);
  assert.equal(store.t('demo:hello'), '초기');
  hot.emit(SNAPSHOT_EVENT, payload(1, '복구'));
  assert.equal(store.t('demo:hello'), '복구');
});

test('subscriber failure reports committed update without replaying it', t => {
  const { hot, store } = fixture(t);
  let calls = 0;
  const errors = [];
  store.subscribe(() => { calls++; throw new Error('render failed'); });
  const stop = connectDev(store, { hot, onDiagnostic: d => errors.push(d) });
  t.after(stop);
  hot.emit(SNAPSHOT_EVENT, payload(1, '새 문구'));
  hot.emit(SNAPSHOT_EVENT, payload(1, '중복'));
  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
  assert.equal(store.t('demo:hello'), '새 문구');
});

for (const observer of ['update', 'subscriber']) test(`throwing eager ${observer} and diagnostic views retain the committed revision and binding`, t => {
  const { hot, store, requests } = fixture(t);
  const diagnostics = [];
  const states = [];
  const fail = () => { throw new Error(`${observer} view failed`); };
  if (observer === 'subscriber') store.subscribe(fail);
  let stop;
  assert.doesNotThrow(() => {
    stop = connectDev(store, { hot, ...(observer === 'update' ? { onUpdate: fail } : {}),
      onSyncState: state => states.push(state.status),
      onDiagnostic: diagnostic => { diagnostics.push(diagnostic); throw new Error('diagnostic view failed'); }
    });
  });
  t.after(stop);
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 1);
  assert.equal(states.at(-1), 'connected');
  assert.doesNotThrow(() => hot.emit(SNAPSHOT_EVENT, payload(1, 'committed')));
  assert.equal(store.t('demo:hello'), 'committed');
  const count = diagnostics.length;
  hot.emit(SNAPSHOT_EVENT, payload(1, 'replayed'));
  assert.equal(store.t('demo:hello'), 'committed');
  assert.equal(diagnostics.length, count);
  assert.equal(requests.length, 1, 'Passive failures must not request another snapshot');
  assert.ok(diagnostics.every(diagnostic => diagnostic.operation === 'observer'));
});

for (const shape of ['opaque', 'throwing-message']) test(`an eager update throwing an ${shape} value still commits and keeps its binding`, t => {
  const { hot, store } = fixture(t);
  const error = shape === 'opaque' ? Object.create(null) : new Error('hidden');
  if (shape === 'throwing-message') Object.defineProperty(error, 'message', { get() { throw new Error('unreadable message'); } });
  const diagnostics = [];
  let stop;
  assert.doesNotThrow(() => {
    stop = connectDev(store, { hot, onUpdate: () => { throw error; }, onDiagnostic: diagnostic => diagnostics.push(diagnostic) });
  });
  t.after(stop);
  assert.equal(hot.listenerCount(SNAPSHOT_EVENT), 1);
  assert.doesNotThrow(() => hot.emit(SNAPSHOT_EVENT, payload(1, 'committed despite view error')));
  assert.equal(store.t('demo:hello'), 'committed despite view error');
  assert.ok(diagnostics.length >= 2);
  assert.ok(diagnostics.every(diagnostic => diagnostic.operation === 'observer' && typeof diagnostic.message === 'string' && diagnostic.message.length > 0));
});

test('one throwing eager diagnostic view does not interrupt another store on the shared socket', t => {
  const { hot, store } = fixture(t);
  const other = createStore({ baseLocale: 'ko', locale: 'ko', catalogs: [catalog('other')] });
  t.after(() => other.dispose());
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 0, 'initial'));
  const seen = [];
  const stop = connectDev(store, { hot, onDiagnostic: () => { throw new Error('diagnostic view failed'); } });
  const otherStop = connectDev(other, { hot, onDiagnostic: diagnostic => seen.push(diagnostic) });
  t.after(stop); t.after(otherStop);
  const diagnostic = { message: 'invalid catalog', diagnostics: [] };
  assert.doesNotThrow(() => hot.emit(DIAGNOSTIC_EVENT, diagnostic));
  assert.deepEqual(seen, [diagnostic]);
  assert.doesNotThrow(() => hot.emit(SNAPSHOT_EVENT, payload(1, 'recovered')));
  assert.equal(store.t('demo:hello'), 'recovered');
  assert.equal(other.t('demo:hello'), 'recovered');
});

test('without Vite hot context connectDev is a production no-op', t => {
  const { store } = fixture(t);
  const stop = connectDev(store);
  stop(); stop();
  assert.equal(store.t('demo:hello'), '초기');
});

test('initial handshake coalesces broadcasts and refuses replies behind the observed revision', t => {
  const { hot, store } = fixture(t);
  const requests = [];
  hot.send = (_, request) => requests.push(request);
  connectDev(store, { hot });
  hot.emit('vite:ws:connect');
  assert.equal(requests.length, 1); // Vite buffers the initial send.
  hot.emit(SNAPSHOT_EVENT, payload(2, '중간'));
  hot.emit(SNAPSHOT_EVENT, payload(3, '최신'));
  assert.equal(requests.length, 1);
  assert.equal(store.t('demo:hello'), '초기');
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 2, '늦은 snapshot'));
  assert.equal(requests.length, 2);
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 9, '이전 요청'));
  assert.equal(store.t('demo:hello'), '초기');
  hot.emit(SNAPSHOT_EVENT, reply(requests[1], 3, '최신'));
  assert.equal(store.t('demo:hello'), '최신');
});

test('revision gap requests one snapshot and late replies never roll back a newer update', t => {
  const { hot, store } = fixture(t);
  connectDev(store, { hot });
  hot.emit(SNAPSHOT_EVENT, payload(1, '정상'));
  const requests = [];
  hot.send = (_, request) => requests.push(request);
  hot.emit(SNAPSHOT_EVENT, payload(3, '갭'));
  hot.emit(SNAPSHOT_EVENT, payload(4, '갭 다음'));
  assert.equal(requests.length, 1);
  assert.equal(store.t('demo:hello'), '정상');
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 4, '복구'));
  hot.emit(SNAPSHOT_EVENT, payload(5, '연속 갱신'));
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 4, '중복 응답'));
  assert.equal(store.t('demo:hello'), '연속 갱신');
});

test('disconnect invalidates pending requests and reconnect uses the current locale and namespaces', t => {
  const { hot, store } = fixture(t);
  connectDev(store, { hot });
  const requests = [];
  hot.send = (_, request) => requests.push(request);
  hot.emit(SNAPSHOT_EVENT, payload(3, '갭'));
  hot.emit('vite:ws:disconnect');
  const en = parseCatalog('{"hello":"English"}', { locale: 'en', namespace: 'demo' });
  const help = parseCatalog('{"title":"도움말"}', { locale: 'ko', namespace: 'help' });
  store.replaceCatalogs([catalog('초기'), en, help]);
  store.setLocale('en');
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 3, '연결 끊김 뒤 응답'));
  hot.emit('vite:ws:connect');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].locale, 'en');
  assert.deepEqual(requests[1].namespaces, ['demo', 'help']);
  assert.ok(requests[1].generation > requests[0].generation);
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 9, '이전 연결'));
  assert.equal(store.t('demo:hello'), 'English');
  hot.emit(SNAPSHOT_EVENT, reply(requests[1], 0, '서버 재시작', 'two'));
  assert.equal(store.t('demo:hello'), '서버 재시작');
  hot.emit(SNAPSHOT_EVENT, payload(10, '폐기된 세션', 'one'));
  assert.equal(requests.length, 2);
  assert.equal(store.t('demo:hello'), '서버 재시작');
});

test('multiple stores on one hot context reject each other\'s replies and late diagnostics', t => {
  const { hot, store } = fixture(t);
  const other = createStore({ baseLocale: 'ko', locale: 'ko', catalogs: [catalog('다른 store')] });
  t.after(() => other.dispose());
  const requests = [];
  const errors = [];
  hot.send = (_, request) => requests.push(request);
  connectDev(store, { hot, onDiagnostic: d => errors.push(d) });
  connectDev(other, { hot });
  hot.emit(SNAPSHOT_EVENT, reply(requests[1], 0, '두 번째 응답'));
  assert.equal(store.t('demo:hello'), '초기');
  assert.equal(other.t('demo:hello'), '두 번째 응답');
  hot.emit('vite:ws:disconnect');
  hot.emit('vite:ws:connect');
  hot.emit(DIAGNOSTIC_EVENT, { message: '과거 진단', diagnostics: [], request: requests[0] });
  assert.equal(errors.length, 0);
  hot.emit(SNAPSHOT_EVENT, reply(requests[2], 0, '현재 요청'));
  hot.emit(DIAGNOSTIC_EVENT, { message: '현재 진단', diagnostics: [], request: requests[2] });
  assert.equal(store.t('demo:hello'), '현재 요청');
  assert.equal(errors.length, 1);
});

test('snapshot scope mismatch and invalid request identities retain the last good state', t => {
  const { hot, store } = fixture(t);
  const requests = [];
  const errors = [];
  hot.send = (_, request) => requests.push(request);
  connectDev(store, { hot, onDiagnostic: d => errors.push(d) });
  hot.emit(SNAPSHOT_EVENT, reply({ ...requests[0], generation: 99 }, 0, '다른 generation'));
  hot.emit(SNAPSHOT_EVENT, reply({ ...requests[0], locale: 'en' }, 0, '다른 범위'));
  assert.equal(errors.length, 1);
  assert.equal(store.t('demo:hello'), '초기');
  hot.emit(SNAPSHOT_EVENT, reply(requests[0], 0, '정상 응답'));
  assert.equal(store.t('demo:hello'), '정상 응답');
});

test('stale replies have a retry bound and a later update can recover', t => {
  const { hot, store } = fixture(t);
  const requests = [];
  const errors = [];
  connectDev(store, { hot, onDiagnostic: d => errors.push(d) });
  hot.send = (_, request) => {
    requests.push(request);
    hot.emit(SNAPSHOT_EVENT, reply(request, 0, '오래된 응답'));
  };
  hot.emit(SNAPSHOT_EVENT, payload(3, '갭'));
  assert.equal(requests.length, 3);
  assert.match(errors[0].message, /after 3 attempts/);
  assert.equal(store.t('demo:hello'), '초기');
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 4, '복구'));
  hot.emit(SNAPSHOT_EVENT, payload(4, '최신 알림'));
  assert.equal(store.t('demo:hello'), '복구');
});

test('unanswered snapshots retry with a new generation and stop cancels the reconnect timer', t => {
  const { hot, store } = fixture(t);
  const clock = scheduler();
  const requests = [];
  const errors = [];
  hot.send = (_, request) => requests.push(request);
  const stop = connectDev(store, { hot, requestTimeoutMs: 10,
    runtime: { schedule: clock.schedule, now: clock.now }, onDiagnostic: diagnostic => errors.push(diagnostic) });
  clock.tick(29);
  assert.equal(requests.length, 3);
  assert.equal(errors.length, 0);
  clock.tick(1);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(r => r.generation)).size, 3);
  assert.equal(errors.length, 1);
  assert.equal(clock.size, 0);
  assert.equal(store.t('demo:hello'), '초기');

  hot.emit('vite:ws:disconnect');
  hot.emit('vite:ws:connect');
  assert.equal(requests.length, 4);
  assert.equal(clock.size, 1);
  stop();
  assert.equal(clock.size, 0, 'The pending reconnect timer must be removed before it can fire.');
  clock.tick(40);
  assert.equal(requests.length, 4);
  assert.equal(errors.length, 1);
  assert.equal(hot.listenerCount('vite:ws:disconnect'), 0);
  assert.equal(hot.listenerCount('vite:ws:connect'), 0);
});

test('a first socket connection after exhausted buffered requests starts a fresh handshake', t => {
  const { hot, store } = fixture(t);
  const requests = [];
  hot.send = (_, request) => {
    requests.push(request);
    hot.emit(SNAPSHOT_EVENT, payload(3, '수신 revision'));
    hot.emit(SNAPSHOT_EVENT, reply(request, 0, '오래된 응답'));
  };
  connectDev(store, { hot });
  assert.equal(requests.length, 3);
  hot.send = (_, request) => hot.emit(SNAPSHOT_EVENT, reply(request, 3, '연결 후 복구'));
  hot.emit('vite:ws:connect');
  assert.equal(store.t('demo:hello'), '연결 후 복구');
});
