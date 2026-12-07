import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const mock = fileURLToPath(new URL('./mock-services.js', import.meta.url));
const source = { '@@locale': 'es', greeting: 'Hola {name}', bye: 'Adiós', '@greeting': { description: 'Greeting' } };

function scenario(t, { arb = source, locales = ['fr'], bundled = false } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flutter-l10n-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, name);
  const writeSource = value => fs.writeFileSync(file('source.arb'), JSON.stringify(value));
  writeSource(arb);
  return {
    file, writeSource,
    output: variant => JSON.parse(fs.readFileSync(file(variant + '.arb'), 'utf8')),
    run(config = {}, extra = {}) {
      fs.writeFileSync(file('trace.jsonl'), '');
      const cache = config.legacy ? {} : {
        INPUT_SKEVEY_API_URL: 'https://skevey.test', INPUT_SKEVEY_PROJECT_ID: 'project', INPUT_SKEVEY_API_KEY: 'mock-cache-token',
      };
      const entry = new URL(bundled ? '../dist/index.js' : '../index.js', import.meta.url).href;
      const result = spawnSync(process.execPath, [mock], {
        cwd, encoding: 'utf8', timeout: 10000,
        env: {
          ...process.env, INPUT_SKEVEY_API_URL: undefined, INPUT_SKEVEY_PROJECT_ID: undefined, INPUT_SKEVEY_API_KEY: undefined,
          INPUT_SOURCE_FILE: 'source.arb', INPUT_TARGET_FILE: locales.map(locale => locale + '.arb').join(', '),
          INPUT_TARGET_LANG_CODE: locales.join(', '), INPUT_GEMINI_API_KEY: 'mock-gemini-key',
          INPUT_PARALLEL: 'true', INPUT_LLM_MODEL: 'mock-model', INPUT_BATCH_SIZE: '50',
          INPUT_SOURCE_LANG_CODE: '', TEST_CONFIG: JSON.stringify(config), TEST_ENTRY: entry, ...cache, ...extra,
        },
      });
      assert.ifError(result.error);
      const calls = fs.readFileSync(file('trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      return { ...result, calls, gemini: calls.filter(call => call.operation === 'gemini') };
    },
  };
}

test('legacy route keeps original batching and output with a non-English source', t => {
  const action = scenario(t);
  const result = action.run({ legacy: true }, { INPUT_BATCH_SIZE: '2' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.values), [['es', 'Hola {name}'], ['Adiós']]);
  assert.match(result.gemini[0].prompt, /original language/);
  assert.deepEqual(action.output('fr'), { ...source, '@@locale': 'fr', greeting: 'fr:Hola {name}', bye: 'fr:Adiós' });
});

test('default slot, filtered indexing, fully cached rebuild and identical output', t => {
  const action = scenario(t);
  const first = action.run();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.gemini[0].values, ['Hola {name}', 'Adiós']);
  const compare = first.calls[0].body;
  assert.equal(Object.hasOwn(compare, 'reference_variant'), false);
  const set = first.calls.find(call => call.operation === 'set').body.items;
  assert.equal(Object.hasOwn(set[0], 'variant'), false);
  assert.deepEqual(set[0].if_reference, { missing: true });
  assert.deepEqual(Object.keys(set[1].reference), ['hash']);

  action.writeSource({ ...source, bye: 'Hasta mañana' });
  const edited = action.run();
  assert.equal(edited.status, 0, edited.stderr);
  assert.equal(compare.entries[1].key, edited.calls[0].body.entries[1].key);
  assert.deepEqual(edited.gemini[0].values, ['Hasta mañana']);
  fs.unlinkSync(action.file('fr.arb'));
  const cached = action.run();
  assert.equal(cached.status, 0, cached.stderr);
  assert.deepEqual(cached.calls.map(call => call.operation), ['compare']);
  assert.deepEqual(action.output('fr'), { ...source, '@@locale': 'fr', greeting: 'fr:Hola {name}', bye: 'fr:Hasta mañana' });
  fs.utimesSync(action.file('fr.arb'), 100, 100);
  assert.equal(action.run().status, 0);
  assert.equal(fs.statSync(action.file('fr.arb')).mtimeMs, 100000);
});

