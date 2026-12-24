// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import LeadSourceCell from './LeadSourceCell';
import { CardLabel, SourceLabel } from './brandMarks';

afterEach(cleanup);
const said = { who: 'customer', answer: 'Yelp' };
const shown = (evidence, compact) => render(<LeadSourceCell evidence={evidence} compact={compact} />).container.textContent;

it.each([
  [{ kind: 'google_ads', label: 'Google Ads', strength: 'proven' }, 'Google AdsProven', 'Google Ads · Proven'],
  [{ kind: 'google_ads', label: 'Google Ads', strength: 'proven', said }, 'Google AdsProvenCustomer said: Yelp', 'Google Ads · Proven · Customer said: Yelp'],
  [{ kind: 'direct', label: 'Direct', strength: 'said', said }, 'DirectCustomer said: Yelp', 'Direct · Customer said: Yelp'],
  [{ kind: 'website', label: 'Website', strength: 'unknown' }, 'WebsiteHow they found us: unknown', 'Website · How they found us: unknown'],
  [{ kind: 'unknown', label: 'Source unknown', strength: 'unknown' }, 'Source unknown', 'Source unknown'],
  [{ kind: 'self_reported', label: 'Yelp (customer said)', strength: 'said', said }, 'Yelp (customer said)', 'Yelp (customer said)'],
  [{ kind: 'google_ads', label: 'Google Ads' }, 'Google Ads', 'Google Ads'],
  [{ kind: 'google_business', label: 'Google Business Profile', detail: 'GBP — Parrish', strength: 'proven' },
    'Google Business ProfileParrishProven', 'Google Business Profile · Parrish · Proven'],
  [{ kind: 'google_business', label: 'Google Business Profile', detail: 'Profile website visit' },
    'Google Business ProfileProfile website visit', 'Google Business Profile'],
])('says how sure we are: %o', (evidence, full, compact) => {
  expect(shown(evidence)).toBe(full);
  cleanup();
  expect(shown(evidence, true)).toBe(compact);
});

const logo = (evidence, compact) =>
  render(<LeadSourceCell evidence={evidence} compact={compact} />).container.querySelector("img")?.getAttribute("src") || null;

describe("LeadSourceCell logos", () => {
  it.each([
    [{ kind: "website", label: "Website", detail: "Contact form" }, "/waves-logo-ui.png"],
    [{ kind: "email", label: "Email inquiry" }, "/integrations/gmail.svg"],
    [{ kind: "meta_ads", label: "Meta Ads" }, "/integrations/meta.svg"],
    [{ kind: "organic_search", label: "Organic search", detail: "Google" }, "/integrations/google.svg"],
    [{ kind: "organic_social", label: "Organic social", detail: "Facebook" }, "/integrations/facebook.ico"],
    [{ kind: "other_ai", label: "Perplexity", detail: "AI search · Referral" }, "/integrations/perplexity.svg"],
  ])("shows the brand logo on phone and desktop for %o", (evidence, src) => {
    expect(logo(evidence, false)).toBe(src);
    expect(logo(evidence, true)).toBe(src);
  });

  it("never puts a brand logo on a source with no brand", () => {
    for (const kind of ["unknown", "direct", "offline", "referral"]) {
      expect(logo({ kind, label: kind, detail: "google.com" })).toBeNull();
    }
    expect(logo({ kind: "organic_search", label: "Organic search", detail: "DuckDuckGo" })).toBeNull();
  });
});

describe("SourceLabel", () => {
  const img = (kind) => render(<SourceLabel kind={kind}>Name</SourceLabel>).container.querySelector("img")?.getAttribute("src") || null;
  it.each([
    ["facebook", "/integrations/facebook.ico"],
    ["claude", "/integrations/claude.svg"],
    ["perplexity", "/integrations/perplexity.svg"],
    ["google_ai_overview", "/integrations/google.svg"],
    ["linkedin", "/integrations/linkedin.png"],
  ])("shows the logo for %s", (kind, src) => expect(img(kind)).toBe(src));

  it.each([undefined, null, "van_wrap"])("shows the name alone for %s", (kind) => {
    const { container } = render(<SourceLabel kind={kind}>Name</SourceLabel>);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("Name");
  });
});

describe("CardLabel", () => {
  it.each([
    ["VISA", "/card-brands/visa.svg"],
    ["american_express", "/card-brands/amex.svg"],
    ["mastercard", "/card-brands/mastercard.svg"],
    ["jcb", null],
    [null, null],
  ])("puts the network logo before the saved card's text: %s", (brand, src) => {
    const { container } = render(<CardLabel brand={brand}>Card ending 4242</CardLabel>);
    expect(container.querySelector("img")?.getAttribute("src") || null).toBe(src);
    expect(container).toHaveTextContent("Card ending 4242");
  });
});
