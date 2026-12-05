import assert from 'node:assert/strict';
import test from 'node:test';
import { ExaSearchProvider } from '../src/search/exa.ts';
import type { RawSearchHit, SearchProvider, SearchQuery } from '../src/search/provider.ts';
import {
  executeWebSearchBatch,
  MAX_CONCURRENT_SEARCHES,
  MAX_QUERIES_PER_TURN,
  searchQuerySchema,
  SourceLedger,
} from '../src/tools/web-search.ts';

test('since mode without a date fails schema validation', () => {
  const missingSince = searchQuerySchema.safeParse({
    query: 'HubSpot changelog',
    mode: 'since',
  });
  assert.equal(missingSince.success, false);

  const withSince = searchQuerySchema.safeParse({
    query: 'HubSpot changelog',
    mode: 'since',
    since: '2026-11-30',
  });
  assert.equal(withSince.success, true);
});

test('enforces max 5 concurrent requests and max 12 queries per turn', async () => {
  let active = 0;
  let peak = 0;
  let totalCalls = 0;

  const mockProvider: SearchProvider = {
    name: 'mock',
    async search(query: SearchQuery): Promise<RawSearchHit[]> {
      active += 1;
      peak = Math.max(peak, active);
      totalCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return [
        {
          title: `Result for ${query.query}`,
          url: `https://example.com/${encodeURIComponent(query.query)}`,
          publishedDate: null,
          excerpt: 'Sample excerpt',
        },
      ];
    },
  };

  const ledger = new SourceLedger();
  const batch1 = Array.from({ length: 10 }, (_, idx) => ({
    query: `q-${idx}`,
    mode: 'now' as const,
  }));
  const res1 = await executeWebSearchBatch(batch1, {
    provider: mockProvider,
    ledger,
    now: new Date('2026-12-05T10:00:00Z'),
    localDate: '2026-12-05',
    abortSignal: new AbortController().signal,
  });

  assert.equal(peak <= MAX_CONCURRENT_SEARCHES, true);
  assert.equal(res1.evidence.length, 10);

  const batch2 = Array.from({ length: 5 }, (_, idx) => ({
    query: `extra-${idx}`,
    mode: 'now' as const,
  }));
  const res2 = await executeWebSearchBatch(batch2, {
    provider: mockProvider,
    ledger,
    now: new Date('2026-12-05T10:00:00Z'),
    localDate: '2026-12-05',
    abortSignal: new AbortController().signal,
  });

  assert.equal(totalCalls, MAX_QUERIES_PER_TURN);
  assert.equal(res2.evidence.length, 2);
  assert.equal(res2.queryReports.filter((r) => r.status === 'skipped').length, 3);
  assert.ok(res2.budgetNote);
});

test('per-query failure becomes a note without failing unrelated queries', async () => {
  const provider: SearchProvider = {
    name: 'mock',
    async search(query: SearchQuery): Promise<RawSearchHit[]> {
      if (query.query === 'broken') {
        throw new Error('upstream 503');
      }
      if (query.query === 'none') {
        return [];
      }
      return [
        {
          title: 'Vendor Pricing',
          url: 'https://vendor.example.com/pricing',
          publishedDate: null,
          excerpt: 'Starts at $20/month.',
        },
      ];
    },
  };

  const ledger = new SourceLedger();
  const res = await executeWebSearchBatch(
    [
      { query: 'broken', mode: 'now' },
      { query: 'none', mode: 'since', since: '2026-11-30' },
      { query: 'working', mode: 'now' },
    ],
    {
      provider,
      ledger,
      now: new Date('2026-12-05T10:00:00Z'),
      localDate: '2026-12-05',
      abortSignal: new AbortController().signal,
    }
  );

  assert.equal(res.evidence.length, 1);
  assert.equal(res.evidence[0]?.id, 'S1');
  assert.equal(res.queryReports[0]?.status, 'error');
  assert.ok(res.queryReports[0]?.note?.includes('upstream 503'));
  assert.equal(res.queryReports[1]?.status, 'empty');
  assert.equal(res.queryReports[2]?.status, 'ok');
});

test('duplicate URLs map to one source ID and strip tracking params', async () => {
  const provider: SearchProvider = {
    name: 'mock',
    async search(): Promise<RawSearchHit[]> {
      return [
        {
          title: 'Pricing A',
          url: 'https://neon.tech/pricing?utm_source=google',
          publishedDate: null,
          excerpt: 'First copy',
        },
        {
          title: 'Pricing B',
          url: 'https://neon.tech/pricing/#plans',
          publishedDate: null,
          excerpt: 'Duplicate copy',
        },
      ];
    },
  };

  const ledger = new SourceLedger();
  const res = await executeWebSearchBatch(
    [
      { query: 'neon pricing 1', mode: 'now' },
      { query: 'neon pricing 2', mode: 'now' },
    ],
    {
      provider,
      ledger,
      now: new Date('2026-12-05T10:00:00Z'),
      localDate: '2026-12-05',
      abortSignal: new AbortController().signal,
    }
  );

  assert.equal(ledger.getAll().length, 1);
  assert.equal(res.queryReports[0]?.sourceIds[0], 'S1');
  assert.equal(res.queryReports[1]?.sourceIds[0], 'S1');
});

test('ExaSearchProvider omits startPublishedDate for now mode and sends it for since mode', async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        results: [
          {
            title: 'Pricing',
            url: 'https://supabase.com/pricing',
            publishedDate: null,
            highlights: ['Pro plan $25/mo'],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const exa = new ExaSearchProvider('test-key', fakeFetch);
  await exa.search(
    {
      query: 'Supabase pricing',
      objective: 'Find official Supabase Pro monthly price',
      mode: 'now',
      domains: ['supabase.com'],
    },
    {
      maxResults: 3,
      signal: new AbortController().signal,
      now: new Date('2026-12-05T10:00:00Z'),
      localDate: '2026-12-05',
    }
  );
  await exa.search(
    {
      query: 'Supabase changelog',
      objective: 'Find Supabase releases since Nov 30',
      mode: 'since',
      since: '2026-11-30',
    },
    {
      maxResults: 3,
      signal: new AbortController().signal,
      now: new Date('2026-12-05T10:00:00Z'),
      localDate: '2026-12-05',
    }
  );

  assert.equal(payloads[0]?.startPublishedDate, undefined);
  assert.equal(payloads[0]?.objective, 'Find official Supabase Pro monthly price');
  assert.deepEqual(payloads[0]?.includeDomains, ['supabase.com']);
  assert.equal((payloads[0]?.contents as Record<string, unknown>)?.text, undefined);
  assert.equal(payloads[1]?.startPublishedDate, '2026-11-30T00:00:00.000Z');
});

test('abort signal cancels pending search batch', async () => {
  const controller = new AbortController();
  const slowProvider: SearchProvider = {
    name: 'slow',
    async search(_q, opts): Promise<RawSearchHit[]> {
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(new Error('Aborted'));
        });
      });
    },
  };

  const promise = executeWebSearchBatch([{ query: 'slow query', mode: 'now' }], {
    provider: slowProvider,
    ledger: new SourceLedger(),
    now: new Date('2026-12-05T10:00:00Z'),
    localDate: '2026-12-05',
    abortSignal: controller.signal,
  });

  controller.abort();
  const result = await promise;
  assert.equal(result.queryReports[0]?.status, 'error');
});

