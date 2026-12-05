import * as chrono from 'chrono-node';

type ResolvedDate = {
  phrase: string;
  date: string;
  precision: 'day' | 'approx';
  ambiguity?: string;
};

export type TimeZoneCheck = {
  timeZone: string;
  isFallback: boolean;
  requestedTimeZone?: string;
};

export type WallClock = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  localDate: string;
  localTime: string;
  weekdayIndex: number;
  weekdayName: string;
};

export type DateResolutionResult = {
  timeZone: string;
  timeZoneFallback: boolean;
  requestedTimeZone?: string;
  localDate: string;
  localTime: string;
  resolvedDates: ResolvedDate[];
  unresolvedPhrases: string[];
};

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

const FUTURE_TERMS = [
  'will',
  "won't",
  'going to',
  'gonna',
  'shall',
  'plan to',
  'planning to',
  'scheduled for',
  'upcoming',
  'tomorrow',
  'next monday',
  'next tuesday',
  'next wednesday',
  'next thursday',
  'next friday',
  'next saturday',
  'next sunday',
  'next week',
  'next month',
  'next year',
];

const PAST_TERMS = [
  'shortlisted',
  'asked',
  'discussed',
  'talked',
  'said',
  'told',
  'mentioned',
  'checked',
  'looked',
  'compared',
  'picked',
  'chose',
  'chosen',
  'wrote',
  'sent',
  'met',
  'was',
  'were',
  'did',
  'had',
  'ago',
  'yesterday',
  'last monday',
  'last tuesday',
  'last wednesday',
  'last thursday',
  'last friday',
  'last saturday',
  'last sunday',
  'last week',
  'last month',
  'last year',
];

const VAGUE_PHRASE_PATTERN =
  /\b(the other day|a few days ago|some time ago|earlier this week|earlier this month|recently)\b/gi;

function clauseHasTerm(clause: string, terms: string[]): boolean {
  const normalized = clause.toLowerCase();
  return terms.some((term) => new RegExp(`\\b${term}\\b`, 'i').test(normalized));
}

