'use strict';

/**
 * "Use this answer next time" (owner "Okay, go." 2026-12-30). He turns it on when he picks one of a question's answers. The
 * next chat that asks about the same topic, with that answer among its choices, gets it and he is not asked.
 *
 * Only for how something looks or reads: its topic has to name one of LOOKS. Never for anything that is always his to decide: the words below are looked for in the question, what the chat found and
 * every choice, when he saves an answer and again each time one would be used. Only a picked answer is kept, never his own
 * words, because those can mean something else beside another question. An answer runs out after 90 days, and he can remove it.
 */
const crypto = require('crypto');
const db = require('../models/db');
const { maybePay } = require('../utils/pay-words');

const TOPIC = /^[a-z]+(?:-[a-z]+){1,6}$/;
const MAX_TOPIC = 60;
const DAYS = 90;
const LOOKS = /(?:^|-)(?:charts?|graphs?|colors?|titles?|headings?|wording|layouts?|styles?|formats?|fonts?|icons?|columns?|length)(?:-|$)/;
const ALWAYS_HIS = new RegExp(`[$%@]|\\d{4,}|\\b(?:${[
  'pay\\w*', 'paid', 'wage\\w*', 'salar\\w*', 'commission\\w*', 'bonus\\w*', 'tips?', 'hir(?:e|es|ed|ing)', 'fir(?:e|es|ed|ing)', 'raises?', 'dut(?:y|ies)', 'rewards?',
  'money', 'cash', 'cost\\w*', 'pric\\w*', 'spend\\w*', 'spent', 'buy\\w*', 'bought', 'order\\w*', 'purchas\\w*', 'charg\\w*', 'refund\\w*', 'debit\\w*', 'transfer\\w*', 'funds?', 'bank\\w*', 'cards?', 'credit\\w*', 'discount\\w*', 'free', 'fees?', 'bill\\w*', 'invoic\\w*', 'quot\\w*', 'estimat\\w*', 'dollars?', 'budget\\w*', 'subscri\\w*', 'upgrad\\w*',
  'text(?:s|ed|ing)?', 'sms', 'emails?', 'emailed', 'messag\\w*', 'send\\w*', 'sent', 'repl(?:y|ies|ied)', 'calls?', 'called', 'calling', 'tell', 'notif\\w*',
  'customers?', 'clients?', 'leads?', 'tenants?', 'visits?', 'appointment\\w*', 'book\\w*', 'reschedul\\w*', 'schedul\\w*', 'move[ds]?', 'cancel\\w*', 'skip\\w*',
  'delet\\w*', 'remov\\w*', 'eras\\w*', 'merg\\w*', 'undo\\w*', 'wip\\w*', 'drop\\w*',
  'log ?ins?', 'passwords?', 'keys?', 'access\\w*', 'permission\\w*', 'secrets?', 'accounts?',
  'publish\\w*', 'post(?:s|ed|ing)?', 'public\\w*', 'ads?', 'advert\\w*', 'reviews?', 'reviewed', 'websites?',
  'law\\w*', 'legal\\w*', 'licen[sc]\\w*', 'permits?', 'tax\\w*', 'insur\\w*', 'contracts?', 'sign\\w*',
  'safe\\w*', 'unsafe', 'danger\\w*', 'chemical\\w*', 'pesticid\\w*', 'products?', 'rates?', 'dos(?:e|es|age)', 'mix\\w*', 'labels?', 'spray\\w*', 'ounces?', 'oz', 'gallons?',
  'who', 'whom', 'see', 'visib\\w*', 'shar\\w*', 'hid(?:e|den)', 'staff', 'admins?', 'team', 'managers?', 'everyone', 'groups?', 'roles?', 'audience', 'views?', 'guests?', 'vendors?', 'homeowners?', 'mail\\w*', 'export\\w*', 'restrict\\w*', 'supervisors?', 'contractors?', 'download\\w*', 'e-mail\\w*', 'open\\w*', 'edit\\w*', 'chang\\w*', 'dispatch\\w*', 'office',
  'home ?pages?', 'landing', 'sites?', '\\w*\\.com', 'captions?', 'social\\w*', 'instagram', 'facebook', 'google', 'tik ?tok', 'youtube', 'linkedin', 'blog\\w*', 'newsletters?', 'flyers?', 'signs?', 'technicians?', 'employees?',
  'rules?', 'allow\\w*', 'always', 'never',
].join('|')})\\b`, 'i');

// These mean something only beside their own question.
const BARE = /^\W*(?:(?:yes|no|ok|same|both|neither|either|this|that|plan|version)\b|(?:the )?(?:new|old|current|left|right|top|bottom|\w)\W*$)|\b(?:options?|choices?|first|second|third|last|former|latter|other|one)\b/i;
const topicOf = (topic) => (typeof topic === 'string' && topic.length <= MAX_TOPIC && TOPIC.test(topic) ? topic : null);

/** Whether this question's answer may be kept: it is about looks, it has choices, it is no repeating job's (his own reply hands that on), and nothing in it is always his. */
function canKeep({ job, topic, ask, what, answer, choices }) {
  if (job || !topicOf(topic) || !LOOKS.test(topic) || !choices?.length || choices.some((choice) => BARE.test(choice))) return false;
  return ![topic.replace(/-/g, ' '), ask, what, answer, ...choices].some((words) => ALWAYS_HIS.test(String(words || '')) || maybePay(String(words || '')));
}

/** Keeps the answer he picked. One for each topic: his newest counts. */
async function keep(conn, technicianId, check, picked) {
  if (!canKeep(check) || !check.choices.includes(picked)) return false;
  // Another id, so Remove on a screen that still shows the one before cannot take this one away.
  const row = { id: crypto.randomUUID(), ask: check.ask, answer: picked, saved_at: new Date(), used: 0, used_at: null };
  await conn('owner_saved_answers').insert({ technician_id: technicianId, topic: check.topic, ...row }).onConflict(['technician_id', 'topic']).merge(row);
  return true;
}

const fresh = (q) => q.whereRaw(`saved_at > now() - interval '${DAYS} days'`);

/** What he said last time, when it answers this question too, or null: then he is asked. */
async function use(conn, technicianId, check) {
  if (!canKeep(check)) return null;
  const [saved] = await conn('owner_saved_answers').where({ technician_id: technicianId, topic: check.topic }).whereIn('answer', check.choices).where(fresh)
    .update({ used: db.raw('used + 1'), used_at: new Date() }).returning(['ask', 'answer', 'saved_at']);
  return saved || null;
}

const list = (technicianId) => db('owner_saved_answers').where({ technician_id: technicianId }).where(fresh).orderBy('saved_at', 'desc').select('id', 'ask', 'answer', 'used', 'used_at', 'saved_at');
const remove = async (technicianId, id) => (await db('owner_saved_answers').where({ id, technician_id: technicianId }).del()) > 0;

module.exports = { topicOf, canKeep, keep, use, list, remove };
