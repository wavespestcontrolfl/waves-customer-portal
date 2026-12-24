// The web half of the new-item lookup: a claim is kept only when its page opens and names the item.
const { findOnWeb, readAnswer } = require('../services/item-web-finder');

const item = { kind: 'equipment', name: 'Echo PB-2520 handheld blower' };
const fact = (rest = {}) => ({ kind: 'store_page', value: 'Store', url: 'https://store.example/pb', ...rest });
const find = (facts, pages) => findOnWeb(item, { ask: async () => facts, open: async (url) => { if (pages[url] instanceof Error) throw pages[url]; return pages[url] || null; } });
const offers = (...rows) => named('Echo PB-2520 Blower', ...rows);
const named = (name, ...rows) => `PB-2520 <script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name, offers: rows.map((row) => ({ '@type': 'Offer', priceCurrency: 'USD', ...row })) })}</script>`;

test('keeps a page that names the model, and drops one that does not, does not open, or fails', async () => {
  const urls = ['a', 'b', 'c', 'd'].map((id) => `https://${id}.example/`);
  const result = await find(urls.map((url) => fact({ url })), { [urls[0]]: '<h1>ECHO PB 2520</h1>', [urls[1]]: 'Echo PB-2620', [urls[3]]: new Error('reset') });
  expect(result).toEqual({ facts: [{ ...fact({ url: urls[0] }), namesItem: 'yes', priceUsd: null, soldAs: null }], dropped: 3 });
});

test('a maker must be on its page; a PDF is offered to open, never as proof', async () => {
  const pages = { 'https://m.example/': 'PB-2520 by ECHO Incorporated', 'https://m.example/manual.pdf': '%PDF-1.7 ...' };
  const result = await find([
    fact({ kind: 'maker', value: 'ECHO', url: 'https://m.example/' }), fact({ kind: 'maker', value: 'Stihl', url: 'https://m.example/' }),
    fact({ kind: 'manual', value: 'Manual', url: 'https://m.example/manual.pdf' }), fact({ kind: 'model', value: 'PB-2520', url: 'https://m.example/manual.pdf' }),
    fact({ kind: 'price', value: '$1' }),
  ], pages);
  expect(result.facts.map(({ kind, value, namesItem }) => [kind, value, namesItem])).toEqual([['maker', 'ECHO', 'yes'], ['manual', 'Manual', 'opens']]);
});

test.each([
  ['its one price', offers({ price: 199.99 }), 199.99], ['two prices', offers({ price: 199.99 }, { price: 20 }), null],
  ['another currency', offers({ price: 199.99, priceCurrency: 'CAD' }), null], ['no price', 'PB-2520 now $5', null],
  ['a part for it', named('Replacement carburetor for Echo PB-2520', { price: 12.99 }), null], ['another item', named('Shoulder strap', { price: 12.99 }), null],
])('a tool\'s store page with %s', async (_what, page, priceUsd) => {
  expect((await find([fact()], { [fact().url]: page })).facts[0]).toMatchObject({ namesItem: 'yes', priceUsd, soldAs: priceUsd && 'Echo PB-2520 Blower' });
});

test('a product takes no price from the web half: its pack was not checked', async () => {
  const result = await findOnWeb({ kind: 'product', name: 'PB-2520' }, { ask: async () => [fact()], open: async () => offers({ price: 5 }) });
  expect(result.facts[0].priceUsd).toBeNull();
});

test.each(['http://store.example/pb', 'https://127.0.0.1/', 'https://169.254.169.254/latest', 'file:///etc/passwd', 'https://[::1]/', 'not a link'])('never opens %s', async (url) => {
  await expect(findOnWeb(item, { ask: async () => [fact({ url })] })).resolves.toEqual({ facts: [], dropped: 1 });
});

describe('the helper itself', () => {
  const log = (init = {}, result = {}) => [
    { type: 'system', subtype: 'init', tools: ['WebSearch', 'StructuredOutput'], mcp_servers: [], apiKeySource: 'none', ...init },
    { type: 'result', is_error: false, structured_output: { facts: [fact()] }, ...result },
  ].map((row) => JSON.stringify(row)).join('\n');

  test('its answer is used when web search was its only tool, on the plan', () => {
    expect(readAnswer(log())).toEqual([fact()]);
  });
  test.each([
    ['another tool', { tools: ['WebSearch', 'Bash'] }], ['a connector', { mcp_servers: [{ name: 'x' }] }], ['a paid key', { apiKeySource: 'ANTHROPIC_API_KEY' }], ['no tool list', { tools: undefined }],
  ])('its answer is refused with %s', (_what, init) => {
    expect(() => readAnswer(log(init))).toThrow('was not used');
  });
  test('no answer is an error, not "nothing found"', () => {
    expect(() => readAnswer(log({}, { is_error: true }))).toThrow('gave no answer');
  });
});
