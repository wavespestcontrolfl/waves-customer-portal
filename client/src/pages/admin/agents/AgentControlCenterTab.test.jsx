// @vitest-environment jsdom
// Agents → Overview: lanes and usage land together, every figure adds up the same usage rows, one search box answers
// for measures, periods, states and words, and the URL carries the view. Changing models is in AgentModelsTab.test.jsx.

import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../../utils/admin-fetch";
import AgentControlCenterTab from "./AgentControlCenterTab";
import { AREAS, makeData } from "./modelDraft.fixture";
import { RESULT } from "../../../../../server/services/agent-control/taxonomy";

const lane = (over) => ({ ledger: "call", unrecordableReason: null, status: "active", attentionReasons: [], continuity: "verified", ...over });
const LANES = [
  lane({ id: "sms_intent", name: "SMS intent", describe: "Works out what a text asks for", area: "sms", modelNow: "m1", backup: "m4", status: "attention", attentionReasons: [{ priority: "P1", kind: "error_rate", detail: "3 of 6 calls failed in the last hour" }] }),
  lane({ id: "sms_draft", name: "SMS draft", describe: "Drafts a reply", area: "sms", modelNow: "m1", backup: null }),
  lane({ id: "ib_admin", name: "Intelligence Bar", describe: "Answers the admin", area: "ib", modelNow: "m1", backup: "m4", continuity: "unchecked" }),
  lane({ id: "report_copy", name: "Report copy", describe: "Writes the visit report", area: "reports", modelNow: "m1", backup: null, status: "idle" }),
  lane({ id: "audit_deep", name: "Deep audit", describe: "Audits the books", area: "office", modelNow: "m1", backup: null, status: "idle", ledger: "unrecordable", unrecordableReason: "audio" }),
];
const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10));
const row = (id, model, day, over) => ({ lane: id, model, provider: "anthropic", t: DAYS[day], calls: 10, errors: 0, tokens: 1000, usd: 2, unpricedCalls: 0, ...over });
const ROWS = [
  row("sms_intent", "m1", 29, { errors: 3 }),
  row("sms_intent", "m4", 28, { tokens: 500, usd: 0.5 }),
  row("ib_admin", "m1", 29, { calls: 20, tokens: 4000, usd: 8 }),
  row("sms_draft", "m1", 5, { tokens: 9000, usd: 20 }), // only in the 30 days
  row("gone_lane", "m1", 29, { tokens: 7777, usd: 77 }), // not in the lane list any more
];
const MONTH = { window: { key: "30d", unit: "day", buckets: DAYS }, recording: true, costed: true, rows: ROWS };
const HOURS = { window: { key: "today", unit: "hour", buckets: ["2026-12-24T00", "2026-12-24T01"] }, recording: true, costed: true, rows: [{ ...row("ib_admin", "m1", 29, { tokens: 250, usd: 0.25 }), t: "2026-12-24T01" }] };

function serve({ month = MONTH, lanes = async () => ({ lanes: LANES }), runs = [] } = {}) {
  adminFetch.mockImplementation(async (path) => {
    if (path === "/admin/agents/control/lanes?window=7d") return lanes();
    if (path === "/admin/agents/control/usage?window=30d") return month;
    if (path === "/admin/agents/control/usage?window=today") return HOURS;
    if (path === "/admin/agents/models") return makeData();
    if (path.startsWith("/admin/agents/control/runs?")) return { runs };
    throw new Error(`unexpected fetch ${path}`);
  });
}

function LocationSpy() {
  return <output data-testid="search">{useLocation().search}</output>;
}
async function renderTab(entry = "/admin/agents?tab=overview", view = "areas") {
  render(<MemoryRouter initialEntries={[entry]}><AgentControlCenterTab areas={AREAS} view={view} /><LocationSpy /></MemoryRouter>);
  return screen.findByRole("searchbox", { name: "Search lanes, models and usage" });
}
const ask = (text) => fireEvent.change(screen.getByRole("searchbox"), { target: { value: text } });
// A chart is found by its gray line: a ranking names itself, and a run of days says how much of what.
const GRAY = { Tokens: /^\S+ tokens( by \w+)?, /, Cost: /^\$\S+( by \w+)?, /, Calls: /^\S+ calls?( by \w+)?, / };
const fig = async (name) => (await screen.findAllByText(GRAY[name] || new RegExp(`^${name}, `)))[0].closest(".waves-fig");
const urls = () => adminFetch.mock.calls.map(([p]) => p);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
beforeEach(() => { adminFetch.mockReset(); serve(); });

