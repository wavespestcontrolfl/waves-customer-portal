'use strict';

/**
 * One case per Intelligence Bar write tool, by tool name (a second path of the same tool: `tool (which path)`). Each case is the smallest real use of that button:
 *   seed(cast, h)      the made-up rows it needs; what it returns is `s` below
 *   ask(s)             the operator's words (they name the customer, as the bar requires)
 *   page(s)            the record open on screen, when the words need one
 *   input(s)           the tool call a correct model makes
 *   read(h, s)         the rows the button changes, read straight from the database
 *   expect(s)          what `read` must match after Confirm
 * Optional: `actor` ('owner' by default), `direct: true` (needs the owner-direct rules, e.g. a tool that names two
 * customers), `sends` (texts the button really sends; 0 by default), `emails` (emails it really sends; 0 by default), `stripe` (the
 * exact Stripe writes it makes, with cents; none by default), `gates` (switches it needs on),
 * `env` (other settings it needs), `model(s)` (the answer of a second model call the button itself makes), `outcome` ('completed' by default).
 * The owner-only buttons (owner-only.js) send `params(s)` to /execute instead of `ask`, `page` and `input`.
 */
module.exports = {
  ...require('./properties'),
  ...require('./customers'),
  ...require('./leads'),
  ...require('./stock'),
  ...require('./schedule'),
  ...require('./billing'),
  ...require('./messages'),
  ...require('./office'),
  ...require('./outside'),
  ...require('./owner-only'),
  ...require('./estimates'),
  ...require('./quotes'),
  ...require('./plans'),
  ...require('./tech-visits'),
};
