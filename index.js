import fs from 'fs';
import axios from 'axios';
import { configureSkevey, translateWithSkevey } from './skevey.js';
import { placeholderSignature } from './placeholders.js';

const BATCH_SIZE = parseInt(process.env.INPUT_BATCH_SIZE || '50', 10); // Process X strings per batch
const MAX_RETRIES = 3;
const RETRY_DELAY = 2000; // 2 seconds

// Helper function to chunk array into batches
function chunkArray(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

// Helper function to sleep
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Helper function to parse JSON, handling markdown code blocks
function parseJsonResponse(text) {
  let cleanedText = text.trim();

  // Remove markdown code blocks if present
  // Matches ```json\n...\n``` or ```\n...\n```
  const codeBlockRegex = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/;
  const match = cleanedText.match(codeBlockRegex);

  if (match) {
    cleanedText = match[1].trim();
  }

  return JSON.parse(cleanedText);
}

// Translate a batch with retry logic
async function translateBatch(batch, targetLangCode, apiKey, batchNumber, totalBatches, model, options, retryCount = 0) {
  try {
    console.log(`[${targetLangCode.toUpperCase()}] [Batch ${batchNumber}/${totalBatches}] Translating ${batch.length} strings...`);

    const sourceLanguage = options?.sourceVariant
      ? `source language code '${options.sourceVariant}'`
      : 'their original language';
    const instructions = options?.validate
      ? 'Preserve ICU argument names, types, and syntax. Translate the human-readable text in plural and select branches.'
      : 'Leave anything inside curly braces in the original language.';
    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        contents: [
          {
            parts: [{
              text: `Translate the following texts from ${sourceLanguage} to language code '${targetLangCode}' as a JSON array: ${JSON.stringify(batch)}. respond with just the array, no extra strings, no formatting, ${instructions}`,
            }],
          },
        ],
      },
      {
        timeout: 30000,
      }
    );

    const responseText = response.data.candidates[0]?.content?.parts?.[0]?.text || '[]';
    const translatedValues = parseJsonResponse(responseText);

    if (!Array.isArray(translatedValues) || translatedValues.length !== batch.length) {
      throw new Error('Translation response has an unexpected number of values.');
    }

    if (options?.validate && translatedValues.some((value, index) => {
      if (typeof value !== 'string' || !value.isWellFormed()) {
        return true;
      }
      const signature = placeholderSignature(value);
      return signature === null || signature !== placeholderSignature(batch[index]);
    })) {
      throw new Error('Translation response has invalid strings or placeholders.');
    }

    console.log(`[${targetLangCode.toUpperCase()}] [Batch ${batchNumber}/${totalBatches}] ✓ Successfully translated`);
    return translatedValues;

  } catch {
    if (retryCount < MAX_RETRIES) {
      const delay = RETRY_DELAY * (retryCount + 1);
      console.warn(`[${targetLangCode.toUpperCase()}] [Batch ${batchNumber}/${totalBatches}] Failed: invalid response or request failure`);
      console.log(`[${targetLangCode.toUpperCase()}] [Batch ${batchNumber}/${totalBatches}] Retrying in ${delay / 1000}s... (Attempt ${retryCount + 1}/${MAX_RETRIES})`);
      await sleep(delay);
      return translateBatch(batch, targetLangCode, apiKey, batchNumber, totalBatches, model, options, retryCount + 1);
    } else {
      throw new Error(`[${targetLangCode.toUpperCase()}] [Batch ${batchNumber}/${totalBatches}] Failed after ${MAX_RETRIES} retries: invalid response or request failure`);
    }
  }
}

