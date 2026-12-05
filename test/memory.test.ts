import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recallMemory } from '../src/memory/recall.ts';
import { MessageStore } from '../src/memory/store.ts';

async function withTempStore(
  run: (filePath: string, store: MessageStore) => Promise<void>
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimi-mem-'));
  const filePath = path.join(dir, 'messages.jsonl');
  const store = new MessageStore(filePath);
  try {
    await run(filePath, store);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('exact-day recall returns user turn and paired assistant answer', async () => {
  await withTempStore(async (filePath, store) => {
    const convId = randomUUID();
    const turnId = randomUUID();
    const nov3 = new Date('2026-11-03T10:00:00Z');

    await store.append({
      turnId,
      conversationId: convId,
      role: 'user',
      text: 'What is the current Node.js LTS version?',
      timeZone: 'Asia/Kolkata',
      status: 'complete',
      createdAt: nov3,
    });
    await store.append({
      turnId,
      conversationId: convId,
      role: 'assistant',
      text: 'Node.js 22 is Active LTS [S1].',
      timeZone: 'Asia/Kolkata',
      status: 'complete',
      createdAt: new Date(nov3.getTime() + 2000),
      sources: [
        {
          id: 'S1',
          url: 'https://nodejs.org/en/about/previous-releases',
          title: 'Node.js Releases',
          domain: 'nodejs.org',
          publishedDate: null,
          retrievedAt: nov3.toISOString(),
          excerpt: 'Node.js 22 LTS',
        },
      ],
    });

    const reloaded = new MessageStore(filePath);
    await reloaded.load();

    const recall = recallMemory(
      reloaded,
      'What did I ask you on 3 November?',
      new Date('2026-12-05T04:30:00Z'),
      'Asia/Kolkata',
      randomUUID()
    );

    assert.equal(recall.recalledTurns.length, 1);
    assert.equal(recall.recalledTurns[0]?.matchType, 'exact_date');
    assert.equal(
      recall.recalledTurns[0]?.userMessage.text,
      'What is the current Node.js LTS version?'
    );
    assert.equal(recall.recalledTurns[0]?.assistantMessage?.text, 'Node.js 22 is Active LTS [S1].');
    assert.equal(recall.recalledTurns[0]?.assistantMessage?.sources?.[0]?.id, 'S1');
  });
});

test('empty exact-day recall returns no hit and provides nearest active dates', async () => {
  await withTempStore(async (_filePath, store) => {
    const convId = randomUUID();
    await store.append({
      turnId: randomUUID(),
      conversationId: convId,
      role: 'user',
      text: 'Question on Nov 10',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-10T12:00:00Z'),
    });
    await store.append({
      turnId: randomUUID(),
      conversationId: convId,
      role: 'user',
      text: 'Question on Nov 25',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-25T12:00:00Z'),
    });

    const recall = recallMemory(
      store,
      'What did I ask you on 3 November?',
      new Date('2026-12-05T12:00:00Z'),
      'UTC',
      randomUUID()
    );

    assert.equal(recall.recalledTurns.length, 0);
    assert.deepEqual(recall.missingRequestedDates, ['2026-11-03']);
    assert.deepEqual(recall.nearestDates, ['2026-11-10', '2026-11-25']);
  });
});

test('nearby-date hits are labelled nearby, not exact', async () => {
  await withTempStore(async (_filePath, store) => {
    const convId = randomUUID();
    const turnId = randomUUID();
    await store.append({
      turnId,
      conversationId: convId,
      role: 'user',
      text: 'CRM shortlist discussion',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-04T12:00:00Z'),
    });
    await store.append({
      turnId,
      conversationId: convId,
      role: 'assistant',
      text: 'HubSpot and Pipedrive.',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-04T12:00:05Z'),
    });

    const recall = recallMemory(
      store,
      'What did I ask on 3 November?',
      new Date('2026-12-05T12:00:00Z'),
      'UTC',
      randomUUID()
    );

    assert.equal(recall.recalledTurns.length, 1);
    assert.equal(recall.recalledTurns[0]?.matchType, 'nearby_date');
    assert.deepEqual(recall.missingRequestedDates, ['2026-11-03']);
  });
});

test('keyword recall ranks relevant conversations and excludes active window duplicates', async () => {
  await withTempStore(async (_filePath, store) => {
    const activeConv = randomUUID();
    const otherConv = randomUUID();

    const recentTurn = randomUUID();
    await store.append({
      turnId: recentTurn,
      conversationId: activeConv,
      role: 'user',
      text: 'Tell me about Postgres extensions',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-12-05T10:00:00Z'),
    });

    const relevantTurn = randomUUID();
    await store.append({
      turnId: relevantTurn,
      conversationId: otherConv,
      role: 'user',
      text: 'Managed Postgres hosting options on Supabase and Neon',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-20T10:00:00Z'),
    });

    const irrelevantTurn = randomUUID();
    await store.append({
      turnId: irrelevantTurn,
      conversationId: otherConv,
      role: 'user',
      text: 'Best chocolate cake recipe',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-21T10:00:00Z'),
    });

    const recall = recallMemory(
      store,
      'Postgres hosting on Neon',
      new Date('2026-12-05T12:00:00Z'),
      'UTC',
      activeConv
    );

    assert.equal(recall.recalledTurns.length, 1);
    assert.equal(recall.recalledTurns[0]?.turnId, relevantTurn);
    assert.equal(recall.recalledTurns[0]?.matchType, 'keyword');
  });
});

test('excludes interrupted assistant answers from recall', async () => {
  await withTempStore(async (_filePath, store) => {
    const convId = randomUUID();
    const turnId = randomUUID();
    await store.append({
      turnId,
      conversationId: convId,
      role: 'user',
      text: 'What did I ask on 3 November?',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-11-03T12:00:00Z'),
    });
    await store.append({
      turnId,
      conversationId: convId,
      role: 'assistant',
      text: 'Partial interrupted draft...',
      timeZone: 'UTC',
      status: 'interrupted',
      createdAt: new Date('2026-11-03T12:00:02Z'),
    });

    const recall = recallMemory(
      store,
      'What did I ask on 3 November?',
      new Date('2026-12-05T12:00:00Z'),
      'UTC',
      randomUUID()
    );

    assert.equal(recall.recalledTurns.length, 1);
    assert.equal(recall.recalledTurns[0]?.assistantMessage, undefined);
  });
});

test('JSONL loader survives malformed lines and concurrent appends stay valid', async () => {
  await withTempStore(async (filePath, store) => {
    const convId = randomUUID();
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.append({
          turnId: randomUUID(),
          conversationId: convId,
          role: 'user',
          text: `Concurrent message ${idx}`,
          timeZone: 'UTC',
          status: 'complete',
          createdAt: new Date(`2026-12-01T10:00:${String(idx).padStart(2, '0')}Z`),
        })
      )
    );

    await fs.appendFile(filePath, '{corrupt json line\n', 'utf8');

    const extraStore = new MessageStore(filePath);
    await extraStore.load();
    await extraStore.append({
      turnId: randomUUID(),
      conversationId: convId,
      role: 'user',
      text: 'After corrupt line',
      timeZone: 'UTC',
      status: 'complete',
      createdAt: new Date('2026-12-02T10:00:00Z'),
    });

    const finalStore = new MessageStore(filePath);
    const stats = await finalStore.load();
    assert.equal(stats.loaded, 13);
    assert.equal(stats.malformedLines, 1);
  });
});

