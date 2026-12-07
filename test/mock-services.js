import fs from 'node:fs';
import { createHash } from 'node:crypto';
import axios from 'axios';

const config = JSON.parse(process.env.TEST_CONFIG);
const stateFile = 'state.json';
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : {};
const trace = call => fs.appendFileSync('trace.jsonl', JSON.stringify(call) + '\n');
const labels = state.$labels ??= {};
const slot = variant => variant ?? '$default';
const hash = value => 'sha256-typed-v1:' + createHash('sha256').update('string\0' + value).digest('hex');
const response = (status, data) => ({ status, data });
const failure = code => ({ ok: false, error: { code } });
let conflict = config.conflict;
let finishFirstWrite;
const firstWrite = new Promise(resolve => {
  finishFirstWrite = resolve;
});

// Keep the real Action's retry and scheduling paths without wall-clock delays.
const originalTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, _delay, ...args) => originalTimeout(callback, 0, ...args);

axios.defaults.adapter = async ({ url, data, headers }) => {
  const body = JSON.parse(data);
  if (url.includes('generativelanguage.googleapis.com')) {
    const prompt = body.contents[0].parts[0].text;
    const variant = prompt.match(/to language code '([^']+)'/)[1];
    const values = JSON.parse(prompt.slice(prompt.indexOf(' as a JSON array: ') + 18, prompt.lastIndexOf('. respond')));
    trace({ operation: 'gemini', variant, values, prompt });
    if (config.slow === variant) {
      await firstWrite;
    }
    const translated = values.map(value => config.invalid === variant
      ? (config.wrongType ? 123 : 'lost placeholder') : `${variant}:${value}`);
    return response(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(translated) }] } }] });
  }
  if (headers.get('X-API-Key') !== 'mock-cache-token') {
    throw new Error('Missing cache credentials');
  }
  const operation = url.split('/').at(-1);
  trace({ operation, body });
  if (operation === 'compare') {
    if (config.unavailable) {
      return response(403, {});
    }
    const entries = body.entries.map(({ key, value }) => {
      const reference_hash = hash(config.wrongFingerprint ? 'different source' : value);
      const stored = state[key] ?? {};
      const current = stored[slot(body.reference_variant)];
      const observed_reference = current ? { hash: hash(current.value) } : { missing: true };
      const hits = body.required_variants.filter(variant => observed_reference.hash === reference_hash
        && stored[variant]?.reference?.hash === reference_hash
        && stored[variant]?.reference?.variant === body.reference_variant);
      return {
        key, reference_hash, observed_reference,
        reference_status: !Object.hasOwn(state, key) ? 'missing_key' : !current ? 'missing_reference'
          : observed_reference.hash === reference_hash ? 'unchanged' : 'changed',
        required_variants: body.required_variants.filter(variant => !hits.includes(variant)),
        cached_values: Object.fromEntries(hits.map(variant => [variant, { ...stored[variant], data_type: 'string' }])),
      };
    });
    return response(200, { entries });
  }
  if (conflict) {
    conflict = config.conflict === 'always';
    for (const item of body.items.filter(item => item.if_reference)) {
      (state[item.key] ??= {})[slot(item.variant)] = { value: 'concurrent source' };
    }
    return response(200, { items: body.items.map(() => failure('reference_conflict')) });
  }
  const failedKeys = new Set(body.items.filter(item => config.failSet && item.value.includes(config.failSet))
    .map(item => item.key));
  const writes = new Map(body.items.filter(item => item.if_reference).map(item => [item.key, item]));
  const conflicts = new Set();
  for (const item of body.items) {
    const previous = state[item.key]?.[slot(item.variant)];
    if (item.if_reference && (previous ? hash(previous.value) !== item.if_reference.hash : !item.if_reference.missing)) {
      conflicts.add(item.key);
    }
    if (item.reference) {
      const pending = writes.get(item.key);
      const reference = pending?.variant === item.reference.variant && pending
        ? pending : state[item.key]?.[slot(item.reference.variant)];
      if (!reference || hash(reference.value) !== item.reference.hash) {
        conflicts.add(item.key);
      }
    }
  }
  if (config.concurrentLabel) {
    for (const item of body.items) {
      if (!Object.hasOwn(state, item.key)) {
        state[item.key] = { unrelated: { value: 'concurrent variant' } };
        labels[item.key] = config.concurrentLabel;
      }
    }
  }
  const newKeys = new Set(body.items.filter(item => !Object.hasOwn(state, item.key)).map(item => item.key));
  const items = body.items.map(item => {
    if (conflicts.has(item.key)) {
      return failure('reference_conflict');
    }
    if (failedKeys.has(item.key)) {
      return failure('permission_denied');
    }
    const stored = state[item.key] ??= {};
    if (newKeys.has(item.key) && typeof item.label === 'string') {
      labels[item.key] = item.label;
    }
    stored[slot(item.variant)] = { value: item.value, reference: item.reference };
    return { ok: true, result: { status: 'changed' } };
  });
  fs.writeFileSync(stateFile, JSON.stringify(state));
  finishFirstWrite();
  if (config.interrupt) {
    process.exit(23);
  }
  if (config.changeSource) {
    fs.appendFileSync('source.arb', '\n');
  }
  return response(200, { items });
};

await import(process.env.TEST_ENTRY);
