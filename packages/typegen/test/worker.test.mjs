import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createBaseSchema, parseCatalog } from '@0disoft/saylo-core';
import { TypeGenerator } from '../dist/generator.js';
import { writeGenerated } from '../dist/write.js';
import { serializeFailure, restoreFailure } from '../dist/worker-errors.js';
import { scheduler } from '../../../scripts/test/helpers/scheduler.mjs';

const acquireLock = target => ({ target, active: true, release: async () => {} });
const schema = (name, namespace = 'demo') => [createBaseSchema(parseCatalog(JSON.stringify({ [name]: name }), { locale: 'ko', namespace }))];
class Worker extends EventEmitter {
  jobs = []; terminations = 0;
  ref() {} unref() {}
  postMessage(job) { this.jobs.push(job); }
  async terminate() { this.terminations++; return 0; }
  reply(source, generation = this.jobs.at(-1).generation) { this.emit('message', { generation, source }); }
}

const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };

test('custom workers keep receiving the complete schema and returning a declaration', async t => {
  const worker = new Worker(), writes = [];
  const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker: () => worker,
    write: async (_file, source) => { writes.push(source); return 'written'; } });
  t.after(() => generator.stop());
  const stable = schema('stable', 'other');
  for (const name of ['first', 'second']) {
    const current = [...schema(name), ...stable];
    const pending = generator.update(current);
    assert.deepEqual(worker.jobs.at(-1), { generation: worker.jobs.length,
      schemas: current.map(({ namespace, keys }) => ({ namespace, keys })) });
    worker.reply(name);
    await pending;
  }
  assert.deepEqual(writes, ['first', 'second']);
});

test('worker deadlines ignore wrong and late replies, release timers, and allow a fresh worker', async t => {
  const clock = scheduler(), workers = [], writes = [];
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100, acquireLock,
    createWorker() { const worker = new Worker(); workers.push(worker); return worker; },
    write: async (_file, source) => { writes.push(source); return 'written'; } });
  t.after(() => generator.stop());
  const failed = assert.rejects(generator.update(schema('one')), { code: 'TIMEOUT' });
  clock.tick(99); workers[0].reply('wrong generation', 99); await flush();
  assert.equal(workers[0].terminations, 0);
  clock.tick(1); await failed; await flush();
  assert.equal(workers[0].terminations, 1);
  const recovered = generator.update(schema('two'));
  workers[0].reply('late'); workers[1].reply('two'); await recovered;
  assert.deepEqual(writes, ['two']);
  assert.equal(clock.size, 0);
  await generator.stop(); assert.equal(clock.size, 0);
});

test('worker replies must reach the generator before the render deadline', async t => {
  for (const elapsed of [99, 100, 101]) await t.test(`${elapsed}ms`, async t => {
    for (const fails of [false, true]) {
      const clock = scheduler(), workers = [], writes = [];
      const cause = new Error('render failed');
      let now = 0;
      const generator = new TypeGenerator('generated.d.ts', { schedule: clock.schedule, now: () => now,
        timeoutMs: 100, acquireLock,
        createWorker(signal) {
          const worker = new Worker();
          workers.push({ worker, signal });
          return worker;
        },
        write: async (_file, source) => { writes.push(source); return 'written'; },
      });
      t.after(() => generator.stop());
      const pending = generator.update(schema('one'));
      const expired = elapsed >= 100;
      const checked = expired ? assert.rejects(pending, { code: 'TIMEOUT', message: /Typegen worker timed out/ })
        : fails ? assert.rejects(pending, /render failed/) : pending;

      const { worker, signal } = workers[0];
      assert.equal(clock.size, 1);
      now = elapsed; // The clock advances while the render timer is still queued.
      if (fails) worker.emit('message', { generation: worker.jobs[0].generation, failure: serializeFailure(cause) });
      else worker.reply('one');
      await checked;
      assert.deepEqual(writes, expired || fails ? [] : ['one']);
      assert.equal(signal?.aborted, expired || fails);

      if (expired || fails) {
        await flush();
        assert.equal(worker.terminations, 1);
        if (expired) assert.equal(signal.reason.code, 'TIMEOUT');
        const retry = generator.update(schema('two'));
        workers[1].worker.reply('two');
        await retry;
        assert.deepEqual(writes, ['two']);
      }
      await generator.stop();
      assert.equal(clock.size, 0);
    }
  });
});

