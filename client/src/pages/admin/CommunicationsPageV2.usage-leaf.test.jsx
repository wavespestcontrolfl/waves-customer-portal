// @vitest-environment jsdom
// The Communications usage-beacon leaf must always be slug-shaped (the
// tracking pipeline rejects underscores as identifier-ish).
import { describe, expect, it } from "vitest";
import { usageLeafFor } from "./CommunicationsPageV2";

describe("usageLeafFor", () => {
  it("passes plain tab keys through", () => {
    expect(usageLeafFor("sms")).toBe("sms");
    expect(usageLeafFor("emergency")).toBe("emergency");
    expect(usageLeafFor("events")).toBe("events");
    expect(usageLeafFor("triage")).toBe("triage");
  });

  it("canonicalizes underscore keys to the hyphenated slug shape", () => {
    expect(usageLeafFor("call_routing")).toBe("call-routing");
  });

  it("names every other tab by its own key", () => {
    expect(usageLeafFor("templates")).toBe("templates");
    expect(usageLeafFor("email_templates")).toBe("email-templates");
    expect(usageLeafFor("portal")).toBe("portal");
    expect(usageLeafFor("messenger")).toBe("messenger");
  });
});
