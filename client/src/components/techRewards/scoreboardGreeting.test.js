import { describe, expect, it } from 'vitest';
import { scoreboardGreeting } from './PersonalScorecard';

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
