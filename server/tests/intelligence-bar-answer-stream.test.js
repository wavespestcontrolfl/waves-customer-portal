/** The streamed ask bar reply: what a dropped phone, a late failure and a wrapped reply do. */
const { streamWhenAsked, failStream, HOLD_CHARS } = require('../services/intelligence-bar/answer-stream');
const { createIbMessage } = require('../services/intelligence-bar/fast-mode');

function streaming(accept = 'application/x-ndjson, application/json') {
  const lines = [];
  const res = { lines, statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, sent: null,
    status(code) { this.statusCode = code; return this; }, set() { return this; },
    write(text) { this.headersSent = true; lines.push(JSON.parse(text)); }, end() { this.writableEnded = true; return this; },
    json(body) { this.headersSent = true; this.writableEnded = true; this.sent = body; return this; } };
  const next = jest.fn();
  streamWhenAsked({ headers: { accept } }, res, next);
  expect(next).toHaveBeenCalledWith();
  return res;
}
const LONG = 'x'.repeat(HOLD_CHARS);

test('a client that did not ask for a stream keeps the one JSON reply', () => {
  for (const accept of [undefined, '*/*', 'application/json']) {
    const res = streaming(accept === undefined ? '' : accept);
    expect(res.answer).toBeUndefined();
    expect(res.json({ response: 'done' }).sent).toEqual({ response: 'done' });
  }
});

test('nothing is written to a phone that dropped, and the question still runs to its end', () => {
  const res = streaming();
  res.answer.onText(LONG);
  res.destroyed = true;
  res.answer.onText('more');
  expect(() => res.json({ response: 'done' })).not.toThrow();
  expect(res.lines).toEqual([{ text: LONG }]);
});

test('the server mark never reaches the screen, whole or in pieces', () => {
  const res = streaming();
  for (const piece of [`${LONG} CARDS_FIN`, 'ISH_THIS and more C', 'alls']) res.answer.onText(piece);
  res.answer.turnEnded({ content: [{ type: 'text' }] });
  const words = res.lines.map(line => line.text).join('');
  expect(words.replace(/\s+/g, ' ')).toBe(`${LONG} and more Calls`);
  expect(JSON.stringify(res.lines)).not.toMatch(/CARDS|FINISH/);
});

test('a flag another step adds to the reply is in the last line too', () => {
  const res = streaming();
  const inner = res.json;
  res.json = body => inner({ ...body, threadRolledOver: true }); // as the route's idle-thread step does
  res.answer.onText(LONG);
  res.json({ response: 'done' });
  expect(res.lines.at(-1)).toEqual({ status: 200, body: { response: 'done', threadRolledOver: true } });
});

test('a recording link is hidden in the last line, as in every staff reply', () => {
  const res = streaming();
  res.answer.onText(LONG);
  res.json({ calls: [{ recording_url: 'https://example.invalid/r' }] });
  expect(res.lines.at(-1).body.calls[0]).toEqual({ recording_available: true });
});

test('a failure after words were shown ends the stream with its status; before that it is the ordinary error', () => {
  const res = streaming(); const next = jest.fn();
  const early = new Error('early');
  failStream(res, next)(early);
  expect(next).toHaveBeenCalledWith(early);
  res.answer.onText(LONG);
  failStream(res, next)(new Error('private detail'));
  expect(next).toHaveBeenCalledTimes(1);
  expect(res.lines.at(-1)).toMatchObject({ status: 500 });
  expect(JSON.stringify(res.lines)).not.toContain('private detail');
});

test('a turn cut off part way through its calls does nothing; a finished one is untouched', async () => {
  const call = (id, input) => ({ type: 'tool_use', id, name: 'update_customer', input });
  const answerOf = async (message) => {
    const anthropic = { messages: { stream: () => ({ on: jest.fn(), finalMessage: async () => message }) } };
    return (await createIbMessage(anthropic, {}, {}, { onText: jest.fn(), turnEnded: jest.fn() })).content.map(block => block.id);
  };
  const content = [call('whole', { city: 'Venice' }), call('half', { first_name: 'Alex' })];
  expect(await answerOf({ stop_reason: 'max_tokens', content: [{ type: 'text', id: 'mark', text: 'CARDS_FINISH_THIS' }, ...content] })).toEqual([]);
  expect(await answerOf({ stop_reason: 'tool_use', content })).toEqual(['whole', 'half']);
});

test('a model call that fails part way rejects with the same error', async () => {
  const failure = new Error('overloaded');
  const anthropic = { messages: { stream: () => ({ on: jest.fn(), finalMessage: () => Promise.reject(failure) }) } };
  await expect(createIbMessage(anthropic, {}, {}, { onText: jest.fn(), turnEnded: jest.fn() })).rejects.toBe(failure);
});