export function getNow(injectedNow?: Date): Date {
  if (injectedNow) {
    return new Date(injectedNow.getTime());
  }
  const allowOverride =
    process.env.NODE_ENV === 'test' || process.env.MINIMI_DEMO_CLOCK === '1';
  const raw = process.env.AGENT_NOW?.trim();
  if (allowOverride && raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

export function validateTimeZone(rawTimeZone?: string): TimeZoneCheck {
  const candidate = rawTimeZone?.trim();
  if (!candidate) {
    return { timeZone: 'UTC', isFallback: true };
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
    return { timeZone: candidate, isFallback: false };
  } catch {
    return {
      timeZone: 'UTC',
      isFallback: true,
      requestedTimeZone: candidate,
    };
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatCalendarDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

export function addCalendarDays(dateStr: string, deltaDays: number): string {
  const parts = dateStr.split('-').map((part) => Number.parseInt(part, 10));
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
}

export function diffCalendarDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map((p) => Number.parseInt(p, 10));
  const [by, bm, bd] = b.split('-').map((p) => Number.parseInt(p, 10));
  const utcA = Date.UTC(ay ?? 1970, (am ?? 1) - 1, ad ?? 1);
  const utcB = Date.UTC(by ?? 1970, (bm ?? 1) - 1, bd ?? 1);
  return Math.round((utcA - utcB) / 86_400_000);
}

export function getWallClock(now: Date, timeZone: string): WallClock {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(now);
  const readPart = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((part) => part.type === type)?.value ?? '0';
    return Number.parseInt(raw, 10);
  };

  const year = readPart('year');
  const month = readPart('month');
  const day = readPart('day');
  const hour = readPart('hour') % 24;
  const minute = readPart('minute');
  const second = readPart('second');

  const utcCalendar = new Date(Date.UTC(year, month - 1, day));
  const weekdayIndex = utcCalendar.getUTCDay();

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    localDate: formatCalendarDate(year, month, day),
    localTime: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
    weekdayIndex,
    weekdayName: WEEKDAY_NAMES[weekdayIndex] ?? 'Sunday',
  };
}

function extractClause(message: string, index: number, matchLength: number): string {
  const before = message.slice(0, index);
  const after = message.slice(index + matchLength);

  const startMatch = Math.max(
    before.lastIndexOf('.'),
    before.lastIndexOf('?'),
    before.lastIndexOf('!'),
    before.lastIndexOf(';'),
    before.lastIndexOf(',')
  );
  const start = startMatch >= 0 ? startMatch + 1 : 0;

  const endRel = after.search(/[.?!;]/);
  const end = endRel >= 0 ? index + matchLength + endRel : message.length;

  return message.slice(start, end).trim();
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function shiftYearSafely(year: number, month: number, day: number, deltaYears: number): string {
  let targetYear = year + deltaYears;
  if (month === 2 && day === 29 && !isLeapYear(targetYear)) {
    const step = deltaYears >= 0 ? 1 : -1;
    while (!isLeapYear(targetYear)) {
      targetYear += step;
    }
  }
  return formatCalendarDate(targetYear, month, day);
}

function adjustWeekdayDate(
  initialDate: string,
  phrase: string,
  today: string,
  targetWeekdayIdx: number,
  isFuture: boolean,
  isPast: boolean
): { date: string; precision: 'day' | 'approx'; ambiguity?: string } {
  const weekdayName = WEEKDAY_NAMES[targetWeekdayIdx] ?? 'day';
  let dateStr = initialDate;

  if (/\blast\b/i.test(phrase)) {
    while (dateStr >= today) {
      dateStr = addCalendarDays(dateStr, -7);
    }
    const earlier = addCalendarDays(dateStr, -7);
    return {
      date: dateStr,
      precision: 'day',
      ambiguity: `Interpreted as most recent past ${weekdayName} (${dateStr}); could also mean ${earlier}.`,
    };
  }

  const hasNextPrefix = /\bnext\b/i.test(phrase);
  if (hasNextPrefix || isFuture) {
    while (dateStr <= today && hasNextPrefix) {
      dateStr = addCalendarDays(dateStr, 7);
    }
    if (isFuture && !hasNextPrefix && dateStr < today) {
      dateStr = addCalendarDays(dateStr, 7);
    }
    return { date: dateStr, precision: 'day' };
  }

  if (isPast) {
    while (dateStr >= today) {
      dateStr = addCalendarDays(dateStr, -7);
    }
    return { date: dateStr, precision: 'day' };
  }

  const pastOption = dateStr >= today ? addCalendarDays(dateStr, -7) : dateStr;
  const futureOption = dateStr < today ? addCalendarDays(dateStr, 7) : dateStr;
  return {
    date: pastOption,
    precision: 'approx',
    ambiguity: `Ambiguous tense; defaulted to past ${weekdayName} (${pastOption}) instead of ${futureOption}.`,
  };
}

function resolveMatchedDate(
  match: chrono.ParsedResult,
  message: string,
  today: string
): ResolvedDate {
  const phrase = match.text.trim();
  const clause = extractClause(message, match.index, match.text.length);
  const isFuture = clauseHasTerm(clause, FUTURE_TERMS);
  const isPast = clauseHasTerm(clause, PAST_TERMS);

  const year = match.start.get('year') ?? Number.parseInt(today.slice(0, 4), 10);
  const month = match.start.get('month') ?? 1;
  const day = match.start.get('day') ?? 1;
  let dateStr = formatCalendarDate(year, month, day);

  const certainYear = match.start.isCertain('year');
  const certainDay = match.start.isCertain('day');
  const certainWeekday = match.start.isCertain('weekday');

  if (certainWeekday && !certainDay) {
    const adjusted = adjustWeekdayDate(
      dateStr,
      phrase,
      today,
      match.start.get('weekday') ?? 0,
      isFuture,
      isPast
    );
    return adjusted.ambiguity
      ? { phrase, date: adjusted.date, precision: adjusted.precision, ambiguity: adjusted.ambiguity }
      : { phrase, date: adjusted.date, precision: adjusted.precision };
  }

  if (!certainYear && certainDay && !certainWeekday) {
    if (isFuture && dateStr < today) {
      dateStr = shiftYearSafely(year, month, day, 1);
    } else if (!isFuture && dateStr > today) {
      dateStr = shiftYearSafely(year, month, day, -1);
    }
  }

  return { phrase, date: dateStr, precision: 'day' };
}

export function resolveDates(
  message: string,
  nowInput?: Date,
  rawTimeZone?: string
): DateResolutionResult {
  const now = getNow(nowInput);
  const tzCheck = validateTimeZone(rawTimeZone);
  const clock = getWallClock(now, tzCheck.timeZone);

  const refInstant = new Date(
    Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second)
  );
  const matches = chrono.parse(message, { instant: refInstant, timezone: 0 });
  const resolvedDates = matches.map((match) =>
    resolveMatchedDate(match, message, clock.localDate)
  );

  const unresolvedPhrases: string[] = [];
  if (resolvedDates.length === 0) {
    for (const match of message.matchAll(VAGUE_PHRASE_PATTERN)) {
      unresolvedPhrases.push(match[0]);
    }
  }

  const base: DateResolutionResult = {
    timeZone: tzCheck.timeZone,
    timeZoneFallback: tzCheck.isFallback,
    localDate: clock.localDate,
    localTime: clock.localTime,
    resolvedDates,
    unresolvedPhrases,
  };
  if (tzCheck.requestedTimeZone !== undefined) {
    base.requestedTimeZone = tzCheck.requestedTimeZone;
  }
  return base;
}
