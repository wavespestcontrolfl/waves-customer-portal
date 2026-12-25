import { TextEncoder } from 'node:util';
import { expect, it, vi } from 'vitest';
import { STREAM_TYPE, isStreamed, readAskStream } from './askStream';

const LINES = '{"text":"She paid "}\n{"text":"Jul 28 ✓"}\n{"status":200,"body":{"response":"She paid Jul 28 ✓ (checked)"}}\n';
const chunked = (text, size) => {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return { body: { getReader: () => ({ read: async () => (at >= bytes.length ? { done: true } : { done: false, value: bytes.slice(at, at += size) }) }) } };
};

it.each([1, 7, 4096])('shows the words as they come and keeps only the final reply, however the bytes are cut (%i)', async (size) => {
  const onWords = vi.fn();
  const last = await readAskStream(chunked(LINES, size), onWords);
  expect(onWords.mock.calls.map(([words]) => words)).toEqual(['She paid ', 'She paid Jul 28 ✓']);
  expect(last).toEqual({ status: 200, body: { response: 'She paid Jul 28 ✓ (checked)' } });
});

it('takes back words that led to another step', async () => {
  const onWords = vi.fn();
  await readAskStream(chunked(`{"text":"Let me look"}\n{"reset":true}\n${LINES}`, 9), onWords);
  expect(onWords.mock.calls.map(([words]) => words)).toEqual(['Let me look', '', 'She paid ', 'She paid Jul 28 ✓']);
});

it('a dropped connection has no status, so asking again replays the saved answer', async () => {
  const error = await readAskStream(chunked('{"text":"She paid "}\n{"sta', 5), vi.fn()).catch((err) => err);
  expect(error).toBeInstanceOf(Error);
  expect(error.status).toBeUndefined();
});

it('reads a reply whole where the app cannot read it in pieces', async () => {
  expect((await readAskStream({ text: async () => LINES }, vi.fn())).status).toBe(200);
});

it('an ordinary JSON reply is not a stream', () => {
  expect(isStreamed({ headers: new Map([['Content-Type', 'application/json']]) })).toBe(false);
  expect(isStreamed({})).toBe(false);
  expect(isStreamed({ headers: new Map([['Content-Type', `${STREAM_TYPE}; charset=utf-8`]]) })).toBe(true);
});
