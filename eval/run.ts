import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { buildContextBlock } from '../src/agent/context.ts';
import { hasModelCredentials, runAgentTurn } from '../src/agent/loop.ts';
import { loadConfig } from '../src/config.ts';
import { recallMemory } from '../src/memory/recall.ts';
import { MessageStore } from '../src/memory/store.ts';
import { buildEvalCases, createFixtureProvider, type FixtureEntry } from './cases.ts';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function makeMockModel(
  steps: NonNullable<ReturnType<typeof buildEvalCases>[number]['mockSteps']>
): LanguageModel {
  let stepIndex = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      const step = steps[stepIndex] ?? { text: 'No response configured.' };
      stepIndex += 1;

      const parts: Array<Record<string, unknown>> = [];
      if (step.toolCalls && step.toolCalls.length > 0) {
        for (let i = 0; i < step.toolCalls.length; i++) {
          const tc = step.toolCalls[i];
          if (!tc) continue;
          const inputWithObjective =
            tc.name === 'web_search' && !('objective' in tc.input)
              ? { objective: 'Retrieve evidence for evaluation case', ...tc.input }
              : tc.input;
          parts.push({
            type: 'tool-call',
            toolCallId: `call_${stepIndex}_${i}`,
            toolName: tc.name,
            input: JSON.stringify(inputWithObjective),
          });
        }
        parts.push({
          type: 'finish',
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 30, text: 30, reasoning: 0 },
          },
        });
      } else {
        const text = step.text ?? '';
        parts.push({ type: 'text-start', id: 't1' });
        parts.push({ type: 'text-delta', id: 't1', delta: text });
        parts.push({ type: 'text-end', id: 't1' });
        parts.push({
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 150, noCache: 150, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 60, text: 60, reasoning: 0 },
          },
        });
      }

      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) {
              controller.enqueue(part as never);
            }
            controller.close();
          },
        }),
      };
    },
  });
}