describe("Areas", () => {
  it("opens on what needs a look, then usage by area over 7 days, from the rows of known lanes only", async () => {
    await renderTab();
    const attention = await screen.findByRole("region", { name: "Needs attention" });
    expect(within(attention).getAllByRole("button")).toHaveLength(1);
    expect(within(attention).getByText("3 of 6 calls failed in the last hour")).toHaveClass("text-alert-fg");
    const cost = await fig("Cost by area");
    expect(cost).toHaveTextContent("$10.50");
    expect(within(cost).getByRole("heading", { name: "76% of the cost goes to Intelligence Bar" })).toBeInTheDocument();
    expect(within(cost).getAllByRole("button").map((b) => b.textContent)).toEqual(["Intelligence Bar$8.00", "SMS & messaging$2.50"]);
    expect(await fig("Failed calls by area")).toHaveTextContent("7.5%");
    expect(urls()).not.toContain("/admin/agents/control/usage?window=today");
  });

  it("an area row opens that area's lanes and Back returns", async () => {
    await renderTab();
    fireEvent.click(within(await fig("Cost by area")).getByRole("button", { name: /^SMS & messaging/ }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=overview&area=sms");
    const list = screen.getByRole("region", { name: "SMS & messaging" });
    expect(within(list).getAllByRole("button")).toHaveLength(2);
    expect(within(list).getByRole("button", { name: /^SMS intent/ })).toHaveTextContent("20 calls");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await fig("Cost by area")).toBeInTheDocument();
  });

  it("without any records lists the lanes, and says when calls are not being counted", async () => {
    serve({ month: { ...MONTH, recording: false, costed: false, rows: [] } });
    await renderTab();
    expect(await screen.findByText("New calls are not being counted.")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Lanes" })).getAllByRole("button")).toHaveLength(5);
    expect(screen.queryByText(/^Cost by area/)).toBeNull();
  });
});

describe("Models", () => {
  it("adds up to the same totals as Areas, and lists every model a lane can use", async () => {
    await renderTab("/admin/agents?tab=models", "models");
    expect(await fig("Tokens")).toHaveTextContent("5.5K");
    expect(await fig("Cost")).toHaveTextContent("$10.50");
    const byModel = await fig("Tokens by model");
    expect(within(byModel).getByRole("heading", { name: "91% of the tokens go to Claude Opus 4.8" })).toBeInTheDocument();
    expect(within(byModel).getAllByRole("button").map((b) => b.textContent)).toEqual(["Claude Opus 4.85K", "GPT-5.6 Luna500"]);
  });

  it("a model's page shows its charts, its lanes and the lanes it backs up, second backups included", async () => {
    const data = makeData();
    data.lanes[3].retry = { ...data.lanes[0].fallback, model: "m3", unpinnedModel: "m3" };
    const plain = adminFetch.getMockImplementation();
    adminFetch.mockImplementation(async (path) => (path === "/admin/agents/models" ? data : plain(path)));
    await renderTab("/admin/agents?tab=models", "models");
    const quiet = await within(await fig("Tokens by model")).findByRole("button", { name: /GPT-5.6 Terra/ });
    expect(quiet).toHaveTextContent("Backup");
    fireEvent.click(quiet);
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=models&model=m3");
    expect(within(screen.getByRole("region", { name: "Backup for" })).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Move" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Lanes" })).toBeNull();
  });
});

describe("Models, by area", () => {
  it("a ?area= link counts that area's lanes alone, says which, and Back shows them all", async () => {
    await renderTab("/admin/agents?tab=models&area=sms", "models");
    expect(await screen.findByRole("heading", { name: "SMS & messaging" })).toBeInTheDocument();
    expect(await fig("Tokens")).toHaveTextContent("1.5K");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await fig("Tokens")).toHaveTextContent("5.5K");
  });

  it("with nothing recorded every configured model can still be opened and moved", async () => {
    serve({ month: { ...MONTH, rows: [] } });
    await renderTab("/admin/agents?tab=models", "models");
    fireEvent.click(await screen.findByRole("button", { name: /^Claude Opus 4.8/ }));
    expect(await screen.findByRole("button", { name: "Move" })).toBeInTheDocument();
  });
});

