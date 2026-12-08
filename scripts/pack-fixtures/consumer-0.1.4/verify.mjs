import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { InvalidArgumentError, UnknownMessageError } from '@0disoft/saylo-core/runtime';
import { build } from 'vite';

const [cli] = process.argv.slice(2);
for (const [locale, status] of [['fr', 0], ['ja', 1]]) {
  const result = spawnSync(process.execPath, [cli, 'check', '--locales', locale, '--json'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'saylo-check/v1');
  assert.deepEqual(report.diagnostics.map(({ code, locale, namespace, id, severity }) => ({ code, locale, namespace, id, severity })),
    status === 0 ? [] : [{ code: 'MISSING_MESSAGE', locale: 'ja', namespace: 'demo', id: 'items', severity: 'error' }]);
}

const output = await build({ logLevel: 'silent', build: { ssr: 'consumer.ts', rolldownOptions: { preserveEntrySignatures: 'strict' } } });
const entry = output.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
const { createEager, renderBoot, rehydrate } = await import(new URL(`./dist/${entry.fileName}`, import.meta.url));
const frozen = JSON.parse(await readFile(new URL('boot-0.1.4.json', import.meta.url), 'utf8'));

function verifyTranslation(instance) {
  assert.equal(instance.t('demo:greeting', { name: 'Saylo' }), 'こんにちは Saylo');
  // Japanese would select 'other' for zero. The French fallback supplies both the message and its plural rules.
  assert.equal(instance.t('demo:items', { count: 0 }), 'FR one');
  assert.throws(() => instance.t('demo:items', { count: '0' }), InvalidArgumentError);
  assert.throws(() => instance.t('demo:unknown'), UnknownMessageError);
}

for (const [kind, format] of [['expanded', 'saylo-boot-v1'], ['compact', 'saylo-boot-v2']]) {
  const currentBoot = await renderBoot(kind === 'compact');
  assert.equal(JSON.parse(currentBoot).format, format);
  // These payloads were produced by the published 0.1.4 core. A candidate's own round trip is also checked.
  for (const boot of [JSON.stringify(frozen[kind]), currentBoot]) {
    const instance = rehydrate(boot);
    try {
      assert.equal(instance.getServerSnapshot(), instance.getSnapshot());
      verifyTranslation(instance);
    } finally { instance.dispose(); }
  }
}

const boot = await renderBoot();
for (const createInstance of [createEager, () => rehydrate(boot)]) {
  const instance = createInstance();
  try {
    verifyTranslation(instance);
    const before = instance.getSnapshot();
    const seen = [];
    const failure = new Error('subscriber failure');
    instance.subscribe(snapshot => {
      assert.equal(instance.getSnapshot(), snapshot);
      seen.push(`first ${snapshot.stateRevision}`);
      if (snapshot.stateRevision === 1) {
        leave();
        instance.subscribe(next => seen.push(`late ${next.stateRevision}`));
        assert.equal(instance.setPseudoLocale('long'), undefined);
        assert.equal(instance.getSnapshot(), snapshot);
        throw failure;
      }
    });
    const leave = instance.subscribe(snapshot => seen.push(`removed ${snapshot.stateRevision}`));
    instance.subscribe(snapshot => seen.push(`last ${snapshot.stateRevision}`));

    assert.throws(() => instance.setPseudoLocale('accent'), error =>
      error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === failure);
    assert.deepEqual(seen, ['first 1', 'last 1', 'first 2', 'last 2', 'late 2']);
    assert.equal(instance.getSnapshot().pseudoLocale, 'long');
    assert.equal(instance.setPseudoLocale('long'), undefined);
    assert.equal(seen.length, 5);
    assert.equal(before.t('demo:items', { count: 0 }), 'FR one');
  } finally { instance.dispose(); }

  const closing = createInstance();
  closing.subscribe(() => {
    closing.setPseudoLocale('long');
    closing.dispose();
  });
  closing.subscribe(() => assert.fail('Disposal must suppress remaining listeners and queued updates.'));
  closing.setPseudoLocale('accent');
  assert.equal(closing.getSnapshot().pseudoLocale, 'accent');
}

const lazy = rehydrate(boot);
try {
  const failure = new Error('lazy subscriber failure');
  lazy.subscribe(() => { throw failure; });
  const request = lazy.setLocale('en');
  assert.ok(request instanceof Promise);
  await assert.rejects(request, error => error instanceof AggregateError && error.errors[0] === failure);
  assert.equal(lazy.getSnapshot().locale, 'en');
} finally { lazy.dispose(); }

console.log('[pack] 0.1.4 consumer: CLI, Vite SSR, frozen boot payloads, translation and notifications passed.');
