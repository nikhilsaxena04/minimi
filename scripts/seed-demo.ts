import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { loadConfig } from '../src/config.ts';
import { MessageStore } from '../src/memory/store.ts';

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const config = loadConfig();

  console.warn('DEMO DATA — not your history.');
  console.warn(`Target store: ${config.dataFile}`);

  let existingSize = 0;
  try {
    const stat = await fs.stat(config.dataFile);
    existingSize = stat.size;
  } catch {
    existingSize = 0;
  }

  if (existingSize > 0 && !force) {
    console.error('Refusing to overwrite non-empty store. Pass --force to replace it.');
    process.exit(1);
  }

  if (force && existingSize > 0) {
    await fs.unlink(config.dataFile);
  }

  const store = new MessageStore(config.dataFile);
  await store.load();

  const tz = 'Asia/Kolkata';

  // 1) Exact-day memory: 3 November
  const nov3Conv = randomUUID();
  const nov3Turn = randomUUID();
  await store.append({
    turnId: nov3Turn,
    conversationId: nov3Conv,
    role: 'user',
    text: 'What is the current Node.js Active LTS release and when does its security support end?',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-11-03T06:30:00Z'),
  });
  await store.append({
    turnId: nov3Turn,
    conversationId: nov3Conv,
    role: 'assistant',
    text: 'Node.js 24 is Active LTS (entered LTS in October 2025) and receives security support until April 2028 [S1].',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-11-03T06:30:04Z'),
    sources: [
      {
        id: 'S1',
        url: 'https://nodejs.org/en/about/previous-releases',
        title: 'Node.js Releases',
        domain: 'nodejs.org',
        publishedDate: null,
        retrievedAt: '2026-11-03T06:30:02Z',
        excerpt: 'v24 Active LTS starts 2025-10-28, End-of-life 2028-04-30.',
      },
    ],
  });

  // 2) Monday CRM shortlist: 30 November 2026
  const mondayConv = randomUUID();
  const mondayTurn = randomUUID();
  await store.append({
    turnId: mondayTurn,
    conversationId: mondayConv,
    role: 'user',
    text: 'Shortlist 5 CRM tools for a 20-person sales team.',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-11-30T08:00:00Z'),
  });
  await store.append({
    turnId: mondayTurn,
    conversationId: mondayConv,
    role: 'assistant',
    text: 'Shortlisted 5 CRM tools: HubSpot Sales Hub, Pipedrive, Attio, Close, and Folk [S1].',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-11-30T08:00:05Z'),
    sources: [
      {
        id: 'S1',
        url: 'https://www.hubspot.com/pricing/sales',
        title: 'HubSpot Sales Hub Pricing',
        domain: 'hubspot.com',
        publishedDate: null,
        retrievedAt: '2026-11-30T08:00:03Z',
        excerpt: 'Starter $20/seat/month, Professional $100/seat/month.',
      },
    ],
  });

  // 3) Last Tuesday Postgres hosting: 1 December 2026
  const tuesdayConv = randomUUID();
  const tuesdayTurn = randomUUID();
  await store.append({
    turnId: tuesdayTurn,
    conversationId: tuesdayConv,
    role: 'user',
    text: 'Which managed Postgres hosting options should I consider, and what are their starter prices?',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-12-01T09:15:00Z'),
  });
  await store.append({
    turnId: tuesdayTurn,
    conversationId: tuesdayConv,
    role: 'assistant',
    text: 'Three common options recorded on 1 Dec: Supabase Pro at $25/month, Neon Launch at $19/month, and Render Starter Postgres at $7/month [S1].',
    timeZone: tz,
    status: 'complete',
    createdAt: new Date('2026-12-01T09:15:05Z'),
    sources: [
      {
        id: 'S1',
        url: 'https://supabase.com/pricing',
        title: 'Supabase Pricing',
        domain: 'supabase.com',
        publishedDate: null,
        retrievedAt: '2026-12-01T09:15:03Z',
        excerpt: 'Pro plan $25/month includes 8 GB disk and 100k MAUs.',
      },
    ],
  });

  console.info(`Seeded ${store.size()} demo records (3 conversations).`);
}

main().catch((error) => {
  console.error('Demo seed failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});

