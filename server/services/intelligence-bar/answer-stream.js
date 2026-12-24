/**
 * The answer on screen while it is being written (owner 2026-12-24). server/services/intelligence-bar/answer-stream.js
 *
 * Only a client that asks for it (Accept: application/x-ndjson) gets a stream; the glasses and older app builds get the
 * one JSON reply they always got. Lines of JSON: {"text"} the next words; {"reset"} those words led to another step, take
 * them off the screen; {"status","body"} always last, exactly the JSON reply. It replaces the words shown, so what stays
 * on screen is what was saved. An error before any words is an ordinary reply. A phone that drops the connection changes
 * nothing: the question runs to its end, and the same request_key gets the saved answer, never a second run.
 */
const { MARK, withoutMark } = require('./card-ending');
const { redactStaffCallRecordingUrls } = require('../../middleware/staff-call-recording-privacy');

const TYPE = 'application/x-ndjson';
// A short line before a step ("Let me look that up") is held back; only words this long, or a finished turn, are shown.
const HOLD_CHARS = 120;

/** Middleware, before anything that wraps `res.json`: once words are on screen, that reply becomes the last line. */
function streamWhenAsked(req, res, next) {
  if (!String(req.headers.accept || '').includes(TYPE)) return next();
  const json = res.json.bind(res);
  let held = '';
  let shown = false;
  const line = (value) => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) res.set({ 'Content-Type': `${TYPE}; charset=utf-8`, 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.write(`${JSON.stringify(value)}\n`);
  };
  // The server's mark never reaches a screen, also when it comes in pieces: an end that could be its start waits.
  const flush = (ended) => {
    let words = withoutMark(held);
    held = '';
    const start = words.lastIndexOf(MARK[0]);
    if (!ended && start >= 0 && MARK.startsWith(words.slice(start))) {
      held = words.slice(start);
      words = words.slice(0, start);
    }
    if (!words) return;
    line({ text: words });
    shown = true;
  };
  res.json = (body) => {
    if (!res.headersSent) return json(body);
    // The staff router hides recording links in every res.json; this line does not pass through that one.
    line({ status: res.statusCode, body: redactStaffCallRecordingUrls(body) });
    return res.end();
  };
  res.answer = {
    onText(words) { held += words; if (shown || held.length >= HOLD_CHARS) flush(); },
    /** A model turn is over. Its words were the answer only if it called no tool. */
    turnEnded(message) {
      if (!message.content.some(block => block.type === 'tool_use')) return flush(true);
      if (shown) line({ reset: true });
      held = '';
      shown = false;
      return undefined;
    },
  };
  return next();
}

/** An error once words are on screen: the reply is already a stream, so the error is its last line. */
const failStream = (res, next) => err => (res.answer && res.headersSent && !res.writableEnded
  ? res.status(500).json({ error: 'Something went wrong. Ask again.' }) : next(err));

/** One model call, its words passed on as they come. Same message back as messages.create. */
async function createStreamed(anthropic, params, options, answer) {
  const stream = anthropic.messages.stream(params, options);
  stream.on('text', words => answer.onText(words));
  const message = await stream.finalMessage();
  answer.turnEnded(message);
  return message;
}

module.exports = { streamWhenAsked, failStream, createStreamed, HOLD_CHARS };
