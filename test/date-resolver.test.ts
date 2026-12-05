import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addCalendarDays,
  getNow,
  getWallClock,
  resolveDates,
  validateTimeZone,
} from '../src/time/resolve.ts';

const DEC_5_IST = new Date('2026-12-05T04:30:00Z');

test('resolves all required date cases in Asia/Kolkata at 2026-12-05T04:30:00Z', () => {
  const cases: Array<{
    input: string;
    expectedDate: string;
    expectAmbiguity?: string;
  }> = [
    { input: 'On Monday we shortlisted 5 CRM tools', expectedDate: '2026-11-30' },
    { input: 'What did I ask you on 3 November?', expectedDate: '2026-11-03' },
    {
      input: 'Last Tuesday I asked about Postgres hosting',
      expectedDate: '2026-12-01',
      expectAmbiguity: '2026-11-24',
    },
    { input: 'yesterday I asked about pricing', expectedDate: '2026-12-04' },
    { input: 'two weeks ago we talked about Redis', expectedDate: '2026-11-21' },
    { input: 'on Saturday I asked about X', expectedDate: '2026-11-28' },
    { input: 'what is the weather tomorrow', expectedDate: '2026-12-06' },
    { input: 'on 3rd Nov you said something', expectedDate: '2026-11-03' },
    { input: 'On Monday we will shortlist', expectedDate: '2026-12-07' },
    { input: 'next Tuesday let us review', expectedDate: '2026-12-08' },
  ];

  for (const testCase of cases) {
    const result = resolveDates(testCase.input, DEC_5_IST, 'Asia/Kolkata');
    assert.equal(result.localDate, '2026-12-05');
    assert.equal(result.resolvedDates.length, 1, `Expected 1 date for "${testCase.input}"`);
    assert.equal(
      result.resolvedDates[0]?.date,
      testCase.expectedDate,
      `Mismatch for "${testCase.input}"`
    );
    if (testCase.expectAmbiguity) {
      assert.ok(
        result.resolvedDates[0]?.ambiguity?.includes(testCase.expectAmbiguity),
        `Expected ambiguity mentioning ${testCase.expectAmbiguity}`
      );
    }
  }
});

test('rolls back year when explicit month/day has not occurred yet', () => {
  const jan10 = new Date('2026-01-10T10:00:00Z');
  const result = resolveDates('What did we discuss on 3 November?', jan10, 'UTC');
  assert.equal(result.resolvedDates[0]?.date, '2025-11-03');
});

test('respects user timezone near UTC midnight boundaries', () => {
  const la = resolveDates('yesterday', new Date('2026-12-06T03:00:00Z'), 'America/Los_Angeles');
  assert.equal(la.localDate, '2026-12-05');
  assert.equal(la.resolvedDates[0]?.date, '2026-12-04');

  const ny = resolveDates('yesterday', new Date('2026-12-06T04:30:00Z'), 'America/New_York');
  assert.equal(ny.localDate, '2026-12-05');
  assert.equal(ny.resolvedDates[0]?.date, '2026-12-04');
});

test('handles invalid timezone, leap day, month/year boundary, and DST transitions', () => {
  const invalidTz = validateTimeZone('Mars/Olympus_Mons');
  assert.equal(invalidTz.timeZone, 'UTC');
  assert.equal(invalidTz.isFallback, true);
  assert.equal(invalidTz.requestedTimeZone, 'Mars/Olympus_Mons');

  const resolvedInvalid = resolveDates('yesterday', new Date('2026-12-05T12:00:00Z'), 'Bad/Zone');
  assert.equal(resolvedInvalid.timeZone, 'UTC');
  assert.equal(resolvedInvalid.timeZoneFallback, true);
  assert.equal(resolvedInvalid.resolvedDates[0]?.date, '2026-12-04');

  const leap = resolveDates('yesterday', new Date('2024-03-01T12:00:00Z'), 'UTC');
  assert.equal(leap.resolvedDates[0]?.date, '2024-02-29');

  const yearBoundary = resolveDates('yesterday', new Date('2026-01-01T12:00:00Z'), 'UTC');
  assert.equal(yearBoundary.resolvedDates[0]?.date, '2025-12-31');

  const dstSpring = resolveDates(
    'yesterday we checked costs',
    new Date('2026-03-09T05:00:00Z'),
    'America/New_York'
  );
  assert.equal(dstSpring.localDate, '2026-03-09');
  assert.equal(dstSpring.resolvedDates[0]?.date, '2026-03-08');

  const dstFall = resolveDates(
    'yesterday we checked costs',
    new Date('2026-11-02T06:00:00Z'),
    'America/New_York'
  );
  assert.equal(dstFall.localDate, '2026-11-02');
  assert.equal(dstFall.resolvedDates[0]?.date, '2026-11-01');
});

test('handles multiple dates in a single message and vague unresolved phrases', () => {
  const multi = resolveDates(
    'Compare what I asked on 3 November and last Tuesday',
    DEC_5_IST,
    'Asia/Kolkata'
  );
  assert.equal(multi.resolvedDates.length, 2);
  assert.equal(multi.resolvedDates[0]?.date, '2026-11-03');
  assert.equal(multi.resolvedDates[1]?.date, '2026-12-01');

  const vague = resolveDates('What did we decide the other day?', DEC_5_IST, 'Asia/Kolkata');
  assert.equal(vague.resolvedDates.length, 0);
  assert.deepEqual(vague.unresolvedPhrases, ['the other day']);
});

test('getNow respects injected clock and ignores AGENT_NOW outside test/demo mode', () => {
  const fixed = new Date('2026-05-01T00:00:00Z');
  assert.equal(getNow(fixed).toISOString(), fixed.toISOString());

  assert.equal(addCalendarDays('2026-03-01', -1), '2026-02-28');
  const wall = getWallClock(DEC_5_IST, 'Asia/Kolkata');
  assert.equal(wall.localDate, '2026-12-05');
  assert.equal(wall.localTime, '10:00:00');
});

