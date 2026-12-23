import { expect, it } from 'vitest';

// A Mac reads ScheduleTotals.jsx and scheduleTotals.js as one name, so an import without its ending got the wrong file
// there and the Schedule page crashed, while GitHub (Linux) passed.
it('no two modules have names that differ only in capitals', () => {
  const seen = new Map();
  const clashes = [];
  for (const file of Object.keys(import.meta.glob('./**/*.{js,jsx,mjs,ts,tsx}'))) {
    const name = file.replace(/\.[^.]+$/, '');
    const other = seen.get(name.toLowerCase());
    if (other && other !== name) clashes.push([other, name]);
    seen.set(name.toLowerCase(), name);
  }
  expect(seen.size).toBeGreaterThan(500);
  expect(clashes).toEqual([]);
});
