#!/usr/bin/env node
/**
 * The one weekly number: how many times Adam had to correct an agent, this week and the week before, by kind, against the goal
 * (owner "Yes." 2027-01-01: "one weekly number", halved in two weeks). It reads the log on public issue #11888 and writes nothing.
 *
 * Usage: node scripts/mistake-score.js
 */
const { execFileSync } = require('child_process');
const { KINDS } = require('./agent-mistake-reminder');

const LOG = 'repos/wavespestcontrolfl/waves-customer-portal/issues/11888/comments';
const FIRST_LOGGED = Date.parse('2026-12-29T05:00:00Z');
const DAY = 86400 * 1000;
// Half of the 136 logged in the seven days to January 1, 2027.
const GOAL = { most: 68, by: 'January 15, 2027' };
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PAGE = 100;

/** The kind of each logged mistake with its time. The issue is public: a stranger's line does not count. */
function mistakesOf(comments) {
  return comments.filter((comment) => TRUSTED.has(comment.author_association)).flatMap(({ body, created_at: at }) => {
    const said = /^\s*Mistake:\s*(.+)/i.exec(body || '')?.[1].trim().toLowerCase();
    return said ? [{ kind: KINDS.find((kind) => said.startsWith(kind)) || 'other', at: Date.parse(at) }] : [];
  });
}

function score(comments, now = Date.now()) {
  const mistakes = mistakesOf(comments);
  const between = (from, to) => mistakes.filter(({ at }) => at > from && at <= to);
  const week = between(now - 7 * DAY, now);
  const before = now - 14 * DAY >= FIRST_LOGGED ? between(now - 14 * DAY, now - 7 * DAY).length : null;
  const kinds = KINDS.map((kind) => ({ kind, count: week.filter((one) => one.kind === kind).length })).filter(({ count }) => count).sort((a, b) => b.count - a.count);
  return { week: week.length, before, kinds };
}

function lines({ week, before, kinds }) {
  return [
    `Adam corrected an agent at least ${week} times in the last 7 days. The goal is ${GOAL.most} or fewer by ${GOAL.by}.`,
    before === null ? 'There is no full week before it to compare with.' : `The 7 days before: at least ${before}.`,
    ...kinds.map(({ kind, count }) => `${count}  ${kind}`),
  ];
}

function readLog() {
  const all = [];
  for (let page = 1; ; page += 1) {
    const rows = JSON.parse(execFileSync('gh', ['api', `${LOG}?per_page=${PAGE}&page=${page}`], { encoding: 'utf8', maxBuffer: 1 << 26 }));
    all.push(...rows);
    if (rows.length < PAGE) return all;
  }
}

if (require.main === module) {
  try {
    console.log(lines(score(readLog())).join('\n'));
  } catch {
    console.error('The log could not be read, so there is no number. Do not guess one.');
    process.exitCode = 1;
  }
}

module.exports = { score, lines };
