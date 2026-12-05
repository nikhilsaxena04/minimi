import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getNow, getWallClock, validateTimeZone } from '../time/resolve.ts';

type StoredSource = {
  id: string;
  url: string;
  title: string;
  domain: string;
  publishedDate: string | null;
  retrievedAt: string;
  excerpt: string;
};

export type StoredMessage = {
  id: string;
  turnId: string;
  conversationId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  timeZone: string;
  localDate: string;
  status: 'complete' | 'interrupted';
  sources?: StoredSource[];
};

export type AppendMessageInput = {
  turnId: string;
  conversationId: string;
  role: 'user' | 'assistant';
  text: string;
  timeZone: string;
  status: 'complete' | 'interrupted';
  createdAt?: Date;
  sources?: StoredSource[];
};

const MAX_EXCERPT_CHARS = 500;

const SECRET_PATTERNS: RegExp[] = [
  /\bAQ\.[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[a-z0-9._-]{16,}\b/gi,
];

function redactSecrets(text: string): string {
  let clean = text;
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  return clean;
}

function sanitizeSources(sources: StoredSource[] | undefined): StoredSource[] | undefined {
  if (!sources || sources.length === 0) return undefined;
  return sources.map((source) => ({
    id: source.id,
    url: source.url,
    title: redactSecrets(source.title),
    domain: source.domain,
    publishedDate: source.publishedDate,
    retrievedAt: source.retrievedAt,
    excerpt: redactSecrets(source.excerpt).slice(0, MAX_EXCERPT_CHARS),
  }));
}

function isValidStoredMessage(value: unknown): value is StoredMessage {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.turnId === 'string' &&
    typeof record.conversationId === 'string' &&
    (record.role === 'user' || record.role === 'assistant') &&
    typeof record.text === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.timeZone === 'string' &&
    typeof record.localDate === 'string' &&
    (record.status === 'complete' || record.status === 'interrupted')
  );
}

export class MessageStore {
  private readonly filePath: string;
  private readonly messages: StoredMessage[] = [];
  private readonly byConversation = new Map<string, StoredMessage[]>();
  private readonly byLocalDate = new Map<string, StoredMessage[]>();
  private readonly byTurn = new Map<string, { user?: StoredMessage; assistant?: StoredMessage }>();
  private writeQueue: Promise<void> = Promise.resolve();
  private malformedLineCount = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<{ loaded: number; malformedLines: number }> {
    this.messages.length = 0;
    this.byConversation.clear();
    this.byLocalDate.clear();
    this.byTurn.clear();
    this.malformedLineCount = 0;

    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        return { loaded: 0, malformedLines: 0 };
      }
      throw error;
    }

    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isValidStoredMessage(parsed)) {
          this.malformedLineCount += 1;
          console.warn(`[store] Ignoring invalid record on line ${i + 1}`);
          continue;
        }
        this.indexMessage(parsed);
      } catch {
        this.malformedLineCount += 1;
        console.warn(`[store] Ignoring malformed JSON on line ${i + 1}`);
      }
    }

    return {
      loaded: this.messages.length,
      malformedLines: this.malformedLineCount,
    };
  }

  private indexMessage(record: StoredMessage): void {
    this.messages.push(record);

    const convList = this.byConversation.get(record.conversationId);
    if (convList) {
      convList.push(record);
    } else {
      this.byConversation.set(record.conversationId, [record]);
    }

    const dateList = this.byLocalDate.get(record.localDate);
    if (dateList) {
      dateList.push(record);
    } else {
      this.byLocalDate.set(record.localDate, [record]);
    }

    const turnPair = this.byTurn.get(record.turnId) ?? {};
    if (record.role === 'user') {
      turnPair.user = record;
    } else {
      turnPair.assistant = record;
    }
    this.byTurn.set(record.turnId, turnPair);
  }

  append(input: AppendMessageInput): Promise<StoredMessage> {
    const task = this.writeQueue.then(async () => {
      const createdAt = getNow(input.createdAt);
      const tzCheck = validateTimeZone(input.timeZone);
      const clock = getWallClock(createdAt, tzCheck.timeZone);
      const sanitizedSources = sanitizeSources(input.sources);

      const record: StoredMessage = {
        id: randomUUID(),
        turnId: input.turnId,
        conversationId: input.conversationId,
        role: input.role,
        text: redactSecrets(input.text),
        createdAt: createdAt.toISOString(),
        timeZone: tzCheck.timeZone,
        localDate: clock.localDate,
        status: input.status,
      };
      if (sanitizedSources) {
        record.sources = sanitizedSources;
      }

      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      this.indexMessage(record);
      return record;
    });

    this.writeQueue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  getRecentConversationWindow(conversationId: string, limit = 12): StoredMessage[] {
    const list = this.byConversation.get(conversationId) ?? [];
    const usable = list.filter((msg) => msg.role === 'user' || msg.status === 'complete');
    if (usable.length <= limit) {
      return usable.slice();
    }
    return usable.slice(usable.length - limit);
  }

  getMessagesByLocalDate(localDate: string): StoredMessage[] {
    return (this.byLocalDate.get(localDate) ?? []).slice();
  }

  getTurnPair(turnId: string): { user?: StoredMessage; assistant?: StoredMessage } | undefined {
    const pair = this.byTurn.get(turnId);
    return pair ? { ...pair } : undefined;
  }

  getAllMessages(): StoredMessage[] {
    return this.messages.slice();
  }

  getActiveDates(): string[] {
    const dates = new Set<string>();
    for (const msg of this.messages) {
      if (msg.role === 'user' && msg.status === 'complete') {
        dates.add(msg.localDate);
      }
    }
    return Array.from(dates).sort();
  }

  size(): number {
    return this.messages.length;
  }

  getMalformedLineCount(): number {
    return this.malformedLineCount;
  }
}

