import {
  addCalendarDays,
  type DateResolutionResult,
  diffCalendarDays,
  resolveDates,
} from '../time/resolve.ts';
import type { MessageStore, StoredMessage } from './store.ts';

type RecalledTurn = {
  turnId: string;
  conversationId: string;
  localDate: string;
  matchType: 'exact_date' | 'nearby_date' | 'keyword';
  userMessage: StoredMessage;
  assistantMessage?: StoredMessage;
};

export type RecallResult = {
  dateResolution: DateResolutionResult;
  recalledTurns: RecalledTurn[];
  nearestDates: string[];
  missingRequestedDates: string[];
};

const MAX_RECALLED_MESSAGES = 8;
const MAX_RECALLED_CHARS = 6000; // ~1,500 tokens

const STOPWORDS = new Set([
  'a',
  'about',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'been',
  'before',
  'between',
  'but',
  'by',
  'can',
  'changed',
  'compare',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'how',
  'i',
  'if',
  'in',
  'is',
  'it',
  'last',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'past',
  'previous',
  'price',
  'pricing',
  'said',
  'since',
  'some',
  'still',
  'tell',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'to',
  'today',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
  'would',
  'you',
  'your',
]);

function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token));
  return words;
}

function lexicalScore(queryTerms: string[], text: string): number {
  if (queryTerms.length === 0) return 0;
  const docTerms = tokenize(text);
  if (docTerms.length === 0) return 0;

  const docFreq = new Map<string, number>();
  for (const term of docTerms) {
    docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }

  let matchedQueryTerms = 0;
  let termHits = 0;
  for (const qTerm of new Set(queryTerms)) {
    const count = docFreq.get(qTerm) ?? 0;
    if (count > 0) {
      matchedQueryTerms += 1;
      termHits += Math.min(count, 3);
    }
  }

  if (matchedQueryTerms === 0) return 0;
  return matchedQueryTerms * 2 + termHits * 0.5;
}

function findNearestDates(activeDates: string[], referenceDates: string[], limit = 2): string[] {
  if (activeDates.length === 0) return [];
  const anchor = referenceDates[0];
  if (!anchor) {
    return activeDates.slice(-limit).reverse();
  }
  return activeDates
    .slice()
    .sort((a, b) => {
      const distA = Math.abs(diffCalendarDays(a, anchor));
      const distB = Math.abs(diffCalendarDays(b, anchor));
      if (distA !== distB) return distA - distB;
      return b.localeCompare(a);
    })
    .slice(0, limit);
}

function estimateTurnChars(turn: RecalledTurn): number {
  let chars = turn.userMessage.text.length + 80;
  if (turn.assistantMessage) {
    chars += turn.assistantMessage.text.length + 80;
    for (const src of turn.assistantMessage.sources ?? []) {
      chars += src.title.length + src.url.length + src.excerpt.length + 60;
    }
  }
  return chars;
}

type RecallAccumulator = {
  seenTurnIds: Set<string>;
  windowTurnIds: Set<string>;
  recalledTurns: RecalledTurn[];
  messageBudgetUsed: number;
  charBudgetUsed: number;
};

function tryAddRecalledTurn(
  store: MessageStore,
  acc: RecallAccumulator,
  userMessage: StoredMessage,
  matchType: RecalledTurn['matchType']
): boolean {
  if (acc.seenTurnIds.has(userMessage.turnId) || acc.windowTurnIds.has(userMessage.turnId)) {
    return false;
  }
  if (userMessage.status !== 'complete') {
    return false;
  }

  const pair = store.getTurnPair(userMessage.turnId);
  const assistantMessage =
    pair?.assistant && pair.assistant.status === 'complete' ? pair.assistant : undefined;

  const candidate: RecalledTurn = assistantMessage
    ? {
        turnId: userMessage.turnId,
        conversationId: userMessage.conversationId,
        localDate: userMessage.localDate,
        matchType,
        userMessage,
        assistantMessage,
      }
    : {
        turnId: userMessage.turnId,
        conversationId: userMessage.conversationId,
        localDate: userMessage.localDate,
        matchType,
        userMessage,
      };

  const msgCount = assistantMessage ? 2 : 1;
  const estChars = estimateTurnChars(candidate);

  if (
    acc.recalledTurns.length > 0 &&
    (acc.messageBudgetUsed + msgCount > MAX_RECALLED_MESSAGES ||
      acc.charBudgetUsed + estChars > MAX_RECALLED_CHARS)
  ) {
    return false;
  }

  acc.seenTurnIds.add(userMessage.turnId);
  acc.recalledTurns.push(candidate);
  acc.messageBudgetUsed += msgCount;
  acc.charBudgetUsed += estChars;
  return true;
}

