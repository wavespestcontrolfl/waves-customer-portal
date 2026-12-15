// composerAcceptsServerSender gates the home-line sender preselect (PR 3):
// SmsTab checks it before asking GET /admin/communications/sender AND again
// when the response lands, so a line staff picked or a draft started while
// the request was in flight is never overwritten.
import { describe, expect, it } from "vitest";
import { composerAcceptsServerSender, resolveThreadDeepLinkSender } from "./CommunicationsPageV2";

const fresh = { line: "+19412975749", body: "", attachmentCount: 0, loadedDraft: false };

describe("composerAcceptsServerSender", () => {
  it("accepts a fresh composer whose line is unchanged since the request", () => {
    expect(composerAcceptsServerSender(fresh, "+19412975749")).toBe(true);
    expect(composerAcceptsServerSender({ ...fresh, line: "" }, "")).toBe(true);
  });

  it("delayed response: staff changed the sending line meanwhile — keep theirs", () => {
    expect(composerAcceptsServerSender({ ...fresh, line: "+19412972606" }, "+19412975749")).toBe(false);
  });

  it("delayed response: staff started composing meanwhile — keep the line", () => {
    expect(composerAcceptsServerSender({ ...fresh, body: "On my way" }, "+19412975749")).toBe(false);
    expect(composerAcceptsServerSender({ ...fresh, attachmentCount: 1 }, "+19412975749")).toBe(false);
  });

  it("the automatic customer-sender line set meanwhile is initialization, not a staff pick", () => {
    expect(composerAcceptsServerSender({ ...fresh, line: "+19415550199", autoLine: "+19415550199" }, "")).toBe(true);
    expect(composerAcceptsServerSender({ ...fresh, line: "+19412972606", autoLine: "+19415550199" }, "")).toBe(false);
  });

  it("a recruiting / tech line set after the request is never replaced", () => {
    const officeLines = ["+19412975749", "+19412972817"];
    expect(composerAcceptsServerSender({ ...fresh, line: "+19415551234", autoLine: "+19415551234" }, "", officeLines)).toBe(false);
    expect(composerAcceptsServerSender({ ...fresh, line: "+19412975749", autoLine: "+19412975749" }, "", officeLines)).toBe(true);
    expect(composerAcceptsServerSender({ ...fresh, line: "" }, "", officeLines)).toBe(true);
  });

  it("a loaded draft keeps its own line", () => {
    expect(composerAcceptsServerSender({ ...fresh, loadedDraft: true }, "+19412975749")).toBe(false);
  });

  it("whitespace-only body still counts as fresh", () => {
    expect(composerAcceptsServerSender({ ...fresh, body: "   " }, "+19412975749")).toBe(true);
  });

  it("an explicit query fromNumber is never overwritten by /sender even when it is an office line", () => {
    const officeLines = ["+19412975749", "+19412972817"];
    expect(
      composerAcceptsServerSender(
        { ...fresh, line: "+19412972817", explicitLine: "+19412972817" },
        "+19412972817",
        officeLines,
      ),
    ).toBe(false);
  });
});

describe("resolveThreadDeepLinkSender", () => {
  it("honors a known explicit fromNumber query param over the thread's prior line", () => {
    expect(
      resolveThreadDeepLinkSender("?thread=cust-1&fromNumber=%2B19412972817", "+19412975749"),
    ).toEqual({ explicit: "+19412972817", chosen: "+19412972817" });
  });

  it("falls back to the thread's line when fromNumber is absent or unknown", () => {
    expect(resolveThreadDeepLinkSender("?thread=cust-1", "+19412975749")).toEqual({
      explicit: "",
      chosen: "+19412975749",
    });
    expect(
      resolveThreadDeepLinkSender("?thread=cust-1&fromNumber=%2B15550009999", "+19412975749"),
    ).toEqual({ explicit: "", chosen: "+19412975749" });
  });
});
