/**
 * The Intelligence Bar inventory: the base file plus one small file of new rows
 * per PR in ROWS_DIR, so two PRs that each add rows never edit the same lines.
 */
const fs = require('fs');
const path = require('path');

const BASE = 'docs/intelligence-bar-capabilities.json';
const ROWS_DIR = 'docs/intelligence-bar-capabilities';

function rowFiles(root) {
  const dir = path.join(root, ROWS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => `${ROWS_DIR}/${name}`);
}

function readRows(root, file) {
  const rows = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  if (!Array.isArray(rows) || rows.some(row => !row || !row.id)) throw new Error(`${file}: must be a JSON array of rows, each with an id`);
  return rows;
}

// Repeats inside the base file predate this check and stay as they are; an id
// in a row file may appear nowhere else.
function loadCapabilities(root = path.resolve(__dirname, '../..')) {
  const base = JSON.parse(fs.readFileSync(path.join(root, BASE), 'utf8'));
  const owner = new Map(base.actions.map(row => [row.id, BASE]));
  const actions = [...base.actions];
  for (const file of rowFiles(root)) {
    for (const row of readRows(root, file)) {
      if (owner.has(row.id)) throw new Error(`Intelligence Bar row id ${row.id} is in both ${owner.get(row.id)} and ${file}. Keep one.`);
      owner.set(row.id, file);
      actions.push(row);
    }
  }
  return { ...base, actions };
}

module.exports = { BASE, ROWS_DIR, loadCapabilities };
