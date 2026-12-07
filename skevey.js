import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';

const PROMPT_VERSION = '1';
const HASH = /^sha256-typed-v1:[a-f0-9]{64}$/;
const CONFLICT_RETRIES = 3;

export function configureSkevey(env) {
  const { INPUT_SKEVEY_API_URL: url, INPUT_SKEVEY_PROJECT_ID: project, INPUT_SKEVEY_API_KEY: key } = env;
  if ([url, project, key].every(value => value === undefined || value === '')) {
    return;
  }
  if (key) {
    console.log('::add-mask::' + key.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A'));
  }
  if (![url, project, key].every(value => value?.trim())) {
    throw new Error('Provide skevey_api_url, skevey_project_id, and skevey_api_key together.');
  }

  return async (operation, body) => {
    const endpoint = `${url.replace(/\/+$/, '')}/v1/projects/${encodeURIComponent(project)}/kv/batch/${operation}`;
    let response;
    try {
      response = await axios.post(endpoint, body, {
        headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
        timeout: 30000,
        maxRedirects: 0,
        validateStatus: () => true,
      });
    } catch {
      throw new Error(`Skevey ${operation} request failed.`);
    }
    return response;
  };
}

// Groups are indivisible for mutations. Count the serialized envelope, separators,
// and UTF-8 bytes exactly, without serializing the whole batch for each item.
function* batches(groups, field, options, maxItems, maxBytes) {
  const overhead = Buffer.byteLength(JSON.stringify({ ...options, [field]: [] }));
  let items = [];
  let bytes = overhead;
  for (const group of groups) {
    const size = group.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)), group.length - 1);
    if (size + overhead > maxBytes || group.length > maxItems) {
      throw new Error(`A Skevey ${field} group exceeds the request limits.`);
    }
    if (items.length && (items.length + group.length > maxItems || bytes + size + 1 > maxBytes)) {
      yield items;
      items = [];
      bytes = overhead;
    }
    bytes += size + (items.length ? 1 : 0);
    items.push(...group);
  }
  if (items.length) {
    yield items;
  }
}

function httpFailure(operation, status) {
  return new Error(`Skevey ${operation} failed (HTTP ${status}).`);
}

async function compare(request, entries, variants, sourceVariant) {
  const options = {
    required_variants: variants,
    include_cached_values: true,
    ...(sourceVariant && { reference_variant: sourceVariant }),
  };
  const rows = new Map();
  async function read(entries) {
    const { status, data } = await request('compare', { ...options, entries });
    if (entries.length > 1 && (status === 413 || (status === 503 && data?.error?.code === 'comparison_deadline'))) {
      const middle = Math.floor(entries.length / 2);
      await read(entries.slice(0, middle));
      await read(entries.slice(middle));
      return;
    }
    if (status !== 200) {
      throw httpFailure('compare', status);
    }
    const expected = new Set(entries.map(entry => entry.key));
    if (!Array.isArray(data?.entries) || data.entries.length !== expected.size) {
      throw new Error('Invalid Skevey comparison response.');
    }
    for (const row of data.entries) {
      if (!expected.delete(row?.key) || !HASH.test(row.reference_hash)
        || !(row.observed_reference?.missing === true || HASH.test(row.observed_reference?.hash))
        || !Array.isArray(row.required_variants)
        || row.required_variants.some(variant => !variants.includes(variant))) {
        throw new Error('Invalid Skevey comparison row.');
      }
      for (const variant of variants) {
        if (row.required_variants.includes(variant)) {
          continue;
        }
        const cached = Object.hasOwn(row.cached_values ?? {}, variant) && row.cached_values[variant];
        if (row.observed_reference.hash !== row.reference_hash || typeof cached?.value !== 'string'
          || cached.data_type !== 'string' || cached.reference?.hash !== row.reference_hash
          || cached.reference?.variant !== sourceVariant) {
          throw new Error('Invalid verified value in Skevey comparison.');
        }
      }
      rows.set(row.key, row);
    }
  }
  for (const batch of batches(entries.map(entry => [entry]), 'entries', options,
    Math.min(5000, Math.floor(100000 / Math.max(1, variants.length))), 8 * 1024 ** 2)) {
    await read(batch);
  }
  return rows;
}

function mutations(message, sourceVariant) {
  const { entry, row, generated } = message;
  const reference = { ...(sourceVariant && { variant: sourceVariant }), hash: row.reference_hash };
  const items = row.required_variants.filter(variant => generated.has(variant)).map(variant => ({
    key: entry.key,
    variant,
    value: generated.get(variant),
    reference,
  }));
  if (items.length && row.observed_reference.hash !== row.reference_hash) {
    items.unshift({
      ...entry,
      ...(sourceVariant && { variant: sourceVariant }),
      if_reference: row.observed_reference,
    });
  }
  return items;
}

