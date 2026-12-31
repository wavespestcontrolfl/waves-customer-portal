// Waves Insider actions (owner 2026-12-17): the Two-Minute Property Check, the matched offer, the photo reply, the share link.
const { ACTIONS, checkFor, offerFor, offerHref, shareHref, validateActions } = require('../services/pest-insider/actions');
const { renderIssue } = require('../services/pest-insider/render');
const { POSTS, postUrl } = require('../services/pest-insider/posts');
const { factById } = require('../services/pest-insider/facts');
const { validateNewsletterDraft } = require('../services/newsletter-validator');
const { PEST_INSIDER_TYPE } = require('../config/newsletter-types');

const issueFor = (factId) => renderIssue({
  subject: factById(factId).title,
  preview: 'A preview.',
  sendDate: '2027-01-14',
  lead: { headline: factById(factId).title, sentences: [{ text: 'One reviewed line.' }], postUrl: postUrl(factId), factId },
  idItem: { text: 'A reviewed line.', species: { slug: 'pillbug', name: 'Pillbug' } },
});
const FACT_IDS = Object.keys(POSTS);
const withCheck = FACT_IDS.filter((id) => checkFor(id));
const HOLD_WORDS = /\{\{|%7B|unsubscribe|token=|email=/i;

describe('Waves Insider actions', () => {
  test('the check shows for a lead fact that has one, after the lead and before "What\'s this?", with the three approved outcomes', () => {
    expect(withCheck.length).toBeGreaterThan(0);
    for (const id of FACT_IDS) {
      const { html_body: html, text_body: text } = issueFor(id);
      expect([id, html.includes('Two-Minute Property Check'), text.includes('TWO-MINUTE PROPERTY CHECK')]).toEqual([id, Boolean(checkFor(id)), Boolean(checkFor(id))]);
      if (!checkFor(id)) continue;
      const at = ['TODAY I LEARNED', 'TWO-MINUTE PROPERTY CHECK', 'Looks normal: ', 'Worth checking: ', 'Schedule a Waves Assessment: ', "WHAT'S THIS?"].map((s) => text.indexOf(s));
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(at).not.toContain(-1);
    }
  });

  test('one offer at most, matched to the lead\'s service line; a service with no offer gets none', () => {
    const titles = Object.values(ACTIONS.offers).map((o) => o.title.toUpperCase());
    for (const id of FACT_IDS) {
      const offer = offerFor(factById(id).service);
      expect([id, titles.filter((t) => issueFor(id).text_body.includes(t))]).toEqual([id, offer ? [offer.title.toUpperCase()] : []]);
    }
    expect(offerHref(offerFor('lawn'))).toBe('https://www.wavespestcontrol.com/quote/');
    expect(offerHref(offerFor('termite'))).toMatch(/^mailto:contact@wavespestcontrol\.com\?subject=/);
    expect(offerFor('__proto__')).toBeNull();
    expect(checkFor('toString')).toBeNull();
  });

  test('the share link opens an email with no address that holds the public post and nothing about the reader', () => {
    for (const id of FACT_IDS) {
      const href = shareHref(factById(id).title, postUrl(id));
      expect(href.startsWith('mailto:?subject=')).toBe(true);
      expect(decodeURIComponent(href)).toContain(postUrl(id));
      expect(issueFor(id).html_body).toContain(href.replace(/&/g, '&amp;').replace(/'/g, '&#39;'));
      for (const [, link] of issueFor(id).html_body.matchAll(/href="(mailto:[^"]+)"/g)) expect(link).not.toMatch(HOLD_WORDS);
    }
  });

  test('every issue with these sections passes the send check, and no line names a price or a percentage', () => {
    for (const id of FACT_IDS) {
      const issue = issueFor(id);
      expect([id, validateNewsletterDraft({ ...issue, newsletter_type: PEST_INSIDER_TYPE }, { newsletterType: PEST_INSIDER_TYPE }).errors]).toEqual([id, []]);
    }
    expect(JSON.stringify([ACTIONS.checks, ACTIONS.offers])).not.toMatch(/[$%]/);
  });

  test('an animal that stings carries the do-not-touch line in both parts; another animal does not', () => {
    const base = { subject: 'S', preview: 'P', lead: { headline: 'H', sentences: [{ text: 'One.' }], postUrl: postUrl(FACT_IDS[0]) } };
    const show = (category) => renderIssue({ ...base, idItem: { text: 'A line.', species: { slug: 'puss-caterpillar', name: 'Puss Caterpillar', category } } });
    for (const part of ['html_body', 'text_body']) {
      expect(show('Stingers')[part]).toContain('A line. Look, but do not touch it.');
      expect(show('Occasional invaders')[part]).not.toContain('do not touch');
    }
  });

  test('a roach story shows a roach, not an ant', () => {
    expect(issueFor('R02').html_body).toContain('>🪳</span>');
    expect(issueFor('R02').html_body).not.toContain('🐜');
  });

  test('copy for an unknown fact or service, a missing or extra field, markup or an unknown destination is refused at load', () => {
    const check = { look: 'a', normal: 'b', unsure: 'c', call: 'd' };
    const offer = { title: 'a', text: 'b', button: 'c', goes_to: 'reply' };
    expect(() => validateActions({ checks: { T03: check }, offers: { lawn: offer } })).not.toThrow();
    for (const raw of [
      { checks: { Z99: check } }, { checks: { T03: { ...check, call: '' } } }, { checks: { T03: { ...check, x: 'y' } } },
      { checks: { T03: { ...check, look: '<b>a</b>' } } }, { checks: { T03: { ...check, look: '{{name}}' } } },
      { offers: { roof: offer } }, { offers: { lawn: { ...offer, goes_to: 'https://example.com' } } },
    ]) expect(() => validateActions(raw)).toThrow(/pest-insider actions/);
  });
});
