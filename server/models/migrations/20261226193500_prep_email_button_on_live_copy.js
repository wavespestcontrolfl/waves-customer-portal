/**
 * The one prep email for bed bugs, cockroaches and fleas, on the live copy (owner 2026-12-26, picture approved).
 * 20261226100000 took the live emails for edited and skipped them: their last line is 14 px where the repo had 12 px.
 * This puts that size back and makes the same change. A step edited since then is left alone.
 */
const crypto = require('node:crypto');
const onePrepEmail = require('./20261226100000_one_prep_email_per_pest');

const LIVE = {
  bed_bug: ['0f77ad66e3c33f8f9ff10b1db09d8a7c', 'f1e5250e7f94f084d6f698261dd47757'],
  cockroach: ['59b0ce438ef9acea9a27254f965532f8', 'c23b821b08657739fcde378f3091785a'],
  flea: ['041c0e6b3be2a49f5abcacd31d3edaa3', 'eaecb10c4fcfc593dd7f74a43ae65c6f'],
};

const md5 = (text) => crypto.createHash('md5').update(String(text)).digest('hex');
const isLiveCopy = (step) => [step.html_body, step.text_body].every((body, i) => md5(body) === LIVE[step.template_key][i]);

exports.up = async function up(knex) {
  const steps = await knex('automation_steps').where({ step_order: 0 }).whereIn('template_key', Object.keys(LIVE)).forUpdate();
  const live = steps.filter(isLiveCopy);
  for (const step of live) {
    await knex('automation_steps').where({ id: step.id }).update({ html_body: step.html_body.replace('font-size:14px;', 'font-size:12px;') });
  }
  if (live.length) await onePrepEmail.up(knex);
};

// 20261226100000's down() puts the published text back.
exports.down = async function down() {};
