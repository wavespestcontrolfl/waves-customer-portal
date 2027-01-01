const fs = require('fs');
const path = require('path');
const { score, lines } = require('../../scripts/mistake-score');

const NOW = Date.parse('2027-01-20T12:00:00Z');
const said = (body, daysAgo, who = 'OWNER') => ({ body, created_at: new Date(NOW - daysAgo * 86400000).toISOString(), author_association: who });

test('this week and the week before are counted by kind, the most common first', () => {
  const found = score([
    said('Mistake: did not look first\n\n---\n_Generated_', 1), said('mistake: Misheard', 2), said('Mistake: did not look first (chat 63% full)', 6.9),
    said('Mistake: misheard', 7.1), said('Mistake: a kind nobody listed', 3), said('Mistake: misheard', 14.1),
  ], NOW);
  expect(found).toEqual({ week: 4, before: 1, kinds: [{ kind: 'did not look first', count: 2 }, { kind: 'misheard', count: 1 }, { kind: 'other', count: 1 }] });
});

test("a stranger's line, an outdated one and talk about mistakes do not count", () => {
  expect(score([said('Mistake: misheard', 1, 'NONE'), said('Outdated: a doc | Source: x', 1), said('No Mistake: misheard', 1), said(null, 1)], NOW).week).toBe(0);
});

test('a week the log does not fully cover is not compared with', () => {
  const early = score([], Date.parse('2027-01-05T12:00:00Z'));
  expect(early.before).toBeNull();
  expect(lines(early).join(' ')).toContain('no full week before it');
});

test('the number always says "at least" and names the goal', () => {
  expect(lines({ week: 70, before: 136, kinds: [] })).toEqual([
    'Adam corrected an agent at least 70 times in the last 7 days. The goal is 68 or fewer by January 15, 2027.', 'The 7 days before: at least 136.']);
});

test('the Monday job and the weekly fixer both use it', () => {
  for (const job of ['docs-monday-score', 'weekly-ai-mistakes']) {
    expect(fs.readFileSync(path.join(__dirname, `../../docs/claude-jobs/${job}.md`), 'utf8')).toContain('node scripts/mistake-score.js');
  }
});
