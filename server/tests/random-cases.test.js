const { propertyFiles, verdict } = require('../../scripts/random-cases');

const report = (assertionResults, fields = {}) => ({
  numPassedTests: assertionResults.filter((t) => t.status === 'passed').length,
  testResults: [{ name: '/repo/server/tests/a.property.test.js', status: 'passed', message: '', assertionResults, ...fields }],
});
const FILES = ['a.property.test.js'];
const passed = { status: 'passed', fullName: 'a rule', failureMessages: [] };

describe('the weekly run of new random cases', () => {
  test('finds the property tests by the settings they share', () => {
    expect(propertyFiles()).toEqual(expect.arrayContaining(['due-date-from-visit.property.test.js', 'route-feasibility.property.test.js']));
  });

  test('says nothing when every rule held', () => {
    expect(verdict(report([passed]), FILES, 5)).toEqual({ code: 0, text: '' });
  });

  test('a broken rule is reported with its seed, its smallest case and the command that repeats it', () => {
    const why = 'Error: Property failed after 9 tests\n{ seed: 77, path: "8:0", endOnFailure: true }\nCounterexample: ["lawn"]\n    at check (x.js:1:1)';
    const { code, text } = verdict(report([passed, { status: 'failed', fullName: 'the other rule', failureMessages: [why] }]), FILES, 77);
    expect(code).toBe(1);
    expect(text).toContain('a.property.test.js: the other rule');
    expect(text).toContain('seed: 77');
    expect(text).toContain('Counterexample: ["lawn"]');
    expect(text).toContain('node scripts/random-cases.js 77');
    expect(text).not.toContain('x.js:1:1');
  });

  test('a file that could not load is reported, not passed over', () => {
    const { code, text } = verdict(report([], { status: 'failed', message: 'Cannot find module' }), FILES, 5);
    expect(code).toBe(1);
    expect(text).toContain('Cannot find module');
  });

  test('Jest failing with every test passed is not a clean week, and says why', () => {
    const { code, text } = verdict(report([passed]), FILES, 5, { status: 1, output: 'Cannot log after tests are done.' });
    expect(code).toBe(2);
    expect(text).toContain('Cannot log after tests are done.');
    expect(verdict(report([passed]), FILES, 5, { status: null, output: '' }).code).toBe(2);
  });

  test('a run that proves nothing is never a clean week', () => {
    expect(verdict(null, FILES, 5).code).toBe(2);
    expect(verdict(report([passed]), [], 5).code).toBe(2);
    expect(verdict(report([passed]), [...FILES, 'b.property.test.js'], 5).code).toBe(2);
    expect(verdict(report([{ status: 'pending', fullName: 'skipped', failureMessages: [] }]), FILES, 5).code).toBe(2);
  });
});
