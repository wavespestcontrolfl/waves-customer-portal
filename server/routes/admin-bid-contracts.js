const express = require('express');
const Joi = require('joi');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const contracts = require('../services/bid-desk/contracts');
const { errorTag } = require('../services/bid-kit-log');
const { validDateOnly } = require('../utils/date-only');

// Bids > Contracts. Admins only.
const router = express.Router();
router.use(adminAuthenticate, requireAdmin);

const day = Joi.string().custom((value, helpers) => (validDateOnly(value) ? value : helpers.error('any.invalid')));
const words = Joi.string().trim().max(200);
const email = Joi.string().trim().email({ tlds: false }).max(254);
const contractSchema = Joi.object({
  name: words.required(),
  buyer: words.required(),
  holder: words.allow('', null).empty(['', null]).default(null),
  yearly_price: Joi.number().min(0).max(1e9).allow(null).default(null),
  ends_on: day.required(),
  renewals_left: Joi.number().integer().min(0).max(50).default(0),
  email: email.allow('', null).empty(['', null]).default(null),
  is_hoa: Joi.boolean().strict().default(false),
}).unknown(false);
const renewSchema = Joi.object({ from: day.required(), ends_on: day.required() }).unknown(false);
const sendSchema = Joi.object({
  step: Joi.string().valid('pricing', 'ask', 'write').required(),
  ends_on: day.required(),
  asked_at: Joi.string().isoDate().allow(null).default(null),
  to: email.required(),
  subject: Joi.string().trim().max(300).pattern(/^[^\r\n]+$/).required(),
  message: Joi.string().trim().max(10000).required(),
}).unknown(false);

const WRONG = { name: 'Name the work.', buyer: 'Name the agency or community.', ends_on: 'Pick a real end date.', yearly_price: 'Dollars a year must be a number.', renewals_left: 'Renewals left must be a whole number.', email: 'Check the email address.', to: 'Check the email address.', subject: 'Add a subject.', message: 'Write a message.' };

function valid(schema, req, res) {
  const { error, value } = schema.validate(req.body || {});
  if (!error) return value;
  res.status(400).json({ error: WRONG[error.details[0].path[0]] || 'That did not save. Reload and try again.' });
  return null;
}

// The list as it now stands, after the bell has caught up with the change.
async function answer(res, status = 200) {
  await contracts.syncContractAlerts();
  return res.status(status).json({ contracts: await contracts.listContracts() });
}

// A raw database error can quote a name or an address, so only its kind goes on to the error handler.
const handle = (work) => async (req, res, next) => {
  try {
    await work(req, res);
  } catch (err) {
    next(new Error(`Bid contracts request failed (${errorTag(err)})`));
  }
};

router.param('id', (req, res, next, id) => (Joi.string().uuid().validate(id).error ? res.status(404).json({ error: 'Not found' }) : next()));

router.get('/', handle(async (_req, res) => res.json({ contracts: await contracts.listContracts() })));

router.post('/', handle(async (req, res) => {
  const value = valid(contractSchema, req, res);
  if (!value) return;
  await contracts.createContract(value);
  await answer(res, 201);
}));

router.put('/:id', handle(async (req, res) => {
  const value = valid(contractSchema, req, res);
  if (!value) return;
  if (!(await contracts.updateContract(req.params.id, value))) { res.status(404).json({ error: 'Not found' }); return; }
  await answer(res);
}));

router.post('/:id/renew', handle(async (req, res) => {
  const value = valid(renewSchema, req, res);
  if (!value) return;
  if (value.ends_on <= value.from) { res.status(400).json({ error: 'The new end date must be later.' }); return; }
  if (!(await contracts.renewContract(req.params.id, value))) { res.status(409).json({ error: 'This contract changed since you opened it. Reload and try again.' }); return; }
  await answer(res);
}));

router.post('/:id/send', handle(async (req, res) => {
  const value = valid(sendSchema, req, res);
  if (!value) return;
  const { status, json } = await contracts.sendContractEmail(req.params.id, value);
  if (status !== 200) { res.status(status).json(json); return; }
  await answer(res);
}));

module.exports = router;
