import { afterEach, describe, expect, it, vi } from 'vitest';
import { scoreboardGreeting, pauseLine, scoreText } from './words';

describe('scoreboardGreeting', () => {
  it.each([
    ['Matt Example', '2026-12-21T12:00:00Z', 'Good morning, Matt'],
    ['Matt Example', '2026-12-21T04:59:00Z', 'Good evening, Matt'],
    ['Matt Example', '2026-12-21T05:00:00Z', 'Good morning, Matt'],
    ['Matt Example', '2026-12-21T17:00:00Z', 'Good afternoon, Matt'],
    ['Matt Example', '2026-12-21T22:00:00Z', 'Good evening, Matt'],
    ['  ', '2026-12-21T12:00:00Z', 'Good morning'],
    ['tech@example.com', '2026-12-21T12:00:00Z', 'Good morning'],
  ])('%s at %s reads %s', (name, at, words) => {
    expect(scoreboardGreeting(name, new Date(at))).toBe(words);
  });
});

describe('scoreText', () => {
  it.each([[89.96, '89.9'], [79.95, '79.9'], [90, '90'], [82.54, '82.5'], [64.1, '64.1'], [100, '100'], [0, '0']])('%s reads %s', (score, words) => {
    expect(scoreText(score)).toBe(words);
  });
});

describe('pauseLine', () => {
  afterEach(() => vi.useRealTimers());
  it.each([
    [{ kind: 'job', since: '2027-07-20T13:12:00Z' }, /a job timer has been open since 9:12\sAM\. End it when the job is done\.$/],
    [{ kind: 'break', since: '2027-07-18T17:05:00Z' }, /a break has been open since Jul 18, 1:05\sPM\./],
    [{ kind: 'stop' }, /one of your stops is marked en route or on site/],
    [{ kind: 'driving' }, /your status shows you driving/],
    [{ kind: 'truck' }, /your truck was moving/],
    [null, /^Scoreboard paused\. Check back when parked and between visits or after your shift\.$/],
  ])('%j says what paused the board', (reason, words) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-07-20T16:00:00Z') });
    expect(pauseLine(reason)).toMatch(words);
  });
});
