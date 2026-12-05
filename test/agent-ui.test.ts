import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { marked } from 'marked';
import { consumeSseStream, renderSafeMarkdown } from '../public/app.js';
import { validateCitations } from '../src/agent/context.ts';
import { runAgentTurn } from '../src/agent/loop.ts';
import { loadConfig } from '../src/config.ts';
import { MessageStore } from '../src/memory/store.ts';
import type { SearchProvider } from '../src/search/provider.ts';
import { createApp } from '../src/server.ts';
import { SourceLedger } from '../src/tools/web-search.ts';

test('citation validator accepts existing ledger IDs and strips invented IDs', () => {
  const ledger = new SourceLedger();
  ledger.addHit({
    title: 'Neon Pricing',
    url: 'https://neon.tech/pricing',
    publishedDate: null,
    retrievedAt: '2026-12-05T10:00:00Z',
    excerpt: 'Free and Launch plans.',
  });

  const checked = validateCitations(
    'Neon offers a Free tier [S1] and enterprise tier [S99]. Also see [S1, S2].',
    ledger
  );

  assert.equal(checked.validCitations.length, 1);
  assert.equal(checked.validCitations[0]?.id, 'S1');
  assert.deepEqual(checked.invalidCitationIds, ['S99', 'S2']);
  assert.equal(checked.finalText.includes('[S99]'), false);
  assert.equal(checked.finalText.includes('[S2]'), false);
  assert.equal(
    checked.finalText.includes('Some citations could not be matched to retrieved sources'),
    true
  );
});

test('UI SSE parser handles split chunks, coalesced events, CRLF, and final un-terminated block', async () => {
  const encoder = new TextEncoder();
  const payload =
    'event: status\r\ndata: {"text":"Resolving date"}\r\n\r\n' +
    'event: text\ndata: {"delta":"Hello "}\n\nevent: text\ndata: {"delta":"world"}\n\n' +
    'event: done\ndata: {"finalText":"Hello world"}';

  const chunkSizes = [7, 15, 29, 100];
  let offset = 0;
  let sizeIdx = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.length) {
        controller.close();
        return;
      }
      const size = chunkSizes[sizeIdx % chunkSizes.length] ?? 16;
      sizeIdx += 1;
      controller.enqueue(encoder.encode(payload.slice(offset, offset + size)));
      offset += size;
    },
  });

  const events: Array<{ event: string; data: unknown }> = [];
  await consumeSseStream(stream.getReader(), (evt: { event: string; data: unknown }) => {
    events.push(evt);
  });

  assert.equal(events.length, 4);
  assert.equal(events[0]?.event, 'status');
  assert.equal(events[1]?.event, 'text');
  assert.equal(events[2]?.event, 'text');
  assert.equal(events[3]?.event, 'done');
  assert.deepEqual(events[3]?.data, { finalText: 'Hello world' });
});

test('markdown sanitizer strips scripts, event handlers, and unsafe URL schemes', () => {
  const dirty = [
    'Normal [safe](https://example.com) and [S1]',
    '[badjs](javascript:alert(1))',
    '[baddata](data:text/html,<script>alert(1)</script>)',
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)">',
    '<a href="https://good.example" onclick="evil()">click</a>',
  ].join('\n\n');

  const rendered = renderSafeMarkdown(
    dirty,
    [
      {
        id: 'S1',
        url: 'https://neon.tech/pricing',
      },
    ],
    { marked }
  );

  assert.equal(rendered.includes('<script'), false);
  assert.equal(rendered.includes('onerror'), false);
  assert.equal(rendered.includes('onclick'), false);
  assert.equal(rendered.includes('javascript:'), false);
  assert.equal(rendered.includes('data:text/html'), false);
  assert.equal(rendered.includes('https://example.com'), true);
  assert.equal(rendered.includes('https://neon.tech/pricing'), true);
  assert.equal(rendered.includes('rel="noopener noreferrer"'), true);
});

