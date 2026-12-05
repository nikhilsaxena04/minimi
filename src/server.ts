import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import type { LanguageModel } from 'ai';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { hasModelCredentials, runAgentTurn } from './agent/loop.ts';
import { type AppConfig, loadConfig } from './config.ts';
import { MessageStore } from './memory/store.ts';
import { ExaSearchProvider } from './search/exa.ts';
import type { SearchProvider } from './search/provider.ts';

const MAX_REQUEST_BYTES = 32_768;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_CONCURRENT_PER_IP = 2;
const MAX_REQUESTS_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60_000;

const chatRequestSchema = z.object({
  message: z.string().trim().min(1, 'message is required').max(MAX_MESSAGE_CHARS),
  conversationId: z.string().uuid('conversationId must be a valid UUID'),
  timeZone: z.string().max(100).optional().default('UTC'),
});

type IpBucket = {
  active: number;
  timestamps: number[];
};

class RateLimiter {
  private readonly buckets = new Map<string, IpBucket>();

  acquire(ip: string, nowMs = Date.now()): { ok: true } | { ok: false; reason: string } {
    const existing = this.buckets.get(ip) ?? { active: 0, timestamps: [] };
    const recent = existing.timestamps.filter((ts) => nowMs - ts < RATE_WINDOW_MS);

    if (existing.active >= MAX_CONCURRENT_PER_IP) {
      return { ok: false, reason: 'Too many concurrent requests for this client.' };
    }
    if (recent.length >= MAX_REQUESTS_PER_MINUTE) {
      return { ok: false, reason: 'Rate limit exceeded. Wait a minute before sending more messages.' };
    }

    recent.push(nowMs);
    this.buckets.set(ip, { active: existing.active + 1, timestamps: recent });

    if (this.buckets.size > 500) {
      for (const [key, bucket] of this.buckets) {
        if (bucket.active === 0 && bucket.timestamps.every((ts) => nowMs - ts >= RATE_WINDOW_MS)) {
          this.buckets.delete(key);
        }
      }
    }

    return { ok: true };
  }

  release(ip: string): void {
    const bucket = this.buckets.get(ip);
    if (!bucket) return;
    bucket.active = Math.max(0, bucket.active - 1);
  }
}

export type CreateAppOptions = {
  store: MessageStore;
  config: AppConfig;
  searchProviderOverride?: SearchProvider | null;
  modelOverride?: LanguageModel;
  nowOverride?: Date;
};

function resolveClientIp(headers: Headers): string {
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function resolveSearchProvider(options: CreateAppOptions): SearchProvider | null {
  if (options.searchProviderOverride !== undefined) {
    return options.searchProviderOverride;
  }
  if (options.config.exaApiKey) {
    return new ExaSearchProvider(options.config.exaApiKey);
  }
  return null;
}

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const limiter = new RateLimiter();
  const searchProvider = resolveSearchProvider(options);

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      status: 'healthy',
      storeLoaded: options.store.size(),
      modelConfigured: Boolean(options.modelOverride) || hasModelCredentials(options.config),
      searchConfigured: Boolean(searchProvider),
    });
  });

  app.post('/api/chat', async (c) => {
    const requestId = randomUUID();
    const clientIp = resolveClientIp(c.req.raw.headers);

    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const declaredLength = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
        return c.json({ error: 'Request body exceeds 32 KB limit.' }, 413);
      }
    }

    const rawBody = await c.req.text();
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_REQUEST_BYTES) {
      return c.json({ error: 'Request body exceeds 32 KB limit.' }, 413);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const validated = chatRequestSchema.safeParse(parsedJson);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      return c.json(
        { error: issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid request.' },
        400
      );
    }

    if (!options.modelOverride && !hasModelCredentials(options.config)) {
      return c.json(
        {
          error:
            'Model credentials are not configured. Copy .env.example to .env and set GEMINI_API_KEY or ANTHROPIC_API_KEY.',
        },
        503
      );
    }

    const limitCheck = limiter.acquire(clientIp);
    if (!limitCheck.ok) {
      return c.json({ error: limitCheck.reason }, 429);
    }

    const abortController = new AbortController();
    const upstreamSignal = c.req.raw.signal;
    const onUpstreamAbort = (): void => abortController.abort();
    upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true });

    console.info(`[chat] req=${requestId} stage=start conv=${validated.data.conversationId}`);

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        abortController.abort();
      });

      try {
        const result = await runAgentTurn({
          message: validated.data.message,
          conversationId: validated.data.conversationId,
          timeZone: validated.data.timeZone,
          store: options.store,
          config: options.config,
          searchProvider,
          abortSignal: abortController.signal,
          ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
          ...(options.nowOverride ? { nowOverride: options.nowOverride } : {}),
          onEvent: async (evt) => {
            if (abortController.signal.aborted && evt.event !== 'error') {
              return;
            }
            await stream.writeSSE({
              event: evt.event,
              data: JSON.stringify(evt.data),
            });
          },
        });

        console.info(
          `[chat] req=${requestId} stage=finish status=${result.status} steps=${result.steps} searches=${result.searches} ms=${result.timings.totalMs}`
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unexpected server error during chat.';
        console.error(`[chat] req=${requestId} stage=error msg=${message}`);
        await stream
          .writeSSE({
            event: 'error',
            data: JSON.stringify({ message }),
          })
          .catch(() => undefined);
      } finally {
        upstreamSignal.removeEventListener('abort', onUpstreamAbort);
        limiter.release(clientIp);
      }
    });
  });

  app.get('/vendor/marked.esm.js', async (c) => {
    const file = await fs.readFile(
      path.resolve(process.cwd(), 'node_modules/marked/lib/marked.esm.js'),
      'utf8'
    );
    return c.body(file, 200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  });

  app.get('/vendor/purify.es.mjs', async (c) => {
    const file = await fs.readFile(
      path.resolve(process.cwd(), 'node_modules/dompurify/dist/purify.es.mjs'),
      'utf8'
    );
    return c.body(file, 200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  });

  app.use('/*', serveStatic({ root: './public' }));
  app.get('/', serveStatic({ path: './public/index.html' }));

  return app;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new MessageStore(config.dataFile);
  const stats = await store.load();
  console.info(
    `[boot] loaded=${stats.loaded} malformed=${stats.malformedLines} host=${config.host} port=${config.port}`
  );

  const app = createApp({ store, config });
  serve({
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  });
  console.info(`[boot] listening on http://${config.host}:${config.port}`);
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((error) => {
    console.error('[boot] fatal:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