describe("Search", () => {
  it("a page opened from a search keeps its period, and Back returns to 7 days", async () => {
    await renderTab("/admin/agents?tab=models", "models");
    await fig("Tokens");
    ask("tokens 30 days");
    fireEvent.click(within(await fig("Tokens by model")).getByRole("button", { name: /^Claude Opus 4.8/ }));
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(await fig("Tokens")).toHaveTextContent("14K tokens by day, last 30 days");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await fig("Tokens")).toHaveTextContent("5.5K tokens by day, last 7 days");
  });

  it("answers a measure over a period, and reads today's hours only when asked", async () => {
    await renderTab();
    await fig("Cost by area");
    ask("tokens 30 days");
    expect(await fig("Tokens")).toHaveTextContent("14.5K");
    const box = screen.getByRole("searchbox");
    box.focus();
    ask("tokens today");
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(box).toHaveFocus(); // the keyboard stays up while the hours load
    await waitFor(async () => expect(await fig("Tokens")).toHaveTextContent("250"));
    expect(urls().filter((p) => p.endsWith("window=today"))).toHaveLength(1);
    ask("");
    expect(await fig("Cost by area")).toHaveTextContent("$10.50");
  });

  it("a model with no calls answers for itself, and lane and model words together count only those calls", async () => {
    await renderTab();
    await fig("Cost by area");
    ask("luna tokens today");
    const luna = within(await fig("Tokens by model")).getByRole("button", { name: /^GPT-5.6 Luna/ });
    expect(luna).toHaveTextContent("Backup");
    expect(screen.queryByText("250")).toBeNull(); // Intelligence Bar's tokens, on the model Luna backs up
    ask("sms intent luna tokens");
    expect(await fig("Tokens")).toHaveTextContent("500 tokens by day, last 7 days");
    ask("sms intent tokens");
    expect(await fig("Tokens")).toHaveTextContent("1.5K tokens by day, last 7 days");
  });

  it("inside an area counts that area alone, through to the model it opens", async () => {
    await renderTab("/admin/agents?tab=overview&area=sms");
    await screen.findByRole("region", { name: "SMS & messaging" });
    ask("tokens");
    expect(screen.getByRole("heading", { name: "SMS & messaging" })).toBeInTheDocument();
    expect(await fig("Tokens")).toHaveTextContent("1.5K");
    fireEvent.click(within(await fig("Tokens by model")).getByRole("button", { name: /^Claude Opus 4.8/ }));
    expect(screen.getByTestId("search")).toHaveTextContent("area=sms&model=m1");
  });

  it("measures a change on the same lanes it counts", async () => {
    // SMS is steady; Intelligence Bar and a lane that is gone both jump on the same model.
    const jump = (i) => (i >= 22 ? 900 : 10);
    const rows = DAYS.flatMap((_, i) => [row("sms_draft", "m1", i), row("ib_admin", "m1", i, { calls: jump(i) }), row("gone_lane", "m1", i, { calls: jump(i) * 9 })]);
    serve({ month: { ...MONTH, rows } });
    await renderTab("/admin/agents?tab=models&area=sms", "models");
    expect(await fig("Calls")).toHaveTextContent("Calls held steady70 calls by day");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await fig("Calls")).toHaveTextContent("Calls are up 4450%");
  });

  it("idle means no calls in the period asked for, and never a lane whose calls cannot be counted", async () => {
    await renderTab();
    await fig("Cost by area");
    const idle = async (text) => {
      ask(text);
      const results = await screen.findByRole("region", { name: "Results" });
      return within(results).getAllByRole("button").map((b) => b.querySelector(".text-16").textContent);
    };
    expect(await idle("idle 7 days")).toEqual(["SMS draft", "Report copy"]);
    expect(await idle("idle 30 days")).toEqual(["Report copy"]);
  });

  it("names a model first, else the lanes the words match", async () => {
    await renderTab();
    await fig("Cost by area");
    ask("luna cost");
    expect(await fig("Cost")).toHaveTextContent("$0.50");
    ask("bar cost");
    expect(await fig("Cost")).toHaveTextContent("$8.00");
    expect(within(screen.getByRole("region", { name: "Lanes" })).getAllByRole("button")).toHaveLength(1);
    ask("nosuchthing cost");
    expect(screen.getByText("Nothing matches.")).toBeInTheDocument();
  });

  it.each([
    ["no backup", ["SMS draft", "Report copy", "Deep audit"]],
    ["messaging reply", ["SMS draft"]],
    ["luna", ["SMS intent", "Intelligence Bar"]],
    ["locked", ["Deep audit"]],
    ["unchecked", ["Intelligence Bar"]],
    ["failing", ["SMS intent"]],
    ["sms no backup", ["SMS draft"]],
  ])("%j lists the lanes it means", async (text, names) => {
    await renderTab();
    await fig("Cost by area");
    await waitFor(() => expect(urls()).toContain("/admin/agents/models"));
    await act(async () => {});
    ask(text);
    const results = await screen.findByRole("region", { name: "Results" });
    expect(within(results).getAllByRole("button").map((b) => b.querySelector(".text-16").textContent)).toEqual(names);
  });
});

