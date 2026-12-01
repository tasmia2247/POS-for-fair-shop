/**
 * The application clock. Every "what is today?" decision goes through `now()` so that it
 * comes from one place — the real server time. Automated tests (NODE_ENV=test only) may
 * move the clock to prove that days roll over; nothing else can.
 */
let testClock: (() => Date) | null = null;
export const now = (): Date => (testClock ? testClock() : new Date());
export function setClockForTests(clock: (() => Date) | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('The clock can only be moved by automated tests');
  testClock = clock;
}

const parts = (timezone: string, at: Date, withTime: boolean) => {
  const list = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const } : {}),
  }).formatToParts(at);
  return (t: string) => list.find((p) => p.type === t)!.value;
};

/** Calendar date (YYYY-MM-DD) of `at` in the given IANA timezone — the branch business date. */
export function businessDateIn(timezone: string, at: Date = now()): string {
  const get = parts(timezone, at, false);
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** `YYYY-MM-DD HH:mm` of an instant in the given timezone (exports and printed reports). */
export function dateTimeIn(timezone: string, at: Date = now()): string {
  const get = parts(timezone, at, true);
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

export const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
