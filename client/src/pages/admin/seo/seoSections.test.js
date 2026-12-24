import { describe, expect, it } from "vitest";
import {
  LINKS_SECTIONS,
  SEO_SECTIONS,
  resolveSeoView,
  seoSearch,
  seoUsageTab,
} from "./seoSections";

const at = (search) => resolveSeoView(new URLSearchParams(search));

describe("SEO sections", () => {
  it("names every section and every part of Links in one word", () => {
    for (const { label } of [...SEO_SECTIONS, ...LINKS_SECTIONS]) {
      expect(label).toMatch(/^[A-Z][a-z]+$/);
    }
  });

  it("opens the dashboard when the address names no view", () => {
    expect(at("")).toEqual({ view: "dashboard", linksTab: "overview" });
  });

  it.each(SEO_SECTIONS.map((section) => section.key))("opens %s by its own name", (key) => {
    expect(at(`view=${key}`).view).toBe(key);
  });

  it.each([
    ["workspace=command", "dashboard"],
    ["workspace=strategy", "refresh-audit"],
    ["workspace=performance", "rankings-monitor"],
    ["workspace=authority", "backlinks"],
    ["workspace=technical", "site-audit"],
    ["workspace=measurement", "analytics"],
    ["workspace=performance&view=funnel", "rankings-monitor"],
    ["workspace=command&view=advisor", "advisor"],
    ["workspace=authority&view=backlinks", "backlinks"],
  ])("keeps the old group link %s working", (search, view) => {
    expect(at(search).view).toBe(view);
  });

  it.each(["rankings", "ai-overview", "actions", "content-qa", "url-intel", "indexation"])(
    "opens the dashboard for the retired view %s, whatever group it names",
    (view) => {
      expect(at(`workspace=technical&view=${view}`).view).toBe("dashboard");
    },
  );

  it.each(["unknown", "constructor", "__proto__", "toString"])(
    "opens the dashboard for the made-up group %s",
    (group) => {
      expect(at(`workspace=${group}`).view).toBe("dashboard");
      expect(at(`workspace=${group}&view=${group}`).view).toBe("dashboard");
    },
  );

  it("reads the part of Links only on Links, and only a real part", () => {
    expect(at("view=backlinks&linksTab=citations").linksTab).toBe("citations");
    expect(at("view=backlinks&linksTab=constructor").linksTab).toBe("overview");
    expect(at("view=analytics&linksTab=citations").linksTab).toBe("overview");
  });
});

describe("SEO addresses", () => {
  const search = (from, ...rest) => seoSearch(new URLSearchParams(from), ...rest);

  it("drops the old group and keeps unrelated parameters in place", () => {
    expect(search("workspace=command&view=dashboard&source=audit", "advisor")).toBe(
      "?view=advisor&source=audit",
    );
  });

  it("carries the part of Links, except Overview, and drops it on leaving Links", () => {
    expect(search("view=backlinks", "backlinks", "citations")).toBe(
      "?view=backlinks&linksTab=citations",
    );
    expect(search("view=backlinks&linksTab=citations", "backlinks", "overview")).toBe(
      "?view=backlinks",
    );
    expect(search("view=backlinks&linksTab=citations", "analytics")).toBe("?view=analytics");
  });
});

describe("SEO usage name", () => {
  it("records the part of Links on screen, and the view everywhere else", () => {
    expect(seoUsageTab({ view: "backlinks", linksTab: "overview" })).toBe("backlinks");
    expect(seoUsageTab({ view: "backlinks", linksTab: "agent" })).toBe("agent");
    expect(seoUsageTab({ view: "geo-grid", linksTab: "overview" })).toBe("geo-grid");
  });
});
