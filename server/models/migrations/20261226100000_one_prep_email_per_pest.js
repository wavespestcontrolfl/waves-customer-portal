/**
 * One prep email each for bed bugs, cockroaches and fleas (owner 2026-12-26, picture approved). The short checklist
 * gets a button to the full guide and loses its second "reply to this email" line. Every instruction stays word for
 * word. A step the office edited is left alone and logged.
 */
const crypto = require('node:crypto');

const BUTTON = '{{prep_button}}\n';
const REPLY = 'Reply to this email anytime — it goes straight to our team.';
const SECOND_REPLY = { html_body: `\n<p style="color:#71717A;font-size:12px;margin-top:16px;">${REPLY}</p>`, text_body: `\n\n${REPLY}` };
const LAST_LINE = /(<p>)?(Reply to this email if anything on the list is unclear|Questions\? Reply here\.)/;
const STEPS = {
  bed_bug: ['09a7f12370b1d9a0f2e79667c59e8be7', 'f1e5250e7f94f084d6f698261dd47757'],
  cockroach: ['cffcaa9f4bf2ec66ae48f543b1c8f061', 'c23b821b08657739fcde378f3091785a'],
  flea: ['b16330e5144f315415928ef81d436ba2', 'eaecb10c4fcfc593dd7f74a43ae65c6f'],
};

const md5 = (text) => crypto.createHash('md5').update(String(text)).digest('hex');
const FIELDS = ['html_body', 'text_body'];
const both = (change) => Object.fromEntries(FIELDS.map((field) => [field, change(field)]));
const combined = (step) => both((field) => step[field].replace(SECOND_REPLY[field], '').replace(LAST_LINE, (line) => `${BUTTON}${line}`));
const separate = (step) => both((field) => step[field].replace(BUTTON, '') + SECOND_REPLY[field]);

const isPublished = (step, key) => FIELDS.every((field, i) => md5(step[field]) === STEPS[key][i]);
const guideStep = (knex, key) => knex('automation_steps').where({ template_key: key, step_order: 0 }).first();

exports.up = async function up(knex) {
  for (const key of Object.keys(STEPS)) {
    const step = await guideStep(knex, key);
    if (!step) continue;
    if (!isPublished(step, key)) {
      console.warn(`[migration:20261226100000] the ${key} prep email was edited; it was left alone`);
      continue;
    }
    await knex('automation_steps').where({ id: step.id }).update({ ...combined(step), updated_at: new Date() });
  }
};

// Puts back a step this changed; one edited since then keeps the edit.
exports.down = async function down(knex) {
  for (const key of Object.keys(STEPS)) {
    const step = await guideStep(knex, key);
    const before = step && separate(step);
    if (before && isPublished(before, key)) await knex('automation_steps').where({ id: step.id }).update({ ...before, updated_at: new Date() });
  }
};

