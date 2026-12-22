// @vitest-environment jsdom
// The Insert Link sheet's search is a plain AND-match over name, url,
// keywords, and group label; grouping keeps the fixed group order and drops
// empty groups. These are the behaviors the composer relies on.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import InsertLinkSheet, { buildLinkGroups, linkMatchesQuery } from "./InsertLinkSheet";

const LINKS = [
  { key: "reschedule", category: "customer", name: "Reschedule link", url: "", keywords: "appointment move visit", dynamic: true },
  { key: "g-sarasota", category: "reviews", name: "Google review — Sarasota", url: "g.page/r/abc/review", keywords: "google stars" },
  { key: "quote", category: "booking", name: "Free quote (60 seconds)", url: "wavespestcontrol.com/quote/", keywords: "estimate price" },
  { key: "site-roach", category: "website", name: "Cockroach Control — Sarasota FL", url: "wavespestcontrol.com/cockroach-control-sarasota-fl/", keywords: null },
];

describe("linkMatchesQuery", () => {
  it("empty query matches everything", () => {
    for (const link of LINKS) expect(linkMatchesQuery(link, "")).toBe(true);
  });

  it("matches on name, url, keywords, and group label, case-insensitively", () => {
    expect(linkMatchesQuery(LINKS[1], "GOOGLE")).toBe(true);
    expect(linkMatchesQuery(LINKS[3], "cockroach-control")).toBe(true);
    expect(linkMatchesQuery(LINKS[0], "appointment")).toBe(true);
    expect(linkMatchesQuery(LINKS[0], "customer")).toBe(true); // group label
  });

  it("requires every term to hit (AND, not OR)", () => {
    expect(linkMatchesQuery(LINKS[1], "google sarasota")).toBe(true);
    expect(linkMatchesQuery(LINKS[1], "google venice")).toBe(false);
  });
});

describe("buildLinkGroups", () => {
  it("groups in fixed order and drops empty groups", () => {
    const groups = buildLinkGroups(LINKS, "", "all");
    expect(groups.map((g) => g.key)).toEqual(["customer", "reviews", "booking", "website"]);
  });

  it("a query narrows rows across all groups", () => {
    const groups = buildLinkGroups(LINKS, "sarasota", "all");
    expect(groups.map((g) => g.key)).toEqual(["reviews", "website"]);
    expect(groups[0].rows).toHaveLength(1);
  });

  it("a category chip narrows to that group only", () => {
    const groups = buildLinkGroups(LINKS, "", "booking");
    expect(groups).toHaveLength(1);
    expect(groups[0].rows[0].key).toBe("quote");
  });

  it("no matches yields no groups", () => {
    expect(buildLinkGroups(LINKS, "zebra", "all")).toEqual([]);
  });
});

describe("InsertLinkSheet 1-tap rows", () => {
  afterEach(() => cleanup());

  const rows = [
    { key: "review_request", category: "customer", name: "Review request", url: "", keywords: "rate", dynamic: true },
    { key: "referral", category: "customer", name: "Referral link", url: "", keywords: "refer", dynamic: true },
  ];

  it("is titled Quick Links and picks both Referral link and Review request in one tap with no Email/Both chooser", () => {
    const onPick = vi.fn();
    render(<InsertLinkSheet open onClose={() => {}} links={rows} onPick={onPick} />);
    expect(screen.getByText("Quick Links")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Referral link/ }));
    expect(onPick).toHaveBeenCalledWith(rows[1]);
    fireEvent.click(screen.getByRole("button", { name: /Review request/ }));
    expect(onPick).toHaveBeenLastCalledWith(rows[0]);
    expect(screen.queryByRole("group", { name: /Send Review request by/ })).not.toBeInTheDocument();
  });
});

describe("InsertLinkSheet codes, labels and emergency", () => {
  afterEach(() => cleanup());
  const label = { key: "label-1", category: "labels", name: "Alpha label", url: "https://x.example/a.pdf", keywords: "product label" };
  const pay = { key: "pay_balance", category: "customer", name: "Pay balance link", dynamic: true };
  const draw = (links, more = {}) => {
    const h = { onPick: vi.fn(), onCode: vi.fn(async () => "portal.example/l/abc") };
    render(<InsertLinkSheet open onClose={() => {}} links={links} {...h} {...more} />);
    return h;
  };

  it("a product label is found by name, picked as text, and shown as a code without asking the server", async () => {
    const h = draw([label]);
    fireEvent.click(screen.getByRole("button", { name: "Text Alpha label" }));
    expect(h.onPick).toHaveBeenCalledWith(label);
    fireEvent.click(screen.getByRole("button", { name: "Code Alpha label" }));
    expect(await screen.findByRole("img", { name: "QR code: Alpha label" })).toBeInTheDocument();
    expect(h.onCode).not.toHaveBeenCalled();
    expect(linkMatchesQuery(label, "alpha labels")).toBe(true);
  });

  it("a customer link's code is made once when asked, and Back returns to the list", async () => {
    const h = draw([pay]);
    fireEvent.click(screen.getByRole("button", { name: "Code Pay balance link" }));
    await screen.findByRole("img", { name: "QR code: Pay your balance" });
    expect(h.onCode).toHaveBeenCalledTimes(1);
    expect(h.onPick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back to Quick Links" }));
    expect(screen.getByRole("button", { name: "Text Pay balance link" })).toBeInTheDocument();
  });

  it("a codeOnly row has no Text, and a noCode row has no Code", async () => {
    const h = draw([{ ...pay, codeOnly: true }, { key: "estimate", category: "customer", name: "Latest estimate link", dynamic: true, noCode: true }]);
    expect(screen.queryByRole("button", { name: "Code Latest estimate link" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Text Pay balance link" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Code Pay balance link" }));
    await screen.findByRole("img", { name: "QR code: Pay your balance" });
    expect(h.onPick).not.toHaveBeenCalled();
  });

  it("Emergency is on top, opens the call screen and never puts anything in a message", () => {
    const h = draw([label], { emergency: { reporterId: null } });
    fireEvent.click(screen.getByRole("button", { name: "Open emergency numbers" }));
    expect(screen.getByRole("link", { name: "Call 911" })).toHaveAttribute("href", "tel:911");
    expect(h.onPick).not.toHaveBeenCalled();
  });

  it("without onCode (the email composer) rows have no Code and no Emergency", () => {
    render(<InsertLinkSheet open onClose={() => {}} links={[label]} onPick={() => {}} />);
    expect(screen.queryByRole("button", { name: /^Code/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open emergency numbers" })).not.toBeInTheDocument();
  });
});
