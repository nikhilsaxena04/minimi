import { tool } from 'ai';
import { z } from 'zod';
import {
  canonicalizeUrl,
  extractDomain,
  isSafeHttpUrl,
  type SearchEvidence,
  type SearchProvider,
  type SearchQuery,
} from '../search/provider.ts';

export const MAX_QUERIES_PER_TURN = 12;
export const MAX_CONCURRENT_SEARCHES = 5;
const PER_QUERY_TIMEOUT_MS = 8_000;
const MAX_RESULTS_PER_QUERY = 3;
const MAX_EVIDENCE_PER_TURN = 24;

export const searchQuerySchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe('Natural-language search query string.'),
    mode: z
      .enum(['now', 'since', 'news'])
      .describe('Search mode: "now" for current state, "since" for dated updates, "news" for recent news.'),
    since: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'since must be YYYY-MM-DD')
      .optional()
      .describe('Required YYYY-MM-DD start date when mode is "since".'),
    domains: z
      .array(z.string().trim().min(1).max(120))
      .max(5)
      .optional()
      .describe('Optional domain allowlist (e.g. ["supabase.com"]).'),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'since' && !val.since) {
      ctx.addIssue({
        code: 'custom',
        path: ['since'],
        message: 'since (YYYY-MM-DD) is required when mode is "since"',
      });
    }
  });

const webSearchInputSchema = z.object({
  objective: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe(
      'Goal for this search turn; say which documents should rank first, which should be excluded, and what specific facts or figures to pull from them.'
    ),
  queries: z
    .array(searchQuerySchema)
    .min(1)
    .max(MAX_QUERIES_PER_TURN)
    .describe('Batch of query objects, each with { query, mode, since?, domains? }.'),
});

type QueryReport = {
  query: string;
  mode: SearchQuery['mode'];
  status: 'ok' | 'empty' | 'error' | 'skipped';
  sourceIds: string[];
  note?: string;
};

export type BatchSearchOutput = {
  evidence: SearchEvidence[];
  queryReports: QueryReport[];
  budgetNote?: string;
  freshnessNote: string;
};

export class SourceLedger {
  private readonly items: SearchEvidence[] = [];
  private readonly byCanonicalUrl = new Map<string, SearchEvidence>();
  private readonly byId = new Map<string, SearchEvidence>();
  private queriesExecuted = 0;
  private missingProviderNotice: string | undefined;

  setMissingProviderNotice(message: string): void {
    this.missingProviderNotice = message;
  }

  getMissingProviderNotice(): string | undefined {
    return this.missingProviderNotice;
  }

  getQueriesUsed(): number {
    return this.queriesExecuted;
  }

  getRemainingQueryBudget(): number {
    return Math.max(0, MAX_QUERIES_PER_TURN - this.queriesExecuted);
  }

  recordQueriesExecuted(count: number): void {
    this.queriesExecuted += count;
  }

  addHit(hit: {
    title: string;
    url: string;
    publishedDate: string | null;
    retrievedAt: string;
    excerpt: string;
  }): SearchEvidence | undefined {
    if (!isSafeHttpUrl(hit.url)) return undefined;

    const canonical = canonicalizeUrl(hit.url);
    const existing = this.byCanonicalUrl.get(canonical);
    if (existing) {
      return existing;
    }
    if (this.items.length >= MAX_EVIDENCE_PER_TURN) {
      return undefined;
    }

    const id = `S${this.items.length + 1}`;
    const record: SearchEvidence = {
      id,
      title: hit.title,
      url: hit.url,
      domain: extractDomain(hit.url),
      publishedDate: hit.publishedDate,
      retrievedAt: hit.retrievedAt,
      excerpt: hit.excerpt.slice(0, 500),
    };
    this.items.push(record);
    this.byCanonicalUrl.set(canonical, record);
    this.byId.set(id, record);
    return record;
  }

  hasId(id: string): boolean {
    return this.byId.has(id);
  }

  getAll(): SearchEvidence[] {
    return this.items.slice();
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) break;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item, idx);
      }
    }
  }

  const poolSize = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

export type WebSearchContext = {
  provider: SearchProvider | null;
  ledger: SourceLedger;
  now: Date;
  localDate: string;
  abortSignal: AbortSignal;
  onStatus?: (text: string) => void;
  onSource?: (source: SearchEvidence) => void;
};