async function runSingleEvalCase(options: {
  evalCase: ReturnType<typeof buildEvalCases>[number];
  fixtures: FixtureEntry[];
  config: ReturnType<typeof loadConfig>;
  live: boolean;
  rep: number;
}): Promise<{
  pass: boolean;
  ttftMs: number | null;
  totalMs: number;
  searches: number;
  inputTokens: number;
  outputTokens: number;
}> {
  const { evalCase, fixtures, config, live, rep } = options;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimi-eval-'));
  const store = new MessageStore(path.join(tmpDir, 'messages.jsonl'));
  await store.load();
  const conversationId = randomUUID();

  try {
    if (evalCase.seed) {
      await evalCase.seed(store, conversationId);
    }

    const recall = recallMemory(
      store,
      evalCase.message,
      evalCase.now,
      evalCase.timeZone,
      conversationId
    );
    const contextSnapshot = buildContextBlock(recall, evalCase.now);
    const searchProvider = createFixtureProvider(fixtures, evalCase.providerMode ?? 'fixture');
    const modelOverride = live
      ? undefined
      : makeMockModel(evalCase.mockSteps ?? [{ text: 'No mock configured' }]);

    let streamError = '';
    const result = await runAgentTurn({
      message: evalCase.message,
      conversationId,
      timeZone: evalCase.timeZone,
      store,
      config,
      searchProvider,
      abortSignal: new AbortController().signal,
      ...(modelOverride ? { modelOverride } : {}),
      nowOverride: evalCase.now,
      onEvent: (evt) => {
        if (evt.event === 'error') {
          streamError = evt.data.message;
        }
      },
    });

    const verdict = evalCase.verify({
      finalText: result.finalText,
      searches: result.searches,
      citations: result.citations,
      contextSnapshot,
    });

    const validCitations = result.invalidCitationIds.length === 0;
    const casePass = verdict.pass && validCitations && result.status === 'complete';
    const tag = casePass ? 'PASS' : 'FAIL';
    const extra = validCitations ? '' : ` (invalid citations: ${result.invalidCitationIds.join(',')})`;

    console.log(
      `[rep ${rep}] #${evalCase.id} ${tag} (${result.timings.totalMs}ms, ${result.searches} searches) - ${evalCase.name}: ${verdict.reason}${extra}`
    );
    if (!casePass) {
      if (streamError) console.log(`   error: ${streamError}`);
      console.log(`   output: ${result.finalText.slice(0, 220).replace(/\n/g, ' ')}`);
    }

    return {
      pass: casePass,
      ttftMs: result.timings.ttftMs,
      totalMs: result.timings.totalMs,
      searches: result.searches,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function runSuite(options: {
  live: boolean;
  modelName?: string;
  reps: number;
  delayMs: number;
  caseFilter?: number[];
}): Promise<{
  passed: number;
  total: number;
  ttfts: number[];
  totals: number[];
  searches: number[];
  inputTokens: number;
  outputTokens: number;
}> {
  const fixtureRaw = await fs.readFile(
    path.resolve(process.cwd(), 'eval/fixtures/search-fixtures.json'),
    'utf8'
  );
  const fixtureData = JSON.parse(fixtureRaw) as { fixtures: FixtureEntry[] };

  const baseConfig = loadConfig();
  const config = options.modelName ? { ...baseConfig, modelMain: options.modelName } : baseConfig;
  const allCases = buildEvalCases();
  const cases = options.caseFilter
    ? allCases.filter((c) => options.caseFilter?.includes(c.id))
    : allCases;

  let passed = 0;
  let total = 0;
  const ttfts: number[] = [];
  const totals: number[] = [];
  const searches: number[] = [];
  let inputTokens = 0;
  let outputTokens = 0;

  for (let rep = 1; rep <= options.reps; rep++) {
    for (const evalCase of cases) {
      total += 1;
      const run = await runSingleEvalCase({
        evalCase,
        fixtures: fixtureData.fixtures,
        config,
        live: options.live,
        rep,
      });
      if (run.pass) passed += 1;
      if (run.ttftMs !== null) ttfts.push(run.ttftMs);
      totals.push(run.totalMs);
      searches.push(run.searches);
      inputTokens += run.inputTokens;
      outputTokens += run.outputTokens;
      if (options.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
    }
  }

  return { passed, total, ttfts, totals, searches, inputTokens, outputTokens };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const live = args.includes('--live');
  const modelArgIdx = args.indexOf('--model');
  const modelName = modelArgIdx >= 0 ? args[modelArgIdx + 1] : undefined;
  const repsArgIdx = args.indexOf('--reps');
  const reps = repsArgIdx >= 0 ? Math.max(1, Number.parseInt(args[repsArgIdx + 1] ?? '1', 10)) : 1;
  const delayArgIdx = args.indexOf('--delay-ms');
  const defaultDelay = live ? 1500 : 0;
  const delayMs =
    delayArgIdx >= 0
      ? Math.max(0, Number.parseInt(args[delayArgIdx + 1] ?? '0', 10))
      : defaultDelay;

  if (live) {
    const config = loadConfig();
    const checkConfig = modelName ? { ...config, modelMain: modelName } : config;
    if (!hasModelCredentials(checkConfig)) {
      console.error('Cannot run --live eval: model credentials are missing in .env');
      process.exit(1);
    }
    console.log(
      `Running LIVE fixture-backed eval (model=${checkConfig.modelMain}, reps=${reps}, delayMs=${delayMs})...`
    );
    const summary = await runSuite({ live: true, modelName: checkConfig.modelMain, reps, delayMs });
    const avgSearches =
      summary.searches.reduce((acc, v) => acc + v, 0) / Math.max(1, summary.searches.length);
    console.log('\n--- LIVE SUMMARY ---');
    console.log(`Pass rate: ${summary.passed}/${summary.total}`);
    console.log(`TTFT p50/p95: ${percentile(summary.ttfts, 50)}ms / ${percentile(summary.ttfts, 95)}ms`);
    console.log(`Total p50/p95: ${percentile(summary.totals, 50)}ms / ${percentile(summary.totals, 95)}ms`);
    console.log(`Avg searches/turn: ${avgSearches.toFixed(2)}`);
    console.log(`Tokens (in/out): ${summary.inputTokens} / ${summary.outputTokens}`);
    return;
  }

  console.log('Running deterministic 16-case agent fixture evaluation...');
  const summary = await runSuite({ live: false, reps: 1, delayMs: 0 });
  console.log(`\nDeterministic eval summary: ${summary.passed}/${summary.total} passed.`);
  if (summary.passed !== summary.total) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error('Eval failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});

