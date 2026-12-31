// Owner 2026-12-26: Waves AI answers from the staff documents, for each person only from the ones they can open.
// Real PostgreSQL and the real staff-document service, in a transaction that is rolled back.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const documents = require('../services/staff-documents');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TECH = { techId: randomUUID(), techName: 'Pat', techRole: 'technician' };
const ADMIN = { id: randomUUID(), role: 'admin' };
const at = (seconds) => new Date(Date.now() + seconds * 1000);
const gateBefore = process.env.GATE_CONTROLLED_STAFF_DOCUMENTS;

(SKIP ? describe.skip : describe)('search_staff_documents', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    process.env.GATE_CONTROLLED_STAFF_DOCUMENTS = 'true';
    trx = await knex.transaction();
    db.connection = trx;
    await trx('technicians').insert({ id: ADMIN.id, name: 'Zz Admin', email: `${ADMIN.id}@example.invalid`, role: 'admin', employment_status: 'active', active: true });
  });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => {
    await knex?.destroy();
    if (gateBefore === undefined) delete process.env.GATE_CONTROLLED_STAFF_DOCUMENTS;
    else process.env.GATE_CONTROLLED_STAFF_DOCUMENTS = gateBefore;
  });

  const source = (title, body) => ({ title, body, metadata: { owner_role: 'Office Manager', review_on: at(30 * 86400).toISOString().slice(0, 10), citations: [], fields: [] } });
  async function draft(title, body, more = {}) {
    return documents.saveDraft({ key: `zz-${randomUUID().slice(0, 8)}`, kind: 'policy', access: 'staff', source: source(title, body), ...more }, ADMIN);
  }
  async function issue({ document, version }, when = at(-60)) {
    const { preview_hash } = await documents.preview(document.id, version.id, when, ADMIN);
    await documents.publish(document.id, version.id, when, preview_hash, ADMIN);
    return document;
  }
  const ask = (input, context = TECH) => executeTechTool('search_staff_documents', { query: 'quibblefrost', ...input }, context);

  test('the section that answers comes first, with its document named', async () => {
    await issue(await draft('Zz Spill Steps', '## Before you start {#before}\nCheck the quibblefrost truck.\n\n## Quibblefrost spill {#spill}\nStop the leak, then call the office.', { kind: 'procedure' }));
    const { results } = await ask({ query: 'What do I do after a quibblefrost spill?' });
    expect(results[0]).toMatchObject({ document: 'Zz Spill Steps', kind: 'procedure', section: 'Quibblefrost spill', text: 'Stop the leak, then call the office.' });
  });

  test('a technician never gets an office document, a draft, an old version or one not in force yet', async () => {
    await issue(await draft('Zz Office Only', '## Pay {#pay}\nquibblefrost office', { access: 'admin' }));
    await draft('Zz Draft', '## Draft {#draft}\nquibblefrost draft');
    await issue(await draft('Zz Later', '## Later {#later}\nquibblefrost later'), at(3600));
    const current = await draft('Zz Current', '## Rule {#rule}\nquibblefrost old rule');
    await issue(current, at(-120));
    const next = await documents.saveDraft({ id: current.document.id, base_version_id: current.version.id, source: source('Zz Current', '## Rule {#rule}\nquibblefrost new rule') }, ADMIN);
    await issue(next, at(-60));
    await documents.saveDraft({ id: current.document.id, base_version_id: next.version.id, source: source('Zz Current', '## Rule {#rule}\nquibblefrost unissued rule') }, ADMIN);

    expect((await ask()).results.map(({ text }) => text)).toEqual(['quibblefrost new rule']);
    expect(JSON.stringify(await ask({ document: 'Zz Office Only' }))).not.toMatch(/quibblefrost office/);
    expect((await ask()).documents).not.toContain('Zz Office Only');
    // A login with no role reads as a technician; an admin reads the office's too, still nothing unissued.
    expect((await ask({}, { techId: TECH.techId })).results).toHaveLength(1);
    expect((await ask({}, {})).results.map(({ text }) => text).sort()).toEqual(['quibblefrost new rule', 'quibblefrost office']);
  });

  test('other words than the document uses: the section titles come back, and the document can be read whole', async () => {
    await issue(await draft('Zz Vehicles', '## Overnight parking {#park}\nThe van stays at the shop.\n\n## Fuel card {#fuel}\nKeep each receipt.'));
    const { results, documents: titles } = await ask();
    expect(results).toEqual([]);
    expect(titles).toContainEqual({ document: 'Zz Vehicles', sections: ['Overnight parking', 'Fuel card'] });
    expect((await ask({ document: 'zz vehicles' })).text).toBe('Overnight parking\nThe van stays at the shop.\n\nFuel card\nKeep each receipt.');
  });

  test('switched off with the Staff documents page', async () => {
    await issue(await draft('Zz Current', '## Rule {#rule}\nquibblefrost'));
    process.env.GATE_CONTROLLED_STAFF_DOCUMENTS = 'false';
    expect(await ask()).toEqual({ error: 'Staff documents are turned off.' });
  });
});
