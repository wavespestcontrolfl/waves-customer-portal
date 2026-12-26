// 20261226030000: every new layout sends with the data its senders already pass, and an email the office edited keeps its text.
const migration = require('../models/migrations/20261226030000_customer_email_plain_layouts');

const { LAYOUTS, FINGERPRINTS, LINE_FINGERPRINTS, fingerprint, sweepBlocks, nextVersion, words } = migration._copy;
const blocksOf = (key) => (typeof LAYOUTS[key] === 'function' ? LAYOUTS[key]([]).blocks : LAYOUTS[key].blocks);
const textOf = (key) => JSON.stringify(blocksOf(key));
const keys = Object.keys(LAYOUTS);

test('every layout is tied to the wording it replaces', () => {
  expect(Object.keys(FINGERPRINTS).sort()).toEqual([...keys].sort());
});

test.each(keys)('%s ends with the one sign-off and has no capital-letter button', (key) => {
  const blocks = blocksOf(key);
  expect(blocks.at(-1)).toEqual({ type: 'signature', content: 'Thank you,\nThe Waves Team' });
  expect(blocks.filter((b) => b.type === 'signature')).toHaveLength(1);
  for (const cta of blocks.filter((b) => b.type === 'cta')) expect(cta.label).not.toBe(cta.label.toUpperCase());
});

test.each(keys.filter((k) => /late_payment|followup/.test(k)))('%s puts the payment button before the warning', (key) => {
  const blocks = blocksOf(key);
  const pay = blocks.findIndex((b) => b.type === 'cta' && b.url_variable === 'pay_url');
  const warning = blocks.findIndex((b) => /paused|collections/.test(b.content || ''));
  expect(pay).toBeGreaterThan(0);
  if (warning >= 0) expect(warning).toBeGreaterThan(pay);
});

test.each([
  ['billing_late_payment_30_day', /service may be paused/], ['billing_late_payment_60_day', /service may be paused/], ['billing_late_payment_90_day', /sent to collections/],
  ['invoice.followup_30_day', /may be paused/], ['invoice.followup_60_day', /may be paused/], ['invoice.followup_90_day', /sent to collections/],
  ['invoice.followup_combined_90_day', /sent to collections/],
])('%s still states what happens if it goes unpaid', (key, warning) => {
  expect(textOf(key)).toMatch(warning);
});

test('reminders keep the card policy, the lawn prep line and both buttons', () => {
  const text = textOf('appointment.reminder_24h');
  for (const part of ['{{card_hold_policy_note}}', '{{lawn_prep_line}}', 'reschedule_url', 'customer_portal_url']) expect(text).toContain(part);
});

test('an email the office edited gets the shared words and nothing else', () => {
  const prior = {
    subject: 'Your visit is cancelled', preview_text: null,
    blocks: [
      { type: 'paragraph', content: 'Hello {{first_name}}, our own words, autopay stays on.' },
      { type: 'signature', content: '— The Waves Team' },
      { type: 'cta', label: 'Pay invoice', url_variable: 'autopay_url' },
    ],
  };
  const next = nextVersion('billing_late_payment_30_day', prior);
  expect(next.laidOut).toBe(false);
  expect(next.subject).toBe('Your visit is canceled');
  expect(next.blocks).toEqual([
    { type: 'paragraph', content: 'Hi {{first_name}}, our own words, Auto Pay stays on.' },
    { type: 'cta', label: 'Pay invoice', url_variable: 'autopay_url' },
    { type: 'signature', content: 'Thank you,\nThe Waves Team' },
  ]);
});

test('every layout that changes the subject or preview is tied to the lines it replaces', () => {
  const changes = keys.filter((key) => { const made = typeof LAYOUTS[key] === 'function' ? LAYOUTS[key]([]) : LAYOUTS[key]; return made.subject || made.preview; });
  expect(Object.keys(LINE_FINGERPRINTS).sort()).toEqual(changes.sort());
});

test.each([
  ['subject', { subject: 'Our own subject', preview_text: 'Your Waves service appointment is cancelled.' }, { subject: 'Our own subject', preview_text: 'Your Waves service appointment is canceled.' }],
  ['preview', { subject: 'Your Waves appointment is cancelled', preview_text: 'Our own preview' }, { subject: 'Your Waves appointment is canceled', preview_text: 'Our own preview' }],
])('an office-edited %s is kept when the blocks are still ours', (_name, lines, expected) => {
  const key = 'appointment.cancelled';
  const blocks = [{ type: 'paragraph', content: 'shipped' }];
  const shipped = FINGERPRINTS[key];
  FINGERPRINTS[key] = fingerprint(blocks);
  try {
    expect(nextVersion(key, { ...lines, blocks })).toMatchObject({ ...expected, laidOut: true });
  } finally { FINGERPRINTS[key] = shipped; }
});

test('shared words never touch a variable name', () => {
  expect(words('{{autopay_enabled_date}} and {{ autopay_removed_note }}')).toBe('{{autopay_enabled_date}} and {{ autopay_removed_note }}');
});

test('a prep guide keeps its order, because its web page uses the same blocks', () => {
  const blocks = [{ type: 'signature', content: 'x' }, { type: 'paragraph', content: 'After.' }];
  expect(sweepBlocks(blocks, 'prep.flea').map((b) => b.type)).toEqual(['signature', 'paragraph']);
});

test('the fingerprint ignores key order, which jsonb does not keep', () => {
  expect(fingerprint([{ type: 'cta', label: 'A' }])).toBe(fingerprint([{ label: 'A', type: 'cta' }]));
});