// Translate to a single target
async function translateToTarget(targetFile, targetLangCode, apiKey, arbData, originalValues, originalKeys, model, sourceVariant) {
  console.log(`\nTranslating to ${targetLangCode} → ${targetFile}`);

  // Split into batches
  const batches = chunkArray(originalValues, BATCH_SIZE);
  const totalBatches = batches.length;

  if (totalBatches > 1) {
    console.log(`Processing in ${totalBatches} batches of up to ${BATCH_SIZE} strings each.`);
  }

  // Translate each batch
  const allTranslations = [];
  for (let i = 0; i < batches.length; i++) {
    const translatedBatch = await translateBatch(
      batches[i],
      targetLangCode,
      apiKey,
      i + 1,
      totalBatches,
      model,
      { sourceVariant }
    );
    allTranslations.push(...translatedBatch);

    // Small delay between batches to avoid rate limiting
    if (i < batches.length - 1) {
      await sleep(500);
    }
  }

  console.log(`[${targetLangCode.toUpperCase()}] ✓ All ${allTranslations.length} strings translated!`);

  // Rebuild ARB file
  const newArb = { ...arbData };
  originalKeys.forEach((key, index) => {
    if (key == '@@locale') {
      newArb[key] = targetLangCode;
      return;
    }
    newArb[key] = allTranslations[index];
  });

  fs.writeFileSync(targetFile, JSON.stringify(newArb, null, 2));
  console.log(`[${targetLangCode.toUpperCase()}] ✓ Created: ${targetFile}`);
}

async function run() {
  try {
    const request = configureSkevey(process.env);
    const sourceVariant = process.env.INPUT_SOURCE_LANG_CODE?.trim() || undefined;
    const sourceFile = process.env.INPUT_SOURCE_FILE;
    const targetFileInput = process.env.INPUT_TARGET_FILE;
    const targetLangCodeInput = process.env.INPUT_TARGET_LANG_CODE;
    const apiKey = process.env.INPUT_GEMINI_API_KEY;
    const parallel = process.env.INPUT_PARALLEL === 'true';
    const llmModel = process.env.INPUT_LLM_MODEL;

    if (!fs.existsSync(sourceFile)) {
      throw new Error(`Source file not found: ${sourceFile}`);
    }

    // Parse comma-separated values
    const targetFiles = targetFileInput.split(',').map(s => s.trim());
    const targetLangCodes = targetLangCodeInput.split(',').map(s => s.trim());

    // Validate counts match
    if (targetFiles.length !== targetLangCodes.length) {
      throw new Error(
        `Mismatch: ${targetFiles.length} target file(s) but ${targetLangCodes.length} language code(s). ` +
        `When using comma-separated values, counts must match.`
      );
    }

    console.log(`Source file: ${sourceFile}`);
    console.log(`Translating to ${targetFiles.length} language(s): ${targetLangCodes.join(', ')}`);
    console.log(`Mode: ${parallel ? 'Parallel' : 'Sequential'}`);

    // Load and parse source ARB file once
    const sourceText = fs.readFileSync(sourceFile, 'utf-8');
    let arbData;
    try {
      arbData = JSON.parse(sourceText);
    } catch {
      throw new Error('Source ARB is not valid JSON.');
    }

    if (request) {
      await translateWithSkevey({
        request, sourceFile, sourceText, arbData, targetFiles, targetLangCodes,
        sourceVariant, model: llmModel, parallel, batchSize: BATCH_SIZE, chunkArray, sleep,
        translateBatch: (batch, variant, number, total) =>
          translateBatch(batch, variant, apiKey, number, total, llmModel, { sourceVariant, validate: true }),
      });
      console.log('All translations completed successfully.');
      return;
    }

    // Extract only string values
    const originalValues = Object.values(arbData).filter(v => typeof v === 'string');
    const originalKeys = Object.keys(arbData).filter(k => typeof arbData[k] === 'string');

    console.log(`Found ${originalValues.length} strings to translate.`);

    if (parallel && targetFiles.length > 1) {
      // Parallel mode: translate all languages simultaneously
      console.log('\n🚀 Starting parallel translation...');

      const translationPromises = targetFiles.map((targetFile, i) =>
        translateToTarget(
          targetFile,
          targetLangCodes[i],
          apiKey,
          arbData,
          originalValues,
          originalKeys,
          llmModel,
          sourceVariant
        )
      );

      await Promise.all(translationPromises);
    } else {
      // Sequential mode: translate languages one by one
      for (let i = 0; i < targetFiles.length; i++) {
        await translateToTarget(
          targetFiles[i],
          targetLangCodes[i],
          apiKey,
          arbData,
          originalValues,
          originalKeys,
          llmModel,
          sourceVariant
        );

        // Delay between languages to avoid rate limiting
        if (i < targetFiles.length - 1) {
          console.log('\nPausing before next language...');
          await sleep(1000);
        }
      }
    }

    console.log('\n✓ All translations completed successfully!');
  } catch (error) {
    console.error('\n✗ Translation failed:');
    console.error(error.message || error);
    process.exit(1);
  }
}

run();