function collectDateRecall(
  store: MessageStore,
  acc: RecallAccumulator,
  dateResolution: DateResolutionResult
): string[] {
  const missingRequestedDates: string[] = [];

  for (const resolved of dateResolution.resolvedDates) {
    const exactUserMessages = store
      .getMessagesByLocalDate(resolved.date)
      .filter((msg) => msg.role === 'user');

    let addedExact = 0;
    for (const msg of exactUserMessages) {
      if (tryAddRecalledTurn(store, acc, msg, 'exact_date')) {
        addedExact += 1;
      }
    }

    if (addedExact > 0) continue;

    missingRequestedDates.push(resolved.date);
    const nearbyDates = [
      addCalendarDays(resolved.date, -1),
      addCalendarDays(resolved.date, 1),
    ];
    for (const nearbyDate of nearbyDates) {
      const nearbyUsers = store
        .getMessagesByLocalDate(nearbyDate)
        .filter((msg) => msg.role === 'user');
      for (const msg of nearbyUsers) {
        tryAddRecalledTurn(store, acc, msg, 'nearby_date');
      }
    }
  }

  return missingRequestedDates;
}

function collectKeywordRecall(
  store: MessageStore,
  acc: RecallAccumulator,
  message: string
): void {
  const queryTerms = tokenize(message);
  if (queryTerms.length === 0 || acc.messageBudgetUsed >= MAX_RECALLED_MESSAGES) {
    return;
  }

  const scored: Array<{ userMessage: StoredMessage; score: number }> = [];
  for (const msg of store.getAllMessages()) {
    if (msg.role !== 'user' || msg.status !== 'complete') continue;
    if (acc.seenTurnIds.has(msg.turnId) || acc.windowTurnIds.has(msg.turnId)) continue;

    const pair = store.getTurnPair(msg.turnId);
    const combinedText =
      pair?.assistant && pair.assistant.status === 'complete'
        ? `${msg.text}\n${pair.assistant.text}`
        : msg.text;
    const score = lexicalScore(queryTerms, combinedText);
    if (score > 0) {
      scored.push({ userMessage: msg, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.userMessage.createdAt.localeCompare(a.userMessage.createdAt);
  });

  for (const item of scored) {
    if (acc.messageBudgetUsed >= MAX_RECALLED_MESSAGES) break;
    tryAddRecalledTurn(store, acc, item.userMessage, 'keyword');
  }
}

export function recallMemory(
  store: MessageStore,
  message: string,
  nowInput: Date | undefined,
  rawTimeZone: string,
  currentConversationId: string,
  precomputedDates?: DateResolutionResult
): RecallResult {
  const dateResolution = precomputedDates ?? resolveDates(message, nowInput, rawTimeZone);
  const recentWindow = store.getRecentConversationWindow(currentConversationId, 12);

  const acc: RecallAccumulator = {
    seenTurnIds: new Set<string>(),
    windowTurnIds: new Set(recentWindow.map((msg) => msg.turnId)),
    recalledTurns: [],
    messageBudgetUsed: 0,
    charBudgetUsed: 0,
  };

  const missingRequestedDates = collectDateRecall(store, acc, dateResolution);
  collectKeywordRecall(store, acc, message);

  const referenceDates =
    missingRequestedDates.length > 0
      ? missingRequestedDates
      : dateResolution.resolvedDates.map((d) => d.date);
  const nearestDates =
    missingRequestedDates.length > 0 || acc.recalledTurns.length === 0
      ? findNearestDates(store.getActiveDates(), referenceDates, 2)
      : [];

  return {
    dateResolution,
    recalledTurns: acc.recalledTurns,
    nearestDates,
    missingRequestedDates,
  };
}

