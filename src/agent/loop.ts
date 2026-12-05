import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { type LanguageModel, stepCountIs, streamText } from 'ai';
import type { AppConfig } from '../config.ts';
import { recallMemory } from '../memory/recall.ts';
import type { MessageStore } from '../memory/store.ts';
import type { SearchEvidence, SearchProvider } from '../search/provider.ts';
import { getNow, resolveDates } from '../time/resolve.ts';
import { createWebSearchTool, SourceLedger } from '../tools/web-search.ts';
import { buildModelMessages, validateCitations } from './context.ts';
import { SYSTEM_PROMPT } from './prompt.ts';

const MAX_AGENT_STEPS = 3;
const TURN_DEADLINE_MS = 30_000;

type AgentStreamEvent =
  | { event: 'status'; data: { text: string } }
  | {
      event: 'source';
      data: {
        id: string;
        title: string;
        url: string;
        domain: string;
        publishedDate: string | null;
        retrievedAt: string;
      };
    }
  | { event: 'text'; data: { delta: string } }
  | {
      event: 'done';
      data: {
        finalText: string;
        timings: { totalMs: number; ttftMs: number | null };
        steps: number;
        searches: number;
        citations: SearchEvidence[];
        usage: { inputTokens: number; outputTokens: number; totalTokens: number };
      };
    }
  | { event: 'error'; data: { message: string } };

export type RunAgentTurnInput = {
  message: string;
  conversationId: string;
  timeZone: string;
  store: MessageStore;
  config: AppConfig;
  searchProvider: SearchProvider | null;
  abortSignal: AbortSignal;
  modelOverride?: LanguageModel;
  nowOverride?: Date;
  onEvent: (evt: AgentStreamEvent) => Promise<void> | void;
};

export type RunAgentTurnResult = {
  turnId: string;
  finalText: string;
  status: 'complete' | 'interrupted' | 'error';
  steps: number;
  searches: number;
  citations: SearchEvidence[];
  invalidCitationIds: string[];
  timings: { totalMs: number; ttftMs: number | null };
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
};

export function hasModelCredentials(config: AppConfig): boolean {
  if (config.modelMain.startsWith('claude-')) {
    return Boolean(config.anthropicApiKey);
  }
  return Boolean(config.geminiApiKey);
}

function resolveLanguageModel(config: AppConfig): LanguageModel {
  if (config.modelMain.startsWith('claude-')) {
    if (!config.anthropicApiKey) {
      throw new Error('ANTHROPIC_API_KEY is required for Claude models.');
    }
    const anthropic = createAnthropic({ apiKey: config.anthropicApiKey });
    return anthropic(config.modelMain);
  }

  if (!config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY is required for Gemini models.');
  }
  const google = createGoogleGenerativeAI({ apiKey: config.geminiApiKey });
  return google(config.modelMain);
}

function formatCollectedEvidence(ledger: SourceLedger): string {
  const collected = ledger.getAll();
  if (collected.length === 0) {
    return 'No search sources were retrieved (all queries returned empty or errored).';
  }
  return collected
    .map((src) => {
      const pubDate = src.publishedDate ?? 'null';
      return `[${src.id}] ${src.title} | ${src.url} | publishedDate=${pubDate} | retrievedAt=${src.retrievedAt} | excerpt="${src.excerpt}"`;
    })
    .join('\n');
}

function getGeminiProviderOptions(input: RunAgentTurnInput): Record<string, unknown> {
  if (input.modelOverride || input.config.modelMain.startsWith('claude-')) {
    return {};
  }
  return {
    providerOptions: {
      google: {
        thinkingConfig: { thinkingLevel: 'low' as const },
      },
    },
  };
}

