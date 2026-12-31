/**
 * Event-level click attribution (owner spec 2026-07-28, PR 5): token scan, substitution and resolution.
 */

const {
  EVCLICK_TOKEN,
  evclickIdsInBody,
  buildEvclickSubstitutions,
  resolveEvclickDirect,
  trackingUrl,
} = require('../services/newsletter-event-clicks');

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const BODY = `<a href="${EVCLICK_TOKEN(ID_A)}">Details</a> <a href="${EVCLICK_TOKEN(ID_B)}">Details</a>`;

describe('evclick tokens', () => {
  test('scan finds every distinct event id', () => {
    expect(evclickIdsInBody(BODY).sort()).toEqual([ID_A, ID_B].sort());
    expect(evclickIdsInBody('no tokens')).toEqual([]);
  });

  test('per-recipient substitution carries the engagement token; tokenless recipients get the DIRECT url', () => {
    const urlById = new Map([[ID_A, 'https://venue.example/a'], [ID_B, 'https://venue.example/b']]);
    const withToken = buildEvclickSubstitutions(BODY, { token: 'tok-123', urlById });
    expect(withToken[EVCLICK_TOKEN(ID_A)]).toBe(trackingUrl('tok-123', ID_A));
    const withoutToken = buildEvclickSubstitutions(BODY, { token: null, urlById });
    expect(withoutToken[EVCLICK_TOKEN(ID_A)]).toBe('https://venue.example/a');
  });

  test('direct resolution replaces tokens with event urls, homepage when unknown', () => {
    const urlById = new Map([[ID_A, 'https://venue.example/a']]);
    const html = resolveEvclickDirect(BODY, urlById);
    expect(html).toContain('https://venue.example/a');
    expect(html).toContain('https://www.wavespestcontrol.com/');
    expect(html).not.toContain('{{evclick:');
  });
});

describe('scanner classification (codex round 2)', () => {
  const { classifyClickAgent } = require('../services/newsletter-event-clicks');
  test('known scanners, generic bots, and empty UAs record as prefetch; browsers as details', () => {
    expect(classifyClickAgent('Mozilla/5.0 ProofPoint URL Defense')).toBe('prefetch');
    expect(classifyClickAgent('BarracudaCentral link-scan')).toBe('prefetch');
    expect(classifyClickAgent('python-requests/2.31')).toBe('prefetch');
    expect(classifyClickAgent('')).toBe('prefetch');
    expect(classifyClickAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1')).toBe('details');
  });
});
