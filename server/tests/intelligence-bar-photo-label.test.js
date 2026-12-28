/** IB label_visit_photo (GATE_IB_LABEL_PHOTO): its card and its limits. The saved label runs against Postgres in
 * glasses-commands-db.test.js and intelligence-bar-every-button-db.test.js. */
jest.mock('../models/db', () => jest.fn(() => { throw Object.assign(new Error('no database here'), { code: 'NO_DB' }); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const db = require('../models/db');
const { executePhotoLabelTool, cardAloud } = require('../services/intelligence-bar/photo-label-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { plainCard } = require('../services/intelligence-bar/plain-card');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const INPUT = { appointment_id: '11111111-1111-4111-8111-111111111111', label: 'Termite tubes on the garage wall' };
const card = { preview: true, tool: 'label_visit_photo', customer_name: 'Ada Example', service: 'Pest Control', taken_at: '10:04 AM', label: INPUT.label, photo_type: 'progress', replaces: null, kind_changes: false };
const run = (over = {}, context = { isAdmin: true }) => executePhotoLabelTool('label_visit_photo', { ...INPUT, ...over }, context);
beforeEach(() => { Object.assign(process.env, { GATE_IB_PLATFORM: 'true', GATE_IB_LABEL_PHOTO: 'true' }); db.mockClear(); });
afterEach(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_LABEL_PHOTO; });

test('a card on every login, never the owner’s own shortcut, and nothing without the card', async () => {
  expect(registry.actions.get('label_visit_photo')).toMatchObject({ role: 'admin', approval: 'ui_confirm' });
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('label_visit_photo')).toBe(true);
  expect(OwnerDirect.executesWithoutCard('label_visit_photo', INPUT, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await run({ confirmed: true })).toMatchObject({ code: 'approval_required' });
  expect(await run({ confirmed: true }, {})).toMatchObject({ code: 'permission_denied' });
  expect(db).not.toHaveBeenCalled();
});

test('the switch off: not run and not offered', async () => {
  const offered = () => registry.initialTools('schedule', { role: 'admin', context: 'schedule', fullAccess: true }).map(({ name }) => name);
  expect(offered()).toContain('label_visit_photo');
  delete process.env.GATE_IB_LABEL_PHOTO;
  expect(await run()).toMatchObject({ code: 'gate_off' });
  expect(offered()).not.toContain('label_visit_photo');
});

test.each([['no words', { label: ' ' }, 'label_missing'], ['too many words', { label: 'x'.repeat(201) }, 'label_too_long'], ['a gate code', { label: 'The gate code is 4821#' }, 'photo_caption_banned_copy'], ['no visit', { appointment_id: 'x' }, 'invalid_input']])('%s is refused before anything is read', async (_label, over, code) => {
  expect(await run(over)).toMatchObject({ code });
  expect(db).not.toHaveBeenCalled();
});

test('the card says that the customer reads it, on the screen and in the ear, and what it replaces', () => {
  const preview = { ...card, replaces: 'Front walk' };
  const contract = buildContract({ toolName: 'label_visit_photo', params: INPUT, preview });
  const plain = plainCard({ toolName: 'label_visit_photo', params: INPUT, preview, contract });
  expect(plain.lines).toEqual(['Replaces: Front walk', 'The customer reads this on the visit report. Nothing is sent now.']);
  expect(contract.notifies_customer).toBeFalsy();
  expect(plain.aloud).toBe('Label the 10:04 AM photo for Ada Example: Termite tubes on the garage wall. It replaces the label: Front walk. The customer reads it on the report. Press twice to save it.');
  expect(cardAloud(card)).not.toMatch(/replaces|marked/);
});