test('a write timeout reports promptly but retains ownership until the physical write settles', async () => {
  const clock = scheduler(), worker = new Worker(), release = Promise.withResolvers();
  let released = false, signal, writes = 0;
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100,
    acquireLock: target => ({ target, active: true, release: async () => { released = true; } }),
    createWorker: () => worker,
    write: async (_file, _source, current, options) => {
      writes++; signal = options.signal; await release.promise;
      assert.equal(current(), false); return 'cancelled';
    } });
  const failed = assert.rejects(generator.update(schema('one')), { code: 'TIMEOUT' });
  worker.reply('one'); await flush();
  clock.tick(99); assert.equal(signal.aborted, false);
  clock.tick(1); await failed;
  assert.equal(signal.aborted, true); assert.equal(signal.reason.code, 'TIMEOUT');
  await assert.rejects(generator.update(schema('two')), { code: 'TIMEOUT' });
  assert.equal(writes, 1);
  let stopped = false;
  const stopping = generator.stop().then(() => { stopped = true; }); await flush();
  assert.equal(stopped, false); assert.equal(released, false);
  release.resolve(); await stopping;
  assert.equal(released, true); assert.equal(clock.size, 0);
});

for (const elapsed of [99, 100, 101]) {
  test(`file replacement honors the write deadline at ${elapsed}ms with its timer still pending`, async t => {
    const clock = scheduler(), worker = new Worker();
    const outFile = path.join(realpathSync('.'), 'generated.d.ts');
    const target = process.platform === 'win32' ? outFile.toLowerCase() : outFile;
    let now = 0, signal, replacements = 0, removals = 0;
    const generator = new TypeGenerator(outFile, { schedule: clock.schedule, now: () => now, timeoutMs: 100,
      acquireLock: () => acquireLock(target), createWorker: () => worker,
      write(file, source, current, options) {
        signal = options.signal;
        return writeGenerated(file, source, current, { ...options, operations: {
          read: async () => 'before', mkdir: async () => {}, createId: () => 'fixed-id',
          create: async () => ({
            writeFile: async () => {},
            close: async () => { now = elapsed; assert.equal(clock.size, 1); },
          }),
          replace: async () => { replacements++; return 'written'; },
          remove: async () => { removals++; },
        } });
      } });
    t.after(() => generator.stop());

    const update = generator.update(schema('one'));
    const result = elapsed < 100 ? update : assert.rejects(update, { code: 'TIMEOUT' });
    worker.reply('one');
    await result;
    assert.equal(replacements, elapsed < 100 ? 1 : 0);
    assert.equal(removals, elapsed < 100 ? 0 : 1);
    assert.equal(signal.aborted, elapsed >= 100);
    if (elapsed >= 100) assert.equal(signal.reason.code, 'TIMEOUT');
    await generator.stop();
    assert.equal(clock.size, 0);
  });
}

test('a late write rejection reports the deadline and retains the physical I/O failure', async () => {
  const clock = scheduler(), worker = new Worker();
  const diskError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  let now = 0;
  const generator = new TypeGenerator('generated.d.ts', { schedule: clock.schedule, now: () => now, timeoutMs: 100,
    acquireLock, createWorker: () => worker,
    async write() { now = 101; throw diskError; } });
  try {
    const failed = assert.rejects(generator.update(schema('one')), { code: 'TIMEOUT' });
    worker.reply('one');
    await failed;
  } finally {
    await assert.rejects(generator.stop(), error => error instanceof AggregateError &&
      error.cause.code === 'TIMEOUT' && error.errors[1] === diskError);
  }
  assert.equal(clock.size, 0);
});

test('after a timed out physical write settles a later update can recover without concurrent writes', async t => {
  const clock = scheduler(), workers = [], release = Promise.withResolvers(); let writes = 0;
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100, acquireLock,
    createWorker() { const worker = new Worker(); workers.push(worker); return worker; },
    async write(_file, _source, current) {
      if (++writes === 1) { await release.promise; assert.equal(current(), false); return 'cancelled'; }
      return 'written';
    } });
  t.after(() => generator.stop());
  const failed = assert.rejects(generator.update(schema('one')), { code: 'TIMEOUT' });
  workers[0].reply('one'); await flush(); clock.tick(100); await failed;
  release.resolve(); await flush();
  const recovered = generator.update(schema('two')); workers[1].reply('two'); await recovered;
  assert.equal(writes, 2); assert.equal(clock.size, 0);
});

test('worker errors preserve nested causes and codes across the message boundary', async t => {
  const worker = new Worker(), cause = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const error = new TypeError('render failed', { cause });
  const failure = serializeFailure(error);
  const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker: () => worker });
  t.after(() => generator.stop());
  const failed = assert.rejects(generator.update(schema('one')), e =>
    e.name === 'TypeError' && e.message === 'render failed' && e.cause.code === 'ENOSPC' && e.cause.message === 'disk full');
  worker.emit('message', { generation: worker.jobs[0].generation, error: failure.message, failure }); await failed;
  error.cause = error;
  assert.ok(restoreFailure(serializeFailure(error)) instanceof Error);
  assert.match(serializeFailure({ toString() { throw cause; } }).message, /unreadable/);
});