async function persist(request, messages, variants, sourceVariant) {
  const failures = [];
  let pending = messages;
  for (let attempt = 0; pending.length; attempt++) {
    const conflicts = new Map();
    const byKey = new Map(pending.map(message => [message.entry.key, message]));
    const groups = pending.map(message => mutations(message, sourceVariant)).filter(group => group.length);
    for (const items of batches(groups, 'items', {}, 100, 2 * 1024 ** 2)) {
      const { status, data } = await request('set', { items });
      if (status !== 200) {
        throw httpFailure('set', status);
      }
      if (!Array.isArray(data?.items) || data.items.length !== items.length) {
        throw new Error('Invalid Skevey mutation receipt count.');
      }
      const failedKeys = new Set();
      items.forEach((item, index) => {
        const receipt = data.items[index];
        if (receipt?.ok === true && ['changed', 'unchanged'].includes(receipt.result?.status)) {
          return;
        }
        failedKeys.add(item.key);
        if (receipt?.ok === false && receipt.error?.code === 'reference_conflict') {
          const message = byKey.get(item.key);
          message.verified.clear();
          conflicts.set(item.key, message);
        } else {
          failures.push('Skevey returned a failed or invalid mutation receipt.');
        }
      });
      for (const item of items) {
        if (item.reference && !failedKeys.has(item.key)) {
          byKey.get(item.key).verified.set(item.variant, item.value);
        }
      }
    }
    if (attempt === CONFLICT_RETRIES) {
      if (conflicts.size) {
        failures.push('Skevey reference conflict retry limit reached.');
      }
      break;
    }
    pending = [...conflicts.values()];
    if (pending.length) {
      const rows = await compare(request, pending.map(message => message.entry), variants, sourceVariant);
      for (const message of pending) {
        const row = rows.get(message.entry.key);
        if (row.reference_hash !== message.row.reference_hash) {
          message.generated.clear();
          failures.push('Skevey returned a different source fingerprint during conflict recovery.');
        }
        message.row = row;
        useHits(message, variants);
      }
    }
  }
  return failures;
}

function useHits(message, variants) {
  message.verified.clear();
  for (const variant of variants) {
    if (!message.row.required_variants.includes(variant)) {
      message.verified.set(variant, message.row.cached_values[variant].value);
    }
  }
}

export async function translateWithSkevey({
  request, sourceFile, sourceText, arbData, targetFiles, targetLangCodes,
  sourceVariant, model, parallel, batchSize, chunkArray, sleep, translateBatch,
}) {
  const variants = [...new Set(targetLangCodes)].filter(variant => variant !== sourceVariant);
  if (variants.length > 50 || !Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error('Skevey mode requires at most 50 target variants and a positive batch size.');
  }
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const repository = process.env.GITHUB_REPOSITORY
    ? [process.env.GITHUB_SERVER_URL || 'https://github.com', process.env.GITHUB_REPOSITORY]
    : [workspace];
  const scope = [repository, path.relative(workspace, sourceFile).split(path.sep).join('/'),
    model, PROMPT_VERSION, sourceVariant ?? null];
  const messages = Object.entries(arbData)
    .filter(([key, value]) => key !== '@@locale' && typeof value === 'string')
    .map(([key, value]) => ({
      arbKey: key,
      entry: { key: 'flutter-l10n:' + createHash('sha256').update(JSON.stringify([...scope, key])).digest('hex'), value },
      verified: new Map(),
      generated: new Map(),
    }));

  const failures = [];
  if (variants.length && messages.length) {
    const rows = await compare(request, messages.map(message => message.entry), variants, sourceVariant);
    for (const message of messages) {
      message.row = rows.get(message.entry.key);
      useHits(message, variants);
    }
    async function translateVariant(variant) {
      const needed = messages.filter(message => message.row.required_variants.includes(variant));
      const chunks = chunkArray(needed, batchSize);
      for (const [index, chunk] of chunks.entries()) {
        try {
          const values = await translateBatch(chunk.map(message => message.entry.value),
            variant, index + 1, chunks.length);
          chunk.forEach((message, i) => message.generated.set(variant, values[i]));
        } catch {
          failures.push(`Translation failed for ${variant}, batch ${index + 1}.`);
        }
        if (index + 1 < chunks.length) {
          await sleep(500);
        }
      }
    }
    if (parallel) {
      await Promise.all(variants.map(translateVariant));
    } else {
      for (const [index, variant] of variants.entries()) {
        await translateVariant(variant);
        if (index + 1 < variants.length && variants.slice(index + 1).some(next =>
          messages.some(message => message.row.required_variants.includes(next)))) {
          await sleep(1000);
        }
      }
    }
    try {
      failures.push(...await persist(request, messages, variants, sourceVariant));
    } catch (error) {
      failures.push(error.message);
    }
  }

  for (const [index, target] of targetFiles.entries()) {
    const variant = targetLangCodes[index];
    if (variant !== sourceVariant && messages.some(message => !message.verified.has(variant))) {
      failures.push(`No complete verified output for ${variant}.`);
      continue;
    }
    const output = { ...arbData };
    for (const message of messages) {
      output[message.arbKey] = variant === sourceVariant ? message.entry.value : message.verified.get(variant);
    }
    if (typeof output['@@locale'] === 'string') {
      output['@@locale'] = variant;
    }
    const content = JSON.stringify(output, null, 2);
    if (fs.readFileSync(sourceFile, 'utf8') !== sourceText) {
      throw new Error('Source ARB changed during translation.');
    }
    try {
      if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content) {
        fs.writeFileSync(target, content);
      }
    } catch {
      failures.push(`Could not write the target ARB for ${variant}.`);
    }
  }
  if (failures.length) {
    throw new Error([...new Set(failures)].join(' '));
  }
}