export async function executeWebSearchBatch(
  queries: SearchQuery[],
  ctx: WebSearchContext
): Promise<BatchSearchOutput> {
  const remaining = ctx.ledger.getRemainingQueryBudget();
  if (remaining === 0) {
    return {
      evidence: [],
      queryReports: queries.map((q) => ({
        query: q.query,
        mode: q.mode,
        status: 'skipped',
        sourceIds: [],
        note: 'Per-turn search budget (12 queries) exhausted.',
      })),
      budgetNote:
        'Per-turn search budget of 12 queries is exhausted. Answer using evidence already retrieved and state any coverage gaps.',
      freshnessNote: 'No new searches executed.',
    };
  }

  if (!ctx.provider) {
    const notice = 'Search unavailable: EXA_API_KEY is not configured in .env.';
    ctx.ledger.setMissingProviderNotice(notice);
    ctx.onStatus?.(notice);
    return {
      evidence: [],
      queryReports: queries.map((q) => ({
        query: q.query,
        mode: q.mode,
        status: 'error',
        sourceIds: [],
        note: notice,
      })),
      budgetNote:
        'Web search is unavailable because EXA_API_KEY is not configured in .env. Tell the user explicitly to set EXA_API_KEY in .env and restart the server, and do not invent facts or citations.',
      freshnessNote: 'Search unavailable.',
    };
  }

  const allowedQueries = queries.slice(0, remaining);
  const droppedQueries = queries.slice(remaining);
  ctx.ledger.recordQueriesExecuted(allowedQueries.length);
  const preview = allowedQueries
    .slice(0, 2)
    .map((q) => q.query.slice(0, 28))
    .join(', ');
  const suffix = allowedQueries.length > 2 ? ', ...' : '';
  ctx.onStatus?.(
    `Searching ${allowedQueries.length} ${allowedQueries.length === 1 ? 'query' : 'queries'} (${preview}${suffix})`
  );

  const seenIdsInBatch = new Set<string>();
  const batchEvidence: SearchEvidence[] = [];

  const reports = await mapWithConcurrency(
    allowedQueries,
    MAX_CONCURRENT_SEARCHES,
    async (q): Promise<QueryReport> => {
      if (ctx.abortSignal.aborted) {
        return {
          query: q.query,
          mode: q.mode,
          status: 'error',
          sourceIds: [],
          note: 'Request cancelled.',
        };
      }

      const querySignal = AbortSignal.any([
        ctx.abortSignal,
        AbortSignal.timeout(PER_QUERY_TIMEOUT_MS),
      ]);

      try {
        const provider = ctx.provider;
        if (!provider) {
          throw new Error('Search provider missing');
        }
        const hits = await provider.search(q, {
          maxResults: MAX_RESULTS_PER_QUERY,
          signal: querySignal,
          now: ctx.now,
          localDate: ctx.localDate,
        });
        const retrievedAt = ctx.now.toISOString();
        const sourceIds: string[] = [];

        for (const hit of hits.slice(0, MAX_RESULTS_PER_QUERY)) {
          const prevCount = ctx.ledger.getAll().length;
          const saved = ctx.ledger.addHit({
            title: hit.title,
            url: hit.url,
            publishedDate: hit.publishedDate,
            retrievedAt,
            excerpt: hit.excerpt,
          });
          if (!saved) continue;
          sourceIds.push(saved.id);
          if (ctx.ledger.getAll().length > prevCount) {
            ctx.onSource?.(saved);
          }
          if (!seenIdsInBatch.has(saved.id)) {
            seenIdsInBatch.add(saved.id);
            batchEvidence.push(saved);
          }
        }

        if (sourceIds.length === 0) {
          return {
            query: q.query,
            mode: q.mode,
            status: 'empty',
            sourceIds: [],
            note: 'Query returned 0 results; this does not prove nothing changed.',
          };
        }

        return {
          query: q.query,
          mode: q.mode,
          status: 'ok',
          sourceIds,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown search provider error';
        return {
          query: q.query,
          mode: q.mode,
          status: 'error',
          sourceIds: [],
          note: message.slice(0, 200),
        };
      }
    }
  );

  for (const skipped of droppedQueries) {
    reports.push({
      query: skipped.query,
      mode: skipped.mode,
      status: 'skipped',
      sourceIds: [],
      note: 'Skipped: exceeded 12-query per-turn limit.',
    });
  }

  const output: BatchSearchOutput = {
    evidence: batchEvidence,
    queryReports: reports,
    freshnessNote:
      'Mode "now" allows cached page extraction up to 24h unless live crawled; publishedDate is provider metadata, not guaranteed update time.',
  };
  if (droppedQueries.length > 0) {
    output.budgetNote = `Executed ${allowedQueries.length} queries and skipped ${droppedQueries.length} to respect the 12-query per-turn cap.`;
  }
  return output;
}

export function createWebSearchTool(ctx: WebSearchContext) {
  return tool({
    description:
      'Search the web with a batch of focused queries. Pass a turn-level objective plus queries: [{ query, mode, since?, domains? }]. Use mode="now" for current pricing/docs/facts (no publish-date filter), mode="since" with since="YYYY-MM-DD" for dated announcements/releases, or mode="news" for recent news.',
    inputSchema: webSearchInputSchema,
    execute: async ({ objective, queries }) => {
      const enriched = queries.map((q) => ({
        ...q,
        objective,
      }));
      return executeWebSearchBatch(enriched, ctx);
    },
  });
}

