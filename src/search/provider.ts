type SearchMode = 'now' | 'since' | 'news';

export type SearchQuery = {
  query: string;
  objective?: string | undefined;
  mode: SearchMode;
  since?: string | undefined;
  domains?: string[] | undefined;
};

export type RawSearchHit = {
  title: string;
  url: string;
  publishedDate: string | null;
  excerpt: string;
};

export type SearchEvidence = {
  id: string;
  title: string;
  url: string;
  domain: string;
  publishedDate: string | null;
  retrievedAt: string;
  excerpt: string;
};

export interface SearchProvider {
  readonly name: string;
  search(
    query: SearchQuery,
    options: {
      maxResults: number;
      signal: AbortSignal;
      now: Date;
      localDate: string;
    }
  ): Promise<RawSearchHit[]>;
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
]);

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function canonicalizeUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.slice(0, -1);
  }
  return parsed.toString();
}

export function extractDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return 'unknown';
  }
}
