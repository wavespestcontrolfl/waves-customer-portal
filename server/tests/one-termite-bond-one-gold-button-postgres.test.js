// Owner 2026-12-26: one termite bond (20261226040000) and one gold button per email (20261226040100), run against the
// migrated PostgreSQL database in a transaction that is rolled back (skips without DATABASE_URL; CI runs it).
// Also the confirmation email's approved wording on the live copy (20261226233500).
const SKIP = !process.env.DATABASE_URL;

const knexLib = require('knex');
const documents = require('../models/migrations/20261226040000_one_termite_bond_and_pest_agreement_price_line');
const buttons = require('../models/migrations/20261226040100_one_gold_button_per_email');
const confirmation = require('../models/migrations/20261226233500_confirmation_email_layout_on_live');

const { BOND_KEY, FORMER_REPAIR_BOND_KEY, PEST_KEY, EXISTING_DAMAGE, SWAPS } = documents._copy;
const { BUTTONS, oneGoldButton } = buttons._copy;

describe('one gold button (pure)', () => {
  const paragraph = { type: 'paragraph', content: 'Office wording.' };
  const cta = (url_variable, label) => ({ type: 'cta', label, url_variable });

  test('a reminder leads with the visit and links the reschedule; the rest of the text is untouched', () => {
    const blocks = [paragraph, cta('reschedule_url', 'Reschedule appointment'), cta('customer_portal_url', 'View appointment'), paragraph];
    expect(oneGoldButton('appointment.reminder_24h', blocks)).toEqual([
      paragraph,
      cta('customer_portal_url', 'View appointment'),
      { ...cta('reschedule_url', 'Need another time? Reschedule'), variant: 'link' },
      paragraph,
    ]);
  });

  test('an email whose buttons were edited, or already changed, is not touched', () => {
    expect(oneGoldButton('appointment.no_show', [cta('rebook_url', 'Pick a new time')])).toBeNull();
    const done = oneGoldButton('appointment.no_show', [cta('rebook_url', 'Pick a new time'), cta('customer_portal_url', 'View my account')]);
    expect(oneGoldButton('appointment.no_show', done)).toBeNull();
  });
});