test('declared source language uses the default slot and copies the source locale', t => {
  const action = scenario(t, { locales: ['fr', 'es'] });
  const result = action.run({}, { INPUT_SOURCE_LANG_CODE: 'es' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[0].body.required_variants, ['fr']);
  assert.equal(Object.hasOwn(result.calls[0].body, 'reference_variant'), false);
  const set = result.calls.find(call => call.operation === 'set').body.items;
  assert.equal(Object.hasOwn(set[0], 'variant'), false);
  assert.deepEqual(Object.keys(set[1].reference), ['hash']);
  assert.match(result.gemini[0].prompt, /source language code 'es'/);
  assert.deepEqual(action.output('es'), source);
  const rerun = action.run({}, { INPUT_SOURCE_LANG_CODE: 'es' });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(rerun.calls.map(call => call.operation), ['compare']);
});

test('interrupted run retains successful locale and retries only the missing variant', t => {
  const action = scenario(t, { arb: { greeting: source.greeting }, locales: ['fr', 'de'] });
  const first = action.run({ interrupt: true }, { INPUT_PARALLEL: 'false' });
  assert.equal(first.status, 23);
  assert.equal(fs.existsSync(action.file('fr.arb')), false);
  assert.deepEqual(first.gemini.map(call => call.variant), ['fr']);
  const resumed = action.run();
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(resumed.gemini.map(call => call.variant), ['de']);
  assert.equal(action.output('fr').greeting, 'fr:Hola {name}');
  const set = resumed.calls.find(call => call.operation === 'set').body.items;
  assert.deepEqual(set.map(item => item.variant), ['de']);
});

test('invalid translations cannot advance the reference, and other locales finish', t => {
  const action = scenario(t, { arb: { greeting: source.greeting }, locales: ['fr', 'de'] });
  const failed = action.run({ invalid: 'fr', wrongType: true });
  assert.equal(failed.status, 1);
  assert.equal(fs.existsSync(action.file('fr.arb')), false);
  assert.equal(action.output('de').greeting, 'de:Hola {name}');
  action.writeSource({ greeting: 'Buenas {name}' });
  const bothFailed = action.run({ invalid: 'fr' }, { INPUT_TARGET_FILE: 'fr.arb', INPUT_TARGET_LANG_CODE: 'fr' });
  assert.equal(bothFailed.status, 1);
  assert.equal(bothFailed.calls.some(call => call.operation === 'set'), false);
});

test('failed item receipts prevent incomplete output', t => {
  const action = scenario(t);
  const result = action.run({ failSet: 'fr:Adiós' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /failed or invalid mutation receipt/);
  assert.equal(fs.existsSync(action.file('fr.arb')), false);
});

test('reference conflict recomparison reuses translations for the same fingerprint', t => {
  const action = scenario(t);
  const result = action.run({ conflict: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.operation), ['compare', 'gemini', 'set', 'compare', 'set']);
  assert.equal(result.calls[2].body.items[1].reference.hash, result.calls[4].body.items[1].reference.hash);
  assert.notDeepEqual(result.calls[2].body.items[0].if_reference, result.calls[4].body.items[0].if_reference);
});

test('partial and unavailable cache configuration fail before Gemini', t => {
  const action = scenario(t);
  const partial = action.run({}, { INPUT_SKEVEY_PROJECT_ID: '' });
  assert.equal(partial.status, 1);
  assert.deepEqual(partial.calls, []);
  const unavailable = action.run({ unavailable: true });
  assert.equal(unavailable.status, 1);
  assert.deepEqual(unavailable.calls.map(call => call.operation), ['compare']);
});

test('source changes after persistence stop output writes', t => {
  const action = scenario(t);
  const result = action.run({ changeSource: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Source ARB changed/);
  assert.equal(fs.existsSync(action.file('fr.arb')), false);
});

test('checked-in bundle can run a cached source-locale-only invocation', t => {
  const action = scenario(t, { locales: ['es'], bundled: true });
  const result = action.run({}, { INPUT_SOURCE_LANG_CODE: 'es' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(action.output('es'), source);
});

test('mutation batches keep same-key groups together under the 100-item limit', t => {
  const arb = Object.fromEntries(Array.from({ length: 51 }, (_, index) => ['key_' + index, 'Source ' + index]));
  const action = scenario(t, { arb });
  const result = action.run();
  assert.equal(result.status, 0, result.stderr);
  const sets = result.calls.filter(call => call.operation === 'set');
  assert.deepEqual(sets.map(call => call.body.items.length), [100, 2]);
  for (const call of sets) {
    for (let index = 0; index < call.body.items.length; index += 2) {
      const [sourceItem, french] = call.body.items.slice(index, index + 2);
      assert.equal(sourceItem.key, french.key);
      assert.equal(french.variant, 'fr');
    }
  }
});

test('ICU plural branches and nested arguments survive validation', async () => {
  const { placeholderSignature } = await import('../placeholders.js');
  const source = '{count, plural, one {One item} other {{name} has {count} items}}';
  const french = '{count, plural, one {Un article} other {{name} a {count} articles}}';
  assert.notEqual(placeholderSignature(source), null);
  assert.equal(placeholderSignature(source), placeholderSignature(french));
  assert.notEqual(placeholderSignature(source), placeholderSignature(french.replace('{name}', 'Jean')));
  assert.equal(placeholderSignature(french.slice(0, -1)), null);
});

test('persistent reference conflicts stop after bounded retries', t => {
  const action = scenario(t);
  const result = action.run({ conflict: 'always' });
  assert.equal(result.status, 1);
  assert.equal(result.gemini.length, 1);
  assert.equal(result.calls.filter(call => call.operation === 'compare').length, 4);
  assert.equal(result.calls.filter(call => call.operation === 'set').length, 4);
  assert.match(result.stderr, /reference conflict retry limit/);
  assert.equal(fs.existsSync(action.file('fr.arb')), false);
});

test('mutation request byte limit counts UTF-8, including the request envelope', t => {
  const arb = Object.fromEntries(Array.from({ length: 45 }, (_, index) =>
    ['key_' + index, '界'.repeat(9000)]));
  const action = scenario(t, { arb });
  const result = action.run();
  assert.equal(result.status, 0, result.stderr);
  const sets = result.calls.filter(call => call.operation === 'set');
  assert.ok(sets.every(call => Buffer.byteLength(JSON.stringify(call.body)) <= 2 * 1024 ** 2));
  // The byte cap can force a split even when the item-count cap would fit.
  assert.equal(sets.length, 2);
  assert.ok(sets[0].body.items.length < 100);
});

test('empty Skevey action inputs keep caching disabled', t => {
  const action = scenario(t);
  const result = action.run({}, {
    INPUT_SKEVEY_API_URL: '', INPUT_SKEVEY_PROJECT_ID: '', INPUT_SKEVEY_API_KEY: '',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(call => call.operation), ['gemini']);
});


test('parallel locales persist as they finish and recover an already-written reference', t => {
  const action = scenario(t, { arb: { greeting: source.greeting }, locales: ['fr', 'de'] });
  const result = action.run({ slow: 'de' });
  assert.equal(result.status, 0, result.stderr);
  const writes = result.calls.filter(call => call.operation === 'set');
  assert.deepEqual(writes.map(call => call.body.items.at(-1).variant), ['fr', 'de', 'de']);
  assert.deepEqual(writes.at(-1).body.items.map(item => item.variant), ['de']);
  assert.match(result.stdout, /\[fr\] Cache finished: 1 translations persisted, 1\/1 verified/);
  assert.ok(result.stdout.indexOf('[fr] Caching') < result.stdout.indexOf('[DE] [Batch 1/1] ✓'));
  assert.match(result.stdout, /ARB files: 2 written, 0 unchanged, 0 skipped/);
});

test('incorrect Skevey fingerprints fail before Gemini', t => {
  const action = scenario(t);
  const result = action.run({ wrongFingerprint: true });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls.map(call => call.operation), ['compare']);
  assert.match(result.stderr, /Invalid Skevey comparison row/);
});

test('invalid Unicode source values fail before calling Skevey or Gemini', t => {
  const action = scenario(t, { arb: { greeting: '\ud800' } });
  const result = action.run();
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, []);
  assert.match(result.stderr, /invalid Unicode/);
});

test('new records use the exact non-English ARB message key as their label', t => {
  const arb = { '@@locale': 'fr', welcomeTitle: 'Bienvenue', '@welcomeTitle': 'Dashboard context' };
  const action = scenario(t, { arb, locales: ['es'] });
  const result = action.run({}, { INPUT_SOURCE_LANG_CODE: 'fr' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.gemini.map(call => call.values), [['Bienvenue']]);
  const [reference, translation] = result.calls.find(call => call.operation === 'set').body.items;
  assert.equal(reference.label, 'welcomeTitle');
  assert.equal(Object.hasOwn(translation, 'label'), false);
  assert.equal(reference.key, translation.key);
  assert.deepEqual(action.output('es'), { ...arb, '@@locale': 'es', welcomeTitle: 'es:Bienvenue' });
});

for (const label of ['Dashboard title', undefined]) {
  test(`translation updates preserve ${label ? 'dashboard-edited labels' : 'existing unlabeled records'}`, t => {
    const arb = { welcomeTitle: 'Bienvenue' };
    const action = scenario(t, { arb, locales: ['es'] });
    const first = action.run();
    assert.equal(first.status, 0, first.stderr);
    const key = first.calls[0].body.entries[0].key;
    const statePath = action.file('state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.$labels[key] = label;
    if (label === undefined) {
      // A record can exist without the requested source slot.
      delete state[key].$default;
    }
    fs.writeFileSync(statePath, JSON.stringify(state));
    action.writeSource({ welcomeTitle: 'Bienvenue à tous' });
    const updated = action.run();
    assert.equal(updated.status, 0, updated.stderr);
    const items = updated.calls.find(call => call.operation === 'set').body.items;
    assert.ok(items.every(item => item.key === key && !Object.hasOwn(item, 'label')));
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).$labels[key], label);
    assert.equal(action.output('es').welcomeTitle, 'es:Bienvenue à tous');
    assert.equal(action.run().gemini.length, 0);
  });
}

test('a concurrent record creation keeps its server-side label', t => {
  const action = scenario(t, { arb: { welcomeTitle: 'Bienvenue' } });
  const result = action.run({ concurrentLabel: 'Concurrent title' });
  assert.equal(result.status, 0, result.stderr);
  const [reference] = result.calls.find(call => call.operation === 'set').body.items;
  assert.equal(reference.label, 'welcomeTitle');
  const state = JSON.parse(fs.readFileSync(action.file('state.json'), 'utf8'));
  assert.equal(state.$labels[reference.key], 'Concurrent title');
});
