import { addCalendarDays } from '../time/resolve.ts';
import {
  isSafeHttpUrl,
  type RawSearchHit,
  type SearchProvider,
  type SearchQuery,
} from './provider.ts';

type ExaResultItem = {
  title?: unknown;
  url?: unknown;
  publishedDate?: unknown;
  text?: unknown;
  highlights?: unknown;
};

type ExaResponseBody = {
  results?: unknown;
};

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const MAX_EXCERPT_CHARS = 500;
const NOW_CACHE_MAX_AGE_HOURS = 24;
const NEWS_DEFAULT_WINDOW_DAYS = 30;

function normalizePublishedDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return trimmed.slice(0, 10);
}

function pickExcerpt(item: ExaResultItem): string {
  if (Array.isArray(item.highlights)) {
    const joined = item.highlights
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (joined) {
      return joined.slice(0, MAX_EXCERPT_CHARS);
    }
  }
  if (typeof item.text === 'string') {
    const collapsed = item.text.replace(/\s+/g, ' ').trim();
    if (collapsed) {
      return collapsed.slice(0, MAX_EXCERPT_CHARS);
    }
  }
  return '';
}

export class ExaSearchProvider implements SearchProvider {
  readonly name = 'exa';
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(apiKey: string, fetchImpl: typeof fetch = fetch) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async search(
    query: SearchQuery,
    options: {
      maxResults: number;
      signal: AbortSignal;
      now: Date;
      localDate: string;
    }
  ): Promise<RawSearchHit[]> {
    const contents: Record<string, unknown> = {
      highlights: { maxCharacters: MAX_EXCERPT_CHARS },
      text: { maxCharacters: MAX_EXCERPT_CHARS },
    };
    if (query.mode === 'now') {
      contents.maxAgeHours = NOW_CACHE_MAX_AGE_HOURS;
    }

    const payload: Record<string, unknown> = {
      query: query.query,
      type: 'auto',
      numResults: options.maxResults,
      contents,
    };

    if (query.domains && query.domains.length > 0) {
      payload.includeDomains = query.domains;
    }

    if (query.mode === 'since' && query.since) {
      payload.startPublishedDate = `${query.since}T00:00:00.000Z`;
    } else if (query.mode === 'news') {
      const startDate =
        query.since ?? addCalendarDays(options.localDate, -NEWS_DEFAULT_WINDOW_DAYS);
      payload.startPublishedDate = `${startDate}T00:00:00.000Z`;
    }

    const response = await this.fetchImpl(EXA_SEARCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    });

    if (!response.ok) {
      const errText = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`Exa search failed (${response.status}): ${errText || response.statusText}`);
    }

    const data = (await response.json()) as ExaResponseBody;
    if (!Array.isArray(data.results)) {
      return [];
    }

    const hits: RawSearchHit[] = [];
    for (const raw of data.results) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as ExaResultItem;
      if (typeof item.url !== 'string' || !isSafeHttpUrl(item.url)) continue;
      const title =
        typeof item.title === 'string' && item.title.trim().length > 0
          ? item.title.trim()
          : item.url;
      hits.push({
        title,
        url: item.url,
        publishedDate: normalizePublishedDate(item.publishedDate),
        excerpt: pickExcerpt(item),
      });
    }
    return hits;
  }
}

