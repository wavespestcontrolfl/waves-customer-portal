// @vitest-environment jsdom
import React from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import LeadSourceCell from "./LeadSourceCell";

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