test('worker termination failure is surfaced by stop with the original operational cause', async () => {
  const worker = new Worker(), original = new Error('worker crashed'), cleanup = new Error('terminate failed');
  worker.terminate = async () => { throw cleanup; };
  const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker: () => worker });
  const failed = assert.rejects(generator.update(schema('one')), e => e === original);
  worker.emit('error', original); await failed;
  await assert.rejects(generator.stop(), e => e instanceof AggregateError && e.cause === original && e.errors[1] === cleanup);
});

test('stop bounds a stalled worker termination and releases output ownership', async () => {
  const clock = scheduler(), worker = new Worker(); let released = false;
  worker.terminate = () => new Promise(() => {});
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100,
    acquireLock: target => ({ target, active: true, release: async () => { released = true; } }), createWorker: () => worker });
  const cancelled = assert.rejects(generator.update(schema('one')), /stopped/);
  const failed = assert.rejects(generator.stop(), { code: 'TIMEOUT' });
  await cancelled; clock.tick(100); await failed;
  assert.equal(released, true); assert.equal(clock.size, 0);
});

test('lock release failures retain the original operational cause', async () => {
  const worker = new Worker(), original = new Error('render failed'), cleanup = new Error('lock cleanup failed');
  const generator = new TypeGenerator('generated.d.ts', { createWorker: () => worker,
    acquireLock: target => ({ target, active: true, release: async () => { throw cleanup; } }) });
  const failed = assert.rejects(generator.update(schema('one')), e => e === original);
  worker.emit('error', original); await failed;
  await assert.rejects(generator.stop(), e => e instanceof AggregateError && e.cause === original && e.errors[1] === cleanup);
});

test('an old writer deadline also bounds recovery queued after a worker failure', async t => {
  const clock = scheduler(), workers = [], release = Promise.withResolvers();
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100, acquireLock,
    createWorker() { const worker = new Worker(); workers.push(worker); return worker; },
    async write() { await release.promise; return 'cancelled'; } });
  t.after(async () => { release.resolve(); await generator.stop(); });
  const crashed = assert.rejects(generator.update(schema('one')), /crashed/);
  workers[0].reply('one'); await flush();
  workers[0].emit('error', new Error('crashed')); await crashed;
  const recovery = assert.rejects(generator.update(schema('two')), { code: 'TIMEOUT' });
  await flush(); // Recovery starts only after the previous worker has terminated.
  workers[1].reply('two'); await flush(); clock.tick(100); await recovery;
  release.resolve(); await flush();
  assert.equal(clock.size, 0);
});

test('invalid deadline durations are rejected before starting work', () => {
  for (const timeoutMs of [0, -1, NaN, Infinity, 2147483648])
    assert.throws(() => new TypeGenerator('generated.d.ts', { timeoutMs }), RangeError);
});

for (const lateFailure of [false, true]) {
  test(`a failed worker's delayed writer cannot corrupt its replacement (${lateFailure ? 'rejected' : 'written'})`, async t => {
    const workers = [], started = Promise.withResolvers(), release = Promise.withResolvers(), writes = [];
    const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker() { const worker = new Worker(); workers.push(worker); return worker; },
      async write(_file, source, isCurrent) {
        writes.push(source);
        if (source === 'old') { started.resolve(); await release.promise; if (lateFailure) throw new Error('old writer failed'); return 'written'; }
        assert.equal(isCurrent(), true); return 'written';
      } });
    t.after(async () => { release.resolve(); await generator.stop(); });
    const old = assert.rejects(generator.update(schema('old')), /worker failed/);
    workers[0].reply('old'); await started.promise;
    workers[0].emit('error', new Error('worker failed')); await old;
    const current = generator.update(schema('current'));
    await flush(); // Let the previous worker release its execution slot.
    workers[1].reply('current');
    workers[0].reply('stale'); workers[0].emit('exit', 1);
    release.resolve(); await current;
    assert.deepEqual(writes, ['old', 'current']);
    assert.equal(workers[1].terminations, 0);
    await generator.update(schema('current')); // The cached current output, not the old writer, is restored.
    assert.equal(writes.at(-1), 'current');
  });
}

test('stop waits for an active writer and ignores late worker results', async () => {
  const worker = new Worker(), started = Promise.withResolvers(), release = Promise.withResolvers(); let writes = 0;
  const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker: () => worker,
    async write(_file, _source, current) { writes++; started.resolve(); await release.promise; assert.equal(current(), false); return 'cancelled'; } });
  const cancelled = assert.rejects(generator.update(schema('one')), /stopped/);
  worker.reply('one'); await started.promise;
  let stopped = false;
  const stopping = generator.stop().then(() => { stopped = true; });
  await cancelled; await Promise.resolve(); assert.equal(stopped, false);
  worker.reply('late'); release.resolve(); await stopping;
  assert.equal(writes, 1); assert.equal(worker.terminations, 1);
  await assert.rejects(generator.update(schema('two')), /stopped/);
});

