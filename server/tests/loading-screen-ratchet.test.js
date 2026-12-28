/**
 * Ratchet for contract rule 28 (docs/design/admin-ui-consistency-contract.md): a staff screen keeps its frame and buttons while
 * it loads. fixtures/loading-screens.json holds how many `if (loading) return <Loading />` each file had on 2026-12-28. A new
 * one fails here, and so does a number left too high after a fix, so the list can only shrink.
 */
const path = require('path');
const { loadingScreenLines, scanLoadingScreens } = require('../../scripts/lib/loading-screen-scan');
const known = require('./fixtures/loading-screens.json');

const inside = (body) => `function Screen({ loading, state }) { ${body} return <main /> }`;

test.each([
  'if (loading) return <p>Loading</p>;',
  'if (loading && !rows.length) { return <p>Loading</p>; }',
  'if (read.loading || read.error) return <p>Loading</p>;',
  "if (state === 'loading') return <><p>Loading</p></>;",
  'if (readLoading) return failed ? <p>Failed</p> : <p>Loading</p>;',
])('sees %s', (body) => { expect(loadingScreenLines(inside(body))).toEqual([1]); });

test.each([
  'if (!loading && !rows.length) return <p>No results</p>;',
  'if (loading) return null;',
  'if (loading) return;',
  'if (uploading) return <p>Sending</p>;',
  "if (state !== 'loading') return <p>Ready</p>;",
  'const row = loading ? <Placeholder /> : <Row />;',
])('leaves %s alone', (body) => { expect(loadingScreenLines(inside(body))).toEqual([]); });

test('no staff screen gains one, and a fixed one leaves the list', () => {
  const found = scanLoadingScreens(path.resolve(__dirname, '../..'));
  const problems = [...new Set([...Object.keys(found), ...Object.keys(known)])].sort().flatMap((file) => {
    const lines = found[file] || [];
    const allowed = known[file] || 0;
    if (lines.length > allowed) return [`${file} (lines ${lines.join(', ')}): ${lines.length}, was ${allowed}. Keep the frame and buttons on screen and give the loading part the size of what replaces it.`];
    if (lines.length < allowed) return [`${file}: now ${lines.length}, listed as ${allowed}. Lower it in server/tests/fixtures/loading-screens.json.`];
    return [];
  });
  expect(problems).toEqual([]);
});