(SKIP ? describe.skip : describe)('against PostgreSQL', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = knexLib({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => knex.destroy());
  beforeEach(async () => { trx = await knex.transaction(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  const live = async (table, key) => {
    const template = await trx(`${table}s`).where({ template_key: key }).first();
    return { template, version: await trx(`${table}_versions`).where({ id: template.active_version_id }).first() };
  };
  const setBody = async (key, change) => {
    const { version } = await live('document_template', key);
    await trx('document_template_versions').where({ id: version.id }).update({ body: change(version.body) });
  };
  // The database is already migrated, so put the wording back first.
  const asBefore = async () => {
    // 20261231150000 put the repair bond over the wording this one left.
    const bond = await trx('document_templates').where({ template_key: BOND_KEY }).first();
    const left = await trx('document_template_versions').where({ template_id: bond.id }).whereRaw('position(? in body) > 0', [SWAPS[0].to]).orderBy('version_number', 'desc').first();
    await trx('document_templates').where({ id: bond.id }).update({ active_version_id: left.id });
    for (const { key, from, to } of SWAPS) await setBody(key, (body) => body.replace(to, from));
    await trx('document_templates').where({ template_key: FORMER_REPAIR_BOND_KEY }).update({ status: 'active' });
  };

  test('the kept bond gains the existing-damage exclusion, the former repair bond is archived, the pest line drops pricing', async () => {
    await asBefore();
    const before = await live('document_template', BOND_KEY);
    const { max } = await trx('document_template_versions').where({ template_id: before.template.id }).max('version_number as max').first();
    await documents.up(trx);
    const bond = await live('document_template', BOND_KEY);
    expect(bond.version.version_number).toBe(Number(max) + 1);
    expect(bond.version.body).toContain(`(a) ${EXISTING_DAMAGE}; (b) drywood termites`);
    expect(bond.version.body).toContain('; (h) failure to pay the quarterly charges');
    expect(bond.version.body.replace(SWAPS[0].to, SWAPS[0].from)).toBe(before.version.body);
    expect(bond.template.status).toBe('active');
    expect((await live('document_template', FORMER_REPAIR_BOND_KEY)).template.status).toBe('archived');
    const pest = (await live('document_template', PEST_KEY)).version.body;
    expect(pest).toContain('Service frequency, target pests, and access notes should be confirmed before work begins.');

    await documents.up(trx);
    expect((await live('document_template', BOND_KEY)).version.id).toBe(bond.version.id);
  });

  test('when the office edited the exclusions, both bonds stay as they are', async () => {
    await asBefore();
    await setBody(BOND_KEY, (body) => body.replace('drywood termites or pests', 'drywood termites, ants or pests'));
    const before = await live('document_template', BOND_KEY);
    await documents.up(trx);
    expect((await live('document_template', BOND_KEY)).version.id).toBe(before.version.id);
    expect((await live('document_template', FORMER_REPAIR_BOND_KEY)).template.status).toBe('active');
  });

  test('each email ends up with one gold button and one link, and down() puts the old version back', async () => {
    const gold = (blocks) => blocks.filter((b) => b.type === 'cta' && b.variant !== 'link').map((b) => b.url_variable);
    await buttons.down(trx);
    for (const key of Object.keys(BUTTONS)) expect(gold((await live('email_template', key)).version.blocks)).toHaveLength(2);
    await buttons.up(trx);
    for (const [key, plan] of Object.entries(BUTTONS)) {
      const { version } = await live('email_template', key);
      expect(gold(version.blocks)).toEqual([plan.gold]);
      expect(version.blocks.filter((b) => b.variant === 'link').map((b) => b.url_variable)).toContain(plan.link);
    }
  });

  test('the confirmation email gets its approved wording on the live copy, once, and an edited one is left and named', async () => {
    const { KEY, BLOCKS } = confirmation._copy;
    const { version } = await live('email_template', KEY);
    expect(version.blocks).toEqual(BLOCKS);
    const row = (label, value) => ({ label, value });
    const onLive = [
      { type: 'paragraph', content: 'Hi {{first_name}},' },
      { type: 'paragraph', content: 'Your {{service_type}} appointment with Waves is confirmed.' },
      { type: 'details', rows: [row('Service', '{{service_type}}'), row('Day', '{{appointment_day}}'), row('Date', '{{appointment_date}}'), row('Scheduled start', '{{appointment_time}}'), row('Property', '{{property_label}}')] },
      { type: 'paragraph', content: 'Your technician will arrive within a two-hour window of the scheduled start time.' },
      { type: 'cta', label: 'View appointment', url_variable: 'customer_portal_url' },
      { type: 'cta', label: 'Need another time? Reschedule', variant: 'link', url_variable: 'reschedule_url' },
      { type: 'small_note', content: 'Need to reschedule or have a question? Reply to this email or contact Waves and we will help.' },
      { type: 'signature', content: 'Thank you,\nThe Waves Team' },
    ];

    await trx('email_template_versions').where({ id: version.id }).update({ blocks: JSON.stringify(onLive) });
    await confirmation.up(trx);
    const after = (await live('email_template', KEY)).version;
    expect(after.blocks).toEqual(BLOCKS);
    expect(after).toMatchObject({ version_number: version.version_number + 1, status: 'active', subject: version.subject });
    await confirmation.up(trx);
    expect((await live('email_template', KEY)).version.id).toBe(after.id);
    expect(console.warn).not.toHaveBeenCalled();

    const edited = onLive.slice(0, -2);
    await trx('email_template_versions').where({ id: after.id }).update({ blocks: JSON.stringify(edited) });
    await confirmation.up(trx);
    expect((await live('email_template', KEY)).version).toMatchObject({ id: after.id, blocks: edited });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('left alone'));
  });
});
