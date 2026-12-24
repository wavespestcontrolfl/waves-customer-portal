/**
 * A stop shows the pest steps as things to do; protocols.json, the completed-action labels and the customer report keep the
 * finished wording ("Swept eaves, …" is the report's proof of a sweep).
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const protocols = require('../config/protocols.json');
const { INSTRUCTIONS, programToRead, visitToRead } = require('../config/protocol-step-instructions');
const { resolveVisitLines } = require('../services/job-card');

const FINISHED = /^(Treated|Applied|Swept|Placed|Documented|Inspected|Removed|Installed|Sprayed|Checked|Cleared)\b/;
const linesOf = (visit) => [visit.primary, visit.secondary].flatMap((text) => String(text || '').split('\n')).map((l) => l.trim()).filter(Boolean);

test('every reworded line is still a line of the protocol, so an edit there cannot silently drop its instruction', () => {
  const all = new Set(protocols.pest.visits.flatMap(linesOf));
  for (const line of INSTRUCTIONS.keys()) expect(all).toContain(line);
});

test('no protocol step on a stop reads as finished work', () => {
  for (const [key, program] of Object.entries(protocols)) {
    for (const visit of Array.isArray(program?.visits) ? program.visits : []) {
      for (const line of linesOf(visit)) expect([key, INSTRUCTIONS.get(line) || line]).toEqual([key, expect.not.stringMatching(FINISHED)]);
    }
  }
});

test('the amounts and limits of a reworded step are unchanged', () => {
  const facts = (text) => text.match(/\d+(?:-in| ft)?|never for rodents|targeted non-routine bed baiting only|repellent|surfactant/g) || [];
  for (const [line, instruction] of INSTRUCTIONS) expect(facts(instruction)).toEqual(facts(line));
});

test('the stop shows the instruction while the protocol keeps the wording the report reads', async () => {
  const { visit, procedure } = await resolveVisitLines({
    facts: { isLawn: false, serviceType: 'Quarterly Pest Control', serviceCategory: 'pest_control', scheduledDate: '2026-12-23', addons: [] },
    protocols, catalog: [], dbh: () => ({}),
  });
  expect(procedure.steps).toEqual([
    'Treat the exterior perimeter band',
    'Apply repellent solution with surfactant to the perimeter',
    'Apply non-repellent to the foundation (1 ft up + 1 ft out; 1-in pin stream at openings) + crack & crevice',
    'Treat interior cracks & crevices (only if activity is present)',
    'Sweep eaves, window frames, door frames, and lanai',
  ]);
  expect(procedure.conditional[0]).toMatch(/^Apply WDG/);
  expect(visit.primary).toContain('Swept eaves, window frames, door frames, and lanai');
});

test('the office pages read a copy as instructions and never change the shared protocol', () => {
  const before = JSON.stringify(protocols);
  const [visit] = programToRead(protocols.pest).visits;
  expect(visit.primary.split('\n')[0]).toBe('Treat the exterior perimeter band');
  expect(visit.secondary).toContain('Place insect monitoring glue boards');
  expect(visitToRead(null)).toBeNull();
  for (const [key, program] of Object.entries(protocols)) {
    if (key !== 'pest') expect(programToRead(program)).toEqual(program);
  }
  expect(JSON.stringify(protocols)).toBe(before);
});