test('stop/abort cancels model and search fetches and marks partial text as interrupted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimi-abort-'));
  const filePath = path.join(dir, 'messages.jsonl');
  const store = new MessageStore(filePath);
  await store.load();

  const abortController = new AbortController();
  let searchAborted = false;

  const hangingSearch: SearchProvider = {
    name: 'hanging',
    search(_q, opts) {
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          searchAborted = true;
          reject(new Error('Aborted'));
        });
      });
    },
  };

  const model = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-start', id: 't1' });
            controller.enqueue({ type: 'text-delta', id: 't1', delta: 'Partial answer ' });
            abortSignal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        }),
      };
    },
  });

  try {
    const turnPromise = runAgentTurn({
      message: 'Tell me about something',
      conversationId: randomUUID(),
      timeZone: 'Invalid/Zone',
      store,
      config: loadConfig({ HOST: '127.0.0.1', PORT: '3000' }),
      searchProvider: hangingSearch,
      abortSignal: abortController.signal,
      modelOverride: model,
      nowOverride: new Date('2026-12-05T10:00:00Z'),
      onEvent: (evt) => {
        if (evt.event === 'text') {
          abortController.abort();
        }
      },
    });

    const result = await turnPromise;
    assert.equal(result.status, 'interrupted');
    assert.equal(result.finalText, 'Partial answer');
    assert.equal(searchAborted, false);

    const stored = store.getAllMessages();
    assert.equal(stored.length, 2);
    assert.equal(stored[0]?.role, 'user');
    assert.equal(stored[0]?.timeZone, 'UTC');
    assert.equal(stored[1]?.role, 'assistant');
    assert.equal(stored[1]?.status, 'interrupted');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HTTP server validates payloads, health endpoint, and missing credentials cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimi-http-'));
  const store = new MessageStore(path.join(dir, 'messages.jsonl'));
  await store.load();

  try {
    const appNoKey = createApp({
      store,
      config: loadConfig({ HOST: '127.0.0.1', PORT: '3000', MODEL_MAIN: 'gemini-3.5-flash' }),
      searchProviderOverride: null,
    });

    const healthRes = await appNoKey.request('/api/health');
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.modelConfigured, false);

    const badUuid = await appNoKey.request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'not-a-uuid', timeZone: 'UTC' }),
    });
    assert.equal(badUuid.status, 400);

    const oversized = await appNoKey.request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'x'.repeat(35_000),
        conversationId: randomUUID(),
        timeZone: 'UTC',
      }),
    });
    assert.equal(oversized.status, 413);

    const noCreds = await appNoKey.request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'What is a B-tree?',
        conversationId: randomUUID(),
        timeZone: 'UTC',
      }),
    });
    assert.equal(noCreds.status, 503);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agent appends deterministic EXA_API_KEY configuration note when web_search runs without provider', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimi-noexa-'));
  const store = new MessageStore(path.join(dir, 'messages.jsonl'));
  await store.load();

  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      step += 1;
      const parts =
        step === 1
          ? [
              {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'web_search',
                input: JSON.stringify({
                  objective: 'Check current NVIDIA news',
                  queries: [{ query: 'NVIDIA latest news', mode: 'news' }],
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage: {
                  inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 20, text: 20, reasoning: 0 },
                },
              },
            ]
          : [
              { type: 'text-start', id: 't1' },
              {
                type: 'text-delta',
                id: 't1',
                delta: 'No search evidence is available to answer that.',
              },
              { type: 'text-end', id: 't1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 80, noCache: 80, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 15, text: 15, reasoning: 0 },
                },
              },
            ];

      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part as never);
            controller.close();
          },
        }),
      };
    },
  });

  try {
    const statuses: string[] = [];
    const result = await runAgentTurn({
      message: 'How is NVIDIA doing?',
      conversationId: randomUUID(),
      timeZone: 'UTC',
      store,
      config: loadConfig({ HOST: '127.0.0.1', PORT: '3000' }),
      searchProvider: null,
      abortSignal: new AbortController().signal,
      modelOverride: model,
      nowOverride: new Date('2026-12-05T10:00:00Z'),
      onEvent: (evt) => {
        if (evt.event === 'status') statuses.push(evt.data.text);
      },
    });

    assert.equal(result.finalText.includes('EXA_API_KEY'), true);
    assert.equal(
      statuses.some((s) => s.includes('EXA_API_KEY')),
      true
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
