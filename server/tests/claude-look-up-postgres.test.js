'use strict';
/** One search for a Claude chat (services/claude-look-up.js). Real Postgres, real look-up registry. Needs DATABASE_URL. Made-up records only. */
const { randomUUID } = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const QUESTIONS = require('./fixtures/owner-questions.json');
const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('one search for a Claude chat', () => {
  const kept = { ...process.env };
  const tag = randomUUID().slice(0, 8);
  let db; let tools; let registry;
  const run = (name, input = {}, actor = { areasOff: [] }) => tools.find((tool) => tool.name === name).run(actor, input);
  const named = async (question, actor) => (await run('look_up', { question }, actor)).look_ups.map(({ tool }) => tool);
  const equipment = (name) => registry.execute('get_equipment', { name }, { role: 'admin', context: 'platform', actionContext: { isAdmin: true, fullAccess: true } });

  beforeAll(async () => {
    Object.assign(process.env, { GATE_IB_PLATFORM: 'true', GATE_IB_GENERAL_READ: 'true' });
    db = require('../models/db');
    registry = require('../services/intelligence-bar/action-registry');
    tools = require('../services/claude-look-up').TOOLS;
    await db('equipment').insert([
      { name: `Hauler ${tag}`, category: 'vehicle', status: 'active', notes: `Identification VINX${tag}`, specs: JSON.stringify({ gas_tank_gal: 25 }) },
      { name: `Duster ${tag}`, category: 'tool', status: 'active' },
      { name: `Advance tool ${tag}`, category: 'tool', status: 'active' },
    ]);
  }, 60000);
  afterAll(async () => {
    await db('equipment').where('name', 'like', `%${tag}`).del();
    await db('tool_health_events').where({ source: 'claude-proof' }).whereRaw('metadata::text like ?', [`%${tag}%`]).del();
    await db('agent_gap_reports').where('summary', 'like', `%${tag}%`).del();
    process.env = kept;
    await db.destroy();
  });

  test('every question Adam asks leads to a look-up that holds the answer', async () => {
    const missed = [];
    for (const [question, ...holds] of QUESTIONS) if (!(await named(question)).some((tool) => holds.includes(tool))) missed.push(question);
    expect(QUESTIONS).toHaveLength(50);
    expect(missed).toEqual([]);
  });

  test('a look-up of an area that is off is not named', async () => {
    const question = 'how much money is in the bank';
    expect(await named(question)).toContain('get_bank_accounts');
    expect(await named(question, { areasOff: ['bank'] })).not.toContain('get_bank_accounts');
  });

  test('a truck is found by "van", and a fact in its details by its own word', async () => {
    expect((await equipment(`van ${tag}`)).equipment).toMatchObject({ name: `Hauler ${tag}`, specs: { gas_tank_gal: 25 } });
    expect((await equipment(`vinx${tag}`)).equipment.name).toBe(`Hauler ${tag}`);
    expect((await equipment(`gas tank ${tag}`)).equipment.name).toBe(`Hauler ${tag}`);
    expect((await equipment(`Duster ${tag}`)).equipment.name).toBe(`Duster ${tag}`);
  });

  test('a fact the portal does not hold is saved once, without a bell', async () => {
    const fact = { fact: `gas tank size of van ${tag}`, looked_in: 'get_equipment' };
    expect(await run('report_missing_fact', fact)).toMatchObject({ saved: true, times_seen: 1 });
    expect(await run('report_missing_fact', fact)).toMatchObject({ saved: true, times_seen: 2 });
    const { listRecentGaps } = require('../services/agent-gap-reports');
    expect(await listRecentGaps({ days: 1 })).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'claude', summary: fact.fact })]));
    const listed = async (source) => (await registry.execute('list_gap_reports', { days: 1, source }, { role: 'admin', context: 'platform', actionContext: { isAdmin: true, fullAccess: true } })).groups.flatMap(({ gaps }) => gaps.map(({ wanted }) => wanted));
    expect(await listed('claude')).toContain(fact.fact);
    expect(await listed('tech-bar')).not.toContain(fact.fact);
    expect(await db('notifications').where('title', 'like', 'Gap #%').whereRaw('metadata::text like ?', ['%"source":"claude"%'])).toEqual([]);
  });

  test('"van" finds the van, not a tool with those letters inside its name; letters inside a word still find a tool nothing else matches', async () => {
    expect(await equipment(`van ${tag}`)).toMatchObject({ equipment: { name: `Hauler ${tag}`, specs: { gas_tank_gal: 25 } } });
    expect(await equipment(`.* ${tag}`)).toMatchObject({ count: 0 });
    expect(await equipment(`dvanc ${tag}`)).toMatchObject({ equipment: { name: `Advance tool ${tag}` } });
  });

  test('an answer\'s counts are kept and added up', async () => {
    const before = await run('proof_count');
    await run('proof_count', { counts: { figures: 4, unproven: 1, guesses: 2 }, quotes: [`I think so ${tag}`] });
    let after = before;
    for (let tries = 0; tries < 40 && after.answers === before.answers; tries += 1) { await new Promise((next) => { setTimeout(next, 50); }); after = await run('proof_count'); }
    expect(after).toMatchObject({ answers: before.answers + 1, figures: before.figures + 4, unproven: before.unproven + 1, guesses: before.guesses + 2 });
    expect(after.not_proven[0].quotes).toEqual([`I think so ${tag}`]);
  });
});