describe("Lane sheet", () => {
  it("words every outcome the server can send, with failures in red", async () => {
    serve({ runs: RESULT.map((result) => ({ key: result, lifecycle: "terminal", result, startedAt: "2026-12-24T15:00:00Z" })) });
    await renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /^SMS intent/ }));
    const runs = (await screen.findByRole("heading", { name: "Runs" })).parentElement;
    const words = within(runs).getAllByRole("listitem").map((li) => li.lastChild);
    expect(words.map((w) => w.textContent)).toEqual(["Done", "Failed", "Timed out", "Stopped", "Out of budget"]);
    expect(words.map((w) => w.classList.contains("text-alert-fg"))).toEqual([false, true, true, false, true]);
  });

  it("leads with the failed calls, then the model and the latest runs", async () => {
    serve({ runs: [{ key: "r1", lifecycle: "terminal", result: "errored", startedAt: "2026-12-24T15:00:00Z" }] });
    await renderTab();
    fireEvent.click(await screen.findByRole("button", { name: /^SMS intent/ }));
    const sheet = await screen.findByRole("dialog", { name: "SMS intent details" });
    const calls = within(sheet).getByRole("heading", { name: "3 of 20 calls failed" }).closest(".waves-fig");
    expect(calls).toHaveTextContent("Calls by day, last 7 days, failed ones in red");
    expect(within(calls).getByRole("listitem", { name: /10, 3 failed/ })).toBeInTheDocument();
    expect(await within(sheet).findByText("Failed")).toBeInTheDocument();
    expect(await within(sheet).findByRole("button", { name: "Change Backup" })).toBeInTheDocument();
    expect(urls()).toContain("/admin/agents/control/runs?lane=sms_intent&limit=4");
  });

  it("says why a lane has no numbers instead of showing zeros", async () => {
    await renderTab("/admin/agents?tab=overview&area=office");
    fireEvent.click(await screen.findByRole("button", { name: /^Deep audit/ }));
    expect(within(await screen.findByRole("dialog")).getByText("Audio calls are not counted.")).toBeInTheDocument();
  });

  it("leaves cost out when none of the calls has a price", async () => {
    serve({ month: { ...MONTH, rows: [row("sms_draft", "m1", 29, { usd: null, unpricedCalls: 10 })] } });
    await renderTab("/admin/agents?tab=overview&area=sms");
    fireEvent.click(await screen.findByRole("button", { name: /^SMS draft/ }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByRole("heading", { name: "1K tokens used" })).toBeInTheDocument();
    expect(within(sheet).queryByText(GRAY.Cost)).toBeNull();
  });
});

describe("Reads", () => {
  it("a failed first read offers Retry; a failed refresh keeps the screen", async () => {
    let fail = true;
    serve({ lanes: async () => { if (fail) throw new Error("offline"); return { lanes: LANES }; } });
    await renderTab();
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await fig("Cost by area")).toBeInTheDocument();
    fail = true;
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    expect(await fig("Cost by area")).toBeInTheDocument();
  });
});

describe("Chart motion", () => {
  it("waits empty off screen, grows when it comes on, and again when swiped back to", async () => {
    const seen = new Map();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb) { this.cb = cb; }
      observe(el) { seen.set(el, this.cb); }
      disconnect() {}
    });
    const showing = (el, part) => act(() => seen.get(el)([{ isIntersecting: part > 0, intersectionRect: { width: 100 * part }, boundingClientRect: { width: 100 } }]));
    await renderTab();
    const tokens = await fig("Tokens by area");
    expect(tokens).toHaveAttribute("data-grow", "wait");
    showing(tokens, 0.1);
    expect(tokens).toHaveAttribute("data-grow", "wait");
    showing(tokens, 0.9);
    expect(tokens).toHaveAttribute("data-grow", "go");
    showing(tokens, 0.5); // half way: no flicker
    expect(tokens).toHaveAttribute("data-grow", "go");
    showing(tokens, 0.1);
    expect(tokens).toHaveAttribute("data-grow", "wait");
    // The words never wait for the bars.
    expect(tokens).toHaveTextContent("5.5K");
  });
});