async function handleTurnFailure(params: {
  error: unknown;
  turnId: string;
  startedAt: number;
  now: Date;
  effectiveTimeZone: string;
  draftText: string;
  ttftMs: number | null;
  deadlineAborted: boolean;
  input: RunAgentTurnInput;
  ledger: SourceLedger;
}): Promise<RunAgentTurnResult> {
  const { error, turnId, startedAt, now, effectiveTimeZone, draftText, ttftMs, deadlineAborted, input, ledger } =
    params;
  const totalMs = Date.now() - startedAt;
  const isCancelled = input.abortSignal.aborted;
  const isTimeout = deadlineAborted && !isCancelled;

  if (isCancelled || isTimeout) {
    const checked = validateCitations(draftText, ledger);
    if (checked.finalText.length > 0) {
      await input.store.append({
        turnId,
        conversationId: input.conversationId,
        role: 'assistant',
        text: checked.finalText,
        timeZone: effectiveTimeZone,
        status: 'interrupted',
        createdAt: getNow(input.nowOverride ? new Date(now.getTime() + totalMs) : undefined),
        sources: ledger.getAll(),
      });
    }

    if (isTimeout) {
      await input.onEvent({
        event: 'error',
        data: { message: 'Turn exceeded the 30-second deadline.' },
      });
    }

    return {
      turnId,
      finalText: checked.finalText,
      status: 'interrupted',
      steps: 0,
      searches: ledger.getQueriesUsed(),
      citations: checked.validCitations,
      invalidCitationIds: checked.invalidCitationIds,
      timings: { totalMs, ttftMs },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }

  const message = error instanceof Error ? error.message : 'Model or search execution failed.';
  await input.onEvent({ event: 'error', data: { message } });

  return {
    turnId,
    finalText: '',
    status: 'error',
    steps: 0,
    searches: ledger.getQueriesUsed(),
    citations: [],
    invalidCitationIds: [],
    timings: { totalMs, ttftMs },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };
}

export async function runAgentTurn(input: RunAgentTurnInput): Promise<RunAgentTurnResult> {
  const startedAt = Date.now();
  const turnId = randomUUID();
  const now = getNow(input.nowOverride);

  await input.onEvent({ event: 'status', data: { text: 'Resolving date' } });
  const dateResolution = resolveDates(input.message, now, input.timeZone);
  const effectiveTimeZone = dateResolution.timeZone;

  await input.onEvent({ event: 'status', data: { text: 'Checking chat history' } });
  const recentWindow = input.store.getRecentConversationWindow(input.conversationId, 12);
  const recall = recallMemory(
    input.store,
    input.message,
    now,
    effectiveTimeZone,
    input.conversationId,
    dateResolution
  );

  // Persist user message before model/search execution so history is never lost on failure.
  await input.store.append({
    turnId,
    conversationId: input.conversationId,
    role: 'user',
    text: input.message,
    timeZone: effectiveTimeZone,
    status: 'complete',
    createdAt: now,
  });

  if (recall.recalledTurns.length > 0 && dateResolution.resolvedDates[0]) {
    await input.onEvent({
      event: 'status',
      data: { text: `Checking chat from ${dateResolution.resolvedDates[0].date}` },
    });
  }

  const model = input.modelOverride ?? resolveLanguageModel(input.config);
  const messages = buildModelMessages(recentWindow, input.message, recall, now);
  const ledger = new SourceLedger();

  const deadlineSignal = AbortSignal.timeout(TURN_DEADLINE_MS);
  const combinedSignal = AbortSignal.any([input.abortSignal, deadlineSignal]);

  let draftText = '';
  let ttftMs: number | null = null;
  let emittedWritingStatus = false;

  const webSearchTool = createWebSearchTool({
    provider: input.searchProvider,
    ledger,
    now,
    localDate: dateResolution.localDate,
    abortSignal: combinedSignal,
    onStatus: (text) => {
      void input.onEvent({ event: 'status', data: { text } });
    },
    onSource: (source) => {
      void input.onEvent({
        event: 'source',
        data: {
          id: source.id,
          title: source.title,
          url: source.url,
          domain: source.domain,
          publishedDate: source.publishedDate,
          retrievedAt: source.retrievedAt,
        },
      });
    },
  });

  const toolLoopMaxSteps = Math.max(1, MAX_AGENT_STEPS - 1);
  let stepsCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokensSum = 0;

  const consumePass = async (streamRes: {
    fullStream: AsyncIterable<{ type: string; text?: string; error?: unknown }>;
    steps: PromiseLike<Array<unknown>>;
    totalUsage: PromiseLike<{
      inputTokens?: number | undefined;
      outputTokens?: number | undefined;
      totalTokens?: number | undefined;
    }>;
  }): Promise<void> => {
    for await (const part of streamRes.fullStream) {
      if (part.type === 'error') {
        throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
      if (part.type === 'reasoning-start' && !emittedWritingStatus) {
        await input.onEvent({ event: 'status', data: { text: 'Thinking...' } });
      } else if (part.type === 'tool-input-start' && !emittedWritingStatus) {
        await input.onEvent({ event: 'status', data: { text: 'Planning web search...' } });
      } else if (part.type === 'tool-result' && !emittedWritingStatus) {
        await input.onEvent({ event: 'status', data: { text: 'Reviewing retrieved sources...' } });
      } else if (part.type === 'text-delta' && typeof part.text === 'string') {
        if (!emittedWritingStatus) {
          emittedWritingStatus = true;
          await input.onEvent({ event: 'status', data: { text: 'Writing answer' } });
        }
        if (ttftMs === null) {
          ttftMs = Date.now() - startedAt;
        }
        draftText += part.text;
        await input.onEvent({ event: 'text', data: { delta: part.text } });
      }
    }

    const [steps, usage] = await Promise.all([streamRes.steps, streamRes.totalUsage]);
    stepsCount += steps.length;
    totalInputTokens += usage.inputTokens ?? 0;
    totalOutputTokens += usage.outputTokens ?? 0;
    totalTokensSum += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  };

  try {
    const geminiOptions = getGeminiProviderOptions(input);
    await input.onEvent({ event: 'status', data: { text: 'Thinking...' } });

    const result = streamText({
      model,
      system: SYSTEM_PROMPT,
      messages,
      tools: {
        web_search: webSearchTool,
      },
      stopWhen: stepCountIs(toolLoopMaxSteps),
      abortSignal: combinedSignal,
      ...geminiOptions,
    });

    await consumePass(result);

    // If the model spent the allowed tool steps searching without emitting final text,
    // run one tool-free synthesis step using the collected source ledger.
    if (draftText.trim().length === 0 && !combinedSignal.aborted) {
      const evidenceLines = formatCollectedEvidence(ledger);
      const synthResult = streamText({
        model,
        system: SYSTEM_PROMPT,
        messages: [
          ...messages,
          {
            role: 'user',
            content:
              `Tool calls are finished for this turn (${ledger.getQueriesUsed()} queries executed). ` +
              `Write your final answer now using ONLY the collected evidence below and <recalled_history>.\n\n` +
              `<collected_evidence>\n${evidenceLines}\n</collected_evidence>`,
          },
        ],
        abortSignal: combinedSignal,
        ...geminiOptions,
      });

      await consumePass(synthResult);
    }

    if (draftText.trim().length === 0) {
      const fallbackMsg =
        'Unable to generate an answer for this turn. Please retry or rephrase your request.';
      draftText = fallbackMsg;
      await input.onEvent({ event: 'text', data: { delta: fallbackMsg } });
    }

    const missingSearchNotice = ledger.getMissingProviderNotice();
    if (missingSearchNotice && !draftText.includes('EXA_API_KEY')) {
      draftText = `${draftText.trim()}\n\nConfiguration note: ${missingSearchNotice} Set EXA_API_KEY in .env and restart the server to enable web search.`;
    }

    const checked = validateCitations(draftText, ledger);
    const totalMs = Date.now() - startedAt;
    const sourcesToPersist = ledger.getAll();

    await input.store.append({
      turnId,
      conversationId: input.conversationId,
      role: 'assistant',
      text: checked.finalText,
      timeZone: effectiveTimeZone,
      status: 'complete',
      createdAt: getNow(input.nowOverride ? new Date(now.getTime() + totalMs) : undefined),
      sources: sourcesToPersist,
    });

    const normalizedUsage = {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      totalTokens: totalTokensSum,
    };

    await input.onEvent({
      event: 'done',
      data: {
        finalText: checked.finalText,
        timings: { totalMs, ttftMs },
        steps: stepsCount,
        searches: ledger.getQueriesUsed(),
        citations: checked.validCitations,
        usage: normalizedUsage,
      },
    });

    return {
      turnId,
      finalText: checked.finalText,
      status: 'complete',
      steps: stepsCount,
      searches: ledger.getQueriesUsed(),
      citations: checked.validCitations,
      invalidCitationIds: checked.invalidCitationIds,
      timings: { totalMs, ttftMs },
      usage: normalizedUsage,
    };
  } catch (error) {
    return handleTurnFailure({
      error,
      turnId,
      startedAt,
      now,
      effectiveTimeZone,
      draftText,
      ttftMs,
      deadlineAborted: deadlineSignal.aborted,
      input,
      ledger,
    });
  }
}
