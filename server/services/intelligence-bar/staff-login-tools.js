/**
 * Intelligence Bar — staff logins
 * server/services/intelligence-bar/staff-login-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to staff logins, owner login only). staff_login adds a technician, changes the email
 * someone signs in with, or turns a login off or back on, by running the Staff page's own handlers in process
 * (admin-timetracking.js _handlers).
 *
 * Always a confirm card, owner login only, never owner-direct, platform path only, dark behind GATE_IB_STAFF_LOGINS.
 * An email address decides who can sign in, so it is typed, never spoken: it must stand, letter for letter, in the typed
 * message that asks for the change. Neither a misheard address nor one the model found somewhere else can reach a card.
 * The owner's own login, office access, pay, Social Security numbers, PINs and Google sign-in stay on the Staff page.
 *
 *   unconfirmed -> a PREVIEW: nothing is changed. `_version` pins the person, their login and the change.
 *   confirmed   -> runs the handler once. Under the handler's own locks, before it writes, the preview is derived again
 *                  and any drift refuses with preview_changed.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString } = require('../../utils/datetime-et');
const employmentPeriods = require('../technician-employment-periods');
const { canonicalStaffEmail, findStaffByLoginEmail } = require('../../utils/staff-identity');
const { isFullAccessEmail } = require('./ib-access');
const { UUID_RE } = require('./task-context');

// Someone being added: no row yet.
const NEW_PERSON = { id: null, email: null, role: 'technician', employment_status: 'new', auth_token_version: 0 };
const ACTIONS = ['add', 'change_email', 'turn_off', 'turn_on'];
const STATUS_WORDS = { active: 'on', inactive: 'off', prospective: 'not hired yet' };

const STAFF_LOGIN_TOOLS = [
  {
    name: 'staff_login',
    description: `Change ONE staff login: add a technician, change the email someone signs in with, turn a login off, or turn it back on. The first call changes nothing; the operator approves on the confirmation card. Owner login only.
For someone already on staff pass person (their name as said) or staff_id. If it answers with a list, ask which one; never pick.
email: only for add and change_email, and only an address the operator TYPED in this message. If it was spoken, or came in an earlier message, ask them to type the request again with the address in it. Never spell, guess, complete or look up an address.
It cannot make someone an office admin or change pay, a PIN, a Google sign-in or the owner's own login: those are on the Staff page.
Use for: "turn off Dana's login", "turn Sam's login back on", "add a technician Sam Reyes sam@example.com".`,
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        person: { type: 'string', maxLength: 100, description: 'The name of someone already on staff, as the operator said it' },
        staff_id: { type: 'string', format: 'uuid', description: 'From the list this returns' },
        new_name: { type: 'string', maxLength: 100, description: 'For add: the full name of the new technician' },
        email: { type: 'string', maxLength: 150, description: 'For add and change_email: exactly as the operator typed it in this message' },
      },
      required: ['action'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const page = () => require('../../routes/admin-timetracking');
const statusOf = (row) => row.employment_status || (row.active ? 'active' : 'inactive');
const squash = (name) => String(name || '').trim().replace(/\s+/g, ' ');
const listed = (row) => ({ staff_id: row.id, name: row.name, login: STATUS_WORDS[statusOf(row)] || statusOf(row), role: row.role });

// The words the operator typed, address by address. The route sends '' for a spoken request.
const typedAddresses = (text) => String(text || '').toLowerCase().split(/[\s,;:<>()"“”]+/).map((word) => word.replace(/[.!?']+$/, ''));

// Checked when the card is made. The card's own re-check at Confirm (the only call with confirmed === false) has no message.
function emailRefusal(email, context) {
  if (!email) return refusal('Ask the operator to type the full email address.', 'email_required');
  if (context.confirmed !== undefined || typedAddresses(context.typedText).includes(email)) return null;
  return refusal('An email that lets someone sign in has to be typed, not spoken. Ask the operator to type the request with the full address in it.', 'email_not_typed');
}

async function readEmail(input, context, excludeId) {
  const email = canonicalStaffEmail(input.email);
  const refused = emailRefusal(email, context);
  if (refused) return refused;
  if (isFullAccessEmail(email)) return refusal('That is an owner address. The owner login is changed on the Staff page.', 'owner_login');
  if (await findStaffByLoginEmail(context.conn, email, excludeId)) return refusal('Another staff member already uses that address.', 'email_in_use');
  return { email };
}

async function findPerson(input, conn) {
  const staff = await conn('technicians').whereIn('role', ['admin', 'technician']).orderBy('name');
  if (input.staff_id) return staff.find((row) => row.id === String(input.staff_id).toLowerCase()) || refusal('That staff member was not found.', 'not_found');
  const said = squash(input.person).toLowerCase();
  if (!said) return refusal('Who is it for? Pass person or staff_id.', 'choose_person', { staff: staff.map(listed) });
  const full = staff.filter((row) => squash(row.name).toLowerCase() === said);
  const found = full.length ? full : staff.filter((row) => squash(row.name).toLowerCase().split(' ').includes(said));
  if (found.length === 1) return found[0];
  return refusal(found.length ? 'More than one person matches. Ask which one, then pass staff_id.' : 'No one on staff has that name. Ask which of these they mean.', 'choose_person', { staff: (found.length ? found : staff).map(listed) });
}

async function planAdd(input, context) {
  const name = squash(input.new_name);
  if (!name.includes(' ')) return refusal('Ask for the first and last name of the new technician.', 'name_required');
  const same = await context.conn('technicians').whereRaw("LOWER(REGEXP_REPLACE(TRIM(name), '\\s+', ' ', 'g')) = ?", [name.toLowerCase()]).first();
  if (same) return refusal(`${same.name} is already on staff, and their login is ${STATUS_WORDS[statusOf(same)]}. Change that one, or add a second person with the same name on the Staff page.`, 'already_on_staff');
  const read = await readEmail(input, context);
  return read.error ? read : { name, email: read.email, before: NEW_PERSON, effects: [
    'They are added as a technician, not an office admin',
    `Records ${etDateString(new Date())} as the start of their employment`,
    'Nothing is sent to them. They choose a password with Forgot password on the sign-in page, using this address',
    'They can’t be put on the schedule until you turn that on on the Staff page',
  ] };
}

async function planEmail(input, context, person) {
  const read = await readEmail(input, context, person.id);
  if (read.error) return read;
  if (read.email === canonicalStaffEmail(person.email)) return refusal(`${person.name} already signs in with that address.`, 'no_change');
  return { email: read.email, effects: [
    'They are signed out everywhere',
    person.password_hash ? 'Their password stays the same' : 'They have no password yet: they choose one with Forgot password, using the new address',
    'Password resets go to the new address. Nothing is sent to them now',
    person.google_email && `They can still sign in with Google as ${person.google_email}`,
  ] };
}

// The dates the Staff page's own payroll step will record for this change.
const employmentAfter = (conn, person, nextStatus) => employmentPeriods.previewEmploymentPeriods(conn, {
  technicianId: person.id, previousStatus: statusOf(person), nextStatus, hireDate: person.hire_date, createdAt: person.created_at,
  paidWeekMinimumLastDay: person.paid_week_minimum_last_day, currentEmploymentEndedOn: person.employment_ended_on,
});

async function planOff(_input, context, person) {
  if (statusOf(person) === 'inactive') return refusal(`${person.name}’s login is already off.`, 'no_change');
  const { deactivationBlocker, listFutureAssignedVisits } = page()._staffLogin;
  const blocker = await deactivationBlocker(context.conn, person, context.technicianId);
  if (blocker) return refusal(`${blocker}.`, 'cannot_turn_off');
  if (await context.conn('time_entries').where({ technician_id: person.id, status: 'active' }).first('id')) return refusal(`${person.name} is clocked in. Close their time entry first.`, 'clocked_in');
  const visits = await listFutureAssignedVisits(context.conn, person.id);
  const employment = await employmentAfter(context.conn, person, 'inactive');
  return { visits: visits.map((row) => row.id), effects: [
    'They are signed out everywhere and can’t sign in',
    employment.cancelledUnstarted ? 'Cancels their start date, which has not come yet' : `Records ${employment.employmentEndedOn} as their last day of employment`,
    'Removes their work phone line and voice line PIN. Turning the login back on does not bring those back',
    visits.length > 0 && `${visits.length} visit${visits.length === 1 ? '' : 's'} from ${dateOnlyString(visits[0].scheduled_date)} on stay${visits.length === 1 ? 's' : ''} assigned to them. Reassign ${visits.length === 1 ? 'it' : 'them'} on the Schedule`,
  ] };
}

async function planOn(_input, context, person) {
  if (statusOf(person) === 'active') return refusal(`${person.name}’s login is already on.`, 'no_change');
  if (!canonicalStaffEmail(person.email)) return refusal(`${person.name} has no email on file. Add one on the Staff page first.`, 'email_required');
  const { latest } = await employmentAfter(context.conn, person, 'active');
  return { effects: [
    `They can sign in again with ${person.email}`,
    person.role === 'admin' && 'They are an office admin, so this gives back full office access',
    `Records ${latest.started_on} as the start of a new period of employment`,
    person.field_dispatchable === true && 'They can be put on the schedule again',
  ] };
}

const PLANS = { change_email: planEmail, turn_off: planOff, turn_on: planOn };

async function planFor(input, context) {
  if (!ACTIONS.includes(input.action)) return refusal('action must be add, change_email, turn_off or turn_on.', 'invalid_input');
  if (input.staff_id && !UUID_RE.test(String(input.staff_id))) return refusal('staff_id is not valid.', 'invalid_input');
  if (input.action === 'add') return planAdd(input, context);
  const person = await findPerson(input, context.conn);
  if (person.error) return person;
  if (isFullAccessEmail(person.email)) return refusal('The owner login is changed on the Staff page.', 'owner_login');
  if (statusOf(person) === 'prospective') return refusal(`${person.name} is not hired yet, so there is no login. Use Hired on the Staff page.`, 'not_hired');
  const plan = await PLANS[input.action](input, context, person);
  return plan.error ? plan : { ...plan, name: person.name, before: person };
}

async function buildPlan(input, context) {
  const plan = await planFor(input, context);
  if (plan.error) return plan;
  const { before } = plan;
  const effects = plan.effects.filter(Boolean);
  return {
    preview: true,
    tool: 'staff_login',
    action: input.action,
    name: plan.name,
    role: before.role === 'admin' ? 'office admin' : 'technician',
    old_email: before.email,
    new_email: plan.email || null,
    effects,
    _version: {
      action: input.action, id: before.id, name: plan.name, email: before.email, status: statusOf(before), role: before.role,
      session: Number(before.auth_token_version), new_email: plan.email || null, effects, visits: plan.visits || [],
    },
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

const HEADLINES = {
  add: (p) => `Add ${p.name} as a technician`,
  change_email: (p) => `Change the email ${p.name} (${p.role}) signs in with`,
  turn_off: (p) => `Turn off the login of ${p.name} (${p.role})`,
  turn_on: (p) => `Turn the login of ${p.name} (${p.role}) back on`,
};

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = [
    HEADLINES[preview.action](preview),
    preview.new_email && `Signs in with: ${preview.new_email}`,
    preview.old_email && `${preview.new_email ? 'Instead of' : 'Email on file'}: ${preview.old_email}`,
    ...preview.effects,
  ];
  return lines.filter(Boolean).map((text) => ({ kind: 'operational', text }));
}

// One call of a Staff page handler, as the signed-in owner. A thrown error rejects.
function callPage(handler, { body, id, actor, recheckStaff }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const req = { params: { id }, body, technicianId: actor.id, technician: actor, techRole: actor.role, recheckStaff };
    Promise.resolve(page()._handlers[handler](req, res, reject)).catch(reject);
  });
}

const CALLS = {
  add: (v) => ['createTechnician', { name: v.name, email: v.new_email, employmentStatus: 'active' }],
  change_email: (v) => ['updateTechnician', { email: v.new_email }],
  turn_off: () => ['deactivateTechnician', {}],
  turn_on: () => ['updateTechnician', { active: true }],
};
const DONE = {
  add: (v) => `${v.name} is added. They choose a password with Forgot password on the sign-in page.`,
  change_email: (v) => `${v.name} now signs in with ${v.new_email}.`,
  turn_off: (v) => `${v.name}’s login is off.`,
  turn_on: (v) => `${v.name}’s login is back on.`,
};

// The handler calls this once it holds its locks and before it writes. A throw rolls its transaction back.
const recheck = (input, context) => async (trx) => {
  const { id } = input._verified_staff_login_version;
  if (id) await trx('technicians').where({ id }).forUpdate().first('id');
  const plan = await buildPlan(input, { ...context, conn: trx });
  const changed = plan.error
    ? refusal(`Nothing was changed: ${plan.error}`, plan.code, { preview_changed: true })
    : JSON.stringify(plan._version) !== JSON.stringify(input._verified_staff_login_version)
      && refusal('Something changed after the card was shown, so nothing was changed. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  if (changed) throw Object.assign(new Error(changed.code), { refusal: changed });
};

async function run(version, actor, recheckStaff) {
  const [handler, body] = CALLS[version.action](version);
  try {
    const { status, json } = await callPage(handler, { body, id: version.id, actor, recheckStaff });
    if (status !== 200) return { failed: true, code: 'staff_page_refused', error: `Nothing was changed: ${json?.error || 'the Staff page refused it'}` };
    return { success: true, action: version.action, staff_id: json.technician?.id || version.id, note: DONE[version.action](version) };
  } catch (err) {
    if (err.refusal) return err.refusal;
    logger.error(`[intelligence-bar:staff-login] ${version.action} outcome unknown (${err.code || err.name || 'error'})`);
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'This may or may not have been saved. Check the person on the Staff page before trying again.' };
  }
}

async function commit(input, context) {
  const pinned = input._verified_staff_login_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const actor = context.technicianId ? await db('technicians').where({ id: context.technicianId }).first('id', 'name', 'email', 'role') : null;
  if (!actor) return refusal('Sign in again to change a staff login.', 'permission_denied');
  return run(pinned, actor, recheck(input, context));
}

async function executeStaffLoginTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'staff_login') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Changing staff logins from the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibStaffLoginsLive()) return refusal('Changing staff logins from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input, { ...actionContext, conn: db });
  } catch (err) {
    logger.error(`[intelligence-bar:staff-login] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_changed', error: 'The staff login could not be checked, so nothing was changed.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { STAFF_LOGIN_TOOLS, executeStaffLoginTool, cardLines };