test('duplicate and wrong-generation results do not start concurrent writes', async t => {
  const worker = new Worker(), started = Promise.withResolvers(), release = Promise.withResolvers(); let writes = 0;
  const generator = new TypeGenerator('generated.d.ts', { acquireLock, createWorker: () => worker,
    async write() { writes++; started.resolve(); await release.promise; return 'written'; } });
  t.after(() => generator.stop());
  const done = generator.update(schema('one'));
  worker.reply('wrong', 99); worker.reply('one'); worker.reply('duplicate');
  await started.promise; assert.equal(writes, 1); release.resolve(); await done;
  await generator.stop(); assert.equal(writes, 1);
});


test('worker retirement coalesces updates until the previous worker actually exits', async t => {
  const workers = [], release = Promise.withResolvers(), writes = [];
  const generator = new TypeGenerator('generated.d.ts', { acquireLock,
    createWorker() { const worker = new Worker(); if (!workers.length) worker.terminate = () => release.promise; workers.push(worker); return worker; },
    write: async (_file, source) => { writes.push(source); return 'written'; } });
  t.after(async () => { release.resolve(0); await generator.stop(); });
  const failed = assert.rejects(generator.update(schema('old')), /worker crashed/);
  workers[0].emit('error', new Error('worker crashed')); await failed;
  const middle = generator.update(schema('middle')), latest = generator.update(schema('latest'));
  middle.catch(() => {}); latest.catch(() => {});
  assert.equal(workers.length, 1, 'retiring worker still owns its execution slot');
  release.resolve(0); await flush();
  assert.equal(workers.length, 2);
  assert.deepEqual(Object.keys(workers[1].jobs[0].schemas[0].keys), ['latest']);
  workers[0].reply('stale'); workers[1].reply('latest'); await Promise.all([middle, latest]);
  assert.deepEqual(writes, ['latest']);
});

test('a retirement deadline cannot permit unlimited live replacement workers', async () => {
  const clock = scheduler(), workers = [], release = Promise.withResolvers();
  const generator = new TypeGenerator('generated.d.ts', { ...clock, timeoutMs: 100, acquireLock,
    createWorker() { const worker = new Worker(); if (!workers.length) worker.terminate = () => release.promise; workers.push(worker); return worker; },
    write: async () => 'written' });
  try {
    const failed = assert.rejects(generator.update(schema('old')), { code: 'TIMEOUT' });
    clock.tick(100); await failed; await flush();
    const queued = assert.rejects(generator.update(schema('queued')), e =>
      e instanceof AggregateError && e.cause.code === 'TIMEOUT' && e.errors[1].code === 'TIMEOUT');
    assert.equal(workers.length, 1);
    clock.tick(100); await queued;
    for (let i = 0; i < 5; i++) await assert.rejects(generator.update(schema(`retry${i}`)), AggregateError);
    assert.equal(workers.length, 1, 'the timed out physical termination retains its slot');
    release.resolve(0); await flush();
    const recovered = generator.update(schema('recovered')); workers[1].reply('recovered'); await recovered;
    assert.equal(workers.length, 2);
  } finally {
    release.resolve(0); await flush();
    await assert.rejects(generator.stop(), e => e instanceof AggregateError && e.cause.code === 'TIMEOUT');
  }
  assert.equal(clock.size, 0);
});

test('failed termination blocks replacement until an observed exit proves retirement', async () => {
  const workers = [], original = new Error('worker crashed'), cleanup = new Error('terminate failed');
  const generator = new TypeGenerator('generated.d.ts', { acquireLock,
    createWorker() { const worker = new Worker(); if (!workers.length) worker.terminate = async () => { throw cleanup; }; workers.push(worker); return worker; },
    write: async () => 'written' });
  try {
    const failed = assert.rejects(generator.update(schema('old')), e => e === original);
    workers[0].emit('error', original); await failed; await flush();
    await assert.rejects(generator.update(schema('blocked')), e => e instanceof AggregateError && e.cause === original);
    assert.equal(workers.length, 1);
    workers[0].emit('exit', 1); await flush();
    const recovered = generator.update(schema('recovered')); workers[1].reply('recovered'); await recovered;
    assert.equal(workers.length, 2);
  } finally {
    await assert.rejects(generator.stop(), e => e instanceof AggregateError && e.cause === original && e.errors[1] === cleanup);
  }
});
