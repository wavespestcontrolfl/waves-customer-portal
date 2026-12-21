// @vitest-environment jsdom
// Control center (agent-control PR B): one read per (area, window, status)
// from the URL, server counts on the status chips (never the visible rows),
// lane cards with the server's numbers and a dash + reason for anything it
// cannot show, the attention list only on the attention filter, the basis
// notes, and the alert colour only where the server says attention.

import React from "react";
import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../../utils/admin-fetch";
import AgentControlCenterTab from "./AgentControlCenterTab";
import { metricCells } from "./LaneCard";

const AREAS = [
  { key: "sms", label: "SMS & messaging" },
  { key: "calls", label: "Calls" },
];

const spark7 = (calls) => ["2026-08-29", "2026-08-30", "2026-08-31", "2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"].map((t, i) => ({ t, calls: i === 6 ? calls : 0, errors: 0 }));

const lane = (over) => ({
  id: "sms_draft",
  name: "SMS reply draft",
  describe: "Drafts the reply to an inbound text",
  area: "sms",
  modelNow: "claude-sonnet-5",
  backup: "gpt-5.6-terra",
  continuity: "judged",
  maturity: "M3",
  riskTier: 2,
  sideEffectClass: "customer_visible",
  ledger: "call",
  unrecordableReason: null,
  status: "active",
  calls: 6,
  okRate: 0.667,
  fallbackRate: 0.5,
  p50LatencyMs: 700,
  p95LatencyMs: 9000,
  tokens: { input: 600, cachedInput: 0, cacheWrite: 33, output: 120, reasoning: 0, unknownRows: 0 },
  estCostUsd: null,
  lastActiveAt: "2026-09-04T21:00:00.000Z",
  deltaVsPrior: { calls: 5, okRate: -0.333 },
  attention: { p0: 0, p1: 0, p2: 0, p3: 0 },
  attentionReasons: [],
  spark: spark7(6),
  runs: null,
  cost: null,
  verification: null,
  ...over,
});

const PAYLOAD = {
  generatedAt: "2026-09-04T21:30:00.000Z",
  phases: { ledger: true, runs: false, cost: false, verification: false },
  basis: { source: "llm_dispatch_log", rowKinds: ["call", "session_turn"], workloads: ["live"], sessions: "per_turn", ledgerRecording: true, chainRecording: true, priorAvailable: true, window: { key: "7d", unit: "day" } },
  counts: { all: 3, active: 1, attention: 1, idle: 1 },
  lanes: [
    lane(),
    lane({ id: "sms_intent", name: "SMS intent", describe: "Classifies an inbound text", status: "attention", calls: 6, okRate: 0.5, attention: { p0: 0, p1: 1, p2: 0, p3: 0 }, attentionReasons: [{ priority: "P1", kind: "error_rate", detail: "3 of 6 calls failed in the last hour" }] }),
    lane({ id: "transcription", name: "Call transcription", describe: "Transcribes a recording", area: "calls", ledger: "unrecordable", unrecordableReason: "audio", status: "idle", calls: 0, okRate: null, fallbackRate: null, p50LatencyMs: null, p95LatencyMs: null, tokens: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0, unknownRows: 0 }, lastActiveAt: null, deltaVsPrior: { calls: 0, okRate: null }, spark: spark7(0), continuity: "unchecked" }),
  ],
};

function LocationSpy() {
  return <output data-testid="search">{useLocation().search}</output>;
}

function renderTab(entry = "/admin/agents?tab=overview", props = {}) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/admin/agents"
          element={
            <>
              <AgentControlCenterTab areas={AREAS} {...props} />
              <LocationSpy />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(cleanup);
beforeEach(() => {
  adminFetch.mockReset();
  adminFetch.mockImplementation(async () => PAYLOAD);
});

describe("AgentControlCenterTab", () => {
  it("reads once per URL scope and renders the server counts, a compact card, and the rest in the detail sheet", async () => {
    renderTab("/admin/agents?tab=overview&area=sms&window=today&status=attention");
    expect(await screen.findByText("SMS reply draft")).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/control/lanes?window=today&status=attention&area=sms");

    // counts are the server's for the scope, not the rendered rows
    const strip = screen.getByRole("group", { name: "Lane status" });
    expect(within(strip).getByRole("button", { name: /^All/ })).toHaveTextContent("3");
    expect(within(strip).getByRole("button", { name: /Needs attention/ })).toHaveTextContent("1");
    expect(within(strip).getByRole("button", { name: /^Idle/ })).toHaveTextContent("1");

    // an active lane's card: three numbers as sent, the model, nothing dashed with a phase reason
    const card = screen.getByText("SMS reply draft").closest("[data-lane]");
    expect(card).toHaveAttribute("data-status", "active");
    expect(within(card).getByText("6")).toBeInTheDocument();
    expect(within(card).getByText("700 ms")).toBeInTheDocument();
    expect(within(card).getByText("33%")).toBeInTheDocument();
    expect(within(card).getByText("claude-sonnet-5")).toBeInTheDocument();
    expect(screen.queryByText(/arrives with/)).toBeNull();
    // the sheet carries the detail and the two ways on
    fireEvent.click(within(card).getByRole("button"));
    const sheet = await screen.findByRole("dialog", { name: "SMS reply draft details" });
    expect(within(sheet).getByText("+5 vs prior")).toBeInTheDocument();
    expect(within(sheet).getByText("p95 9.0 s")).toBeInTheDocument();
    expect(within(sheet).getByText("fallback 50%")).toBeInTheDocument();
    expect(within(sheet).getByText("gpt-5.6-terra")).toBeInTheDocument();
    expect(within(sheet).getByText("Judged")).toBeInTheDocument();
    expect(within(sheet).queryByRole("list", { name: "Attention reasons" })).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Change model" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=models&lane=sms_draft");
    // scoped to one area: the calls-area lane is not grouped in
    expect(screen.queryByText("Call transcription")).toBeNull();
  });

  it("dashes every ledger metric of an unrecordable lane with the policy reason", async () => {
    renderTab("/admin/agents?tab=overview");
    const audio = (await screen.findByText("Call transcription")).closest("[data-lane]");
    expect(within(audio).getAllByText("—")).toHaveLength(3);
    fireEvent.click(within(audio).getByRole("button"));
    const sheet = await screen.findByRole("dialog", { name: "Call transcription details" });
    expect(within(sheet).getByText("audio — no per-call row")).toBeInTheDocument();
    expect(within(sheet).getAllByText("not recorded")).toHaveLength(2);
    expect(within(sheet).getByText("No activity in this window")).toBeInTheDocument();
    expect(within(sheet).getByText("Unchecked")).toBeInTheDocument();
    // the card focused itself before opening, so closing the sheet returns focus to it (WebKit)
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(within(audio).getByRole("button")).toHaveFocus());
  });

  it("marks an attention lane with the server's reason and keeps red off the others", async () => {
    renderTab("/admin/agents?tab=overview&status=attention");
    await screen.findByText("SMS intent");
    const card = document.querySelector('[data-lane="sms_intent"]');
    expect(card).toHaveAttribute("data-status", "attention");
    expect(card.className).toContain("border-l-alert-fg");
    expect(within(card).getByText("3 of 6 calls failed in the last hour")).toBeInTheDocument();
    // the active chip is the alert variant only here: attention, active, count > 0
    const strip = screen.getByRole("group", { name: "Lane status" });
    expect(within(strip).getByRole("button", { name: /Needs attention/ }).className).toContain("bg-alert-bg");
    expect(within(strip).getByRole("button", { name: /^All/ }).className).not.toContain("alert");
    const other = screen.getByText("SMS reply draft").closest("[data-lane]");
    expect(other.className).not.toContain("alert");
    expect(other.innerHTML).not.toContain("alert");
    fireEvent.click(within(card).getByRole("button"));
    const sheet = await screen.findByRole("dialog", { name: "SMS intent details" });
    expect(within(sheet).getByRole("list", { name: "Attention reasons" })).toHaveTextContent("3 of 6 calls failed in the last hour");
  });

  it("lets only the newest scope's response paint: a slower earlier read never overwrites it", async () => {
    renderTab("/admin/agents?tab=overview");
    await screen.findByText("SMS reply draft");
    // the next read (Idle) hangs; the one after it (All) answers at once
    let resolveSlow;
    adminFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }));
    adminFetch.mockImplementationOnce(async () => ({ ...PAYLOAD, counts: { ...PAYLOAD.counts, all: 7 } }));
    fireEvent.click(screen.getByRole("button", { name: /^Idle/ }));
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    const summary = () => screen.getByRole("button", { name: /^All/ }).textContent;
    await screen.findAllByText("7");
    expect(summary()).toBe("All7");
    resolveSlow({ ...PAYLOAD, counts: { ...PAYLOAD.counts, all: 99 }, lanes: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(summary()).toBe("All7");
    expect(screen.queryAllByText("99")).toHaveLength(0);
    expect(screen.getByText("SMS reply draft")).toBeInTheDocument();
  });

  it("never shows the previous scope's lanes under new controls: a slow or failed read leaves them cleared", async () => {
    renderTab("/admin/agents?tab=overview");
    await screen.findByText("SMS reply draft");
    let resolveSlow;
    adminFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: /^Idle/ }));
    // the "All" payload is gone at once; the controls stay so a second click needs no wait
    expect(screen.queryByText("SMS reply draft")).not.toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Idle/ })).toBeInTheDocument();
    resolveSlow({ ...PAYLOAD, counts: { all: 1, active: 0, attention: 0, idle: 1 }, lanes: [PAYLOAD.lanes[2]] });
    await screen.findByText("Call transcription");
    expect(screen.queryByText("SMS reply draft")).not.toBeInTheDocument();
    // a failed read for the next scope shows the error, not the Idle lanes
    adminFetch.mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
    expect(screen.queryByText("Call transcription")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^All/ })).toHaveTextContent(/^All$/);
  });

  it("writes ?status= and ?window= to the URL (defaults never litter it) and refetches", async () => {
    renderTab("/admin/agents?tab=overview");
    await screen.findByText("SMS reply draft");
    fireEvent.click(screen.getByRole("button", { name: /^Idle/ }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=overview&status=idle");
    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=overview&status=idle&window=30d");
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?tab=overview");
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/control/lanes?window=7d&status=idle");
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/control/lanes?window=30d&status=idle");
    expect(adminFetch).toHaveBeenLastCalledWith("/admin/agents/control/lanes?window=7d&status=all");
  });

  it("explains the basis when a recorder is off or no prior window exists", async () => {
    adminFetch.mockImplementation(async () => ({
      ...PAYLOAD,
      basis: { ...PAYLOAD.basis, ledgerRecording: false, chainRecording: false, priorAvailable: false },
      lanes: [lane({ fallbackRate: null, deltaVsPrior: null })],
      counts: { all: 1, active: 1, attention: 0, idle: 0 },
    }));
    renderTab();
    const card = (await screen.findByText("SMS reply draft")).closest("[data-lane]");
    expect(screen.getByText(/The call ledger is not recording/)).toBeInTheDocument();
    expect(screen.getByText(/fallback rates are not available/)).toBeInTheDocument();
    expect(screen.getByText(/No prior window to compare with/)).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button"));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("fallback — (chain recorder off)")).toBeInTheDocument();
    // never a cross-provider total: input and output, the two counts every provider agrees on
    expect(within(sheet).getByText("600 in · 120 out")).toBeInTheDocument();
  });

  it("shows the fetch error with a retry action", async () => {
    adminFetch.mockRejectedValueOnce(new Error("boom"));
    renderTab("/admin/agents?tab=overview");
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("SMS reply draft")).toBeInTheDocument();
  });
});

describe("metricCells", () => {
  it("dashes with the honest reason for every missing number", () => {
    const cells = metricCells(lane({ calls: 0, okRate: null, p50LatencyMs: null, p95LatencyMs: null, tokens: null, deltaVsPrior: null }), { chainRecording: true });
    expect(cells.map((c) => c.label)).toEqual(["Calls", "Duration", "Errors"]);
    expect(cells[0]).toEqual({ label: "Calls", value: "0", sub: null });
    expect(cells[1].reason).toBe("no calls in window");
    expect(cells[2].reason).toBe("no calls in window");
    const unknown = metricCells(lane({ calls: 2, okRate: null, tokens: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0, unknownRows: 2 }, deltaVsPrior: null }), {});
    expect(unknown[0].sub).toBe("2 without usage");
    expect(unknown[2].reason).toBe("no outcome recorded");
  });

  it("shows the estimated cost only once the cost phase sends one, and says what it could not price", () => {
    // no cost phase: no Cost cell at all
    expect(metricCells(lane(), {}).map((c) => c.label)).not.toContain("Cost");
    const priced = { cost: { source: "openrouter_list_prices", estimate: true, priced: true, pricesFetchedAt: "2026-09-01T11:40:00.000Z" } };
    expect(metricCells(lane({ estCostUsd: 3.4567, unpricedCalls: 0 }), priced)[3]).toEqual({ label: "Cost", value: "$3.46", sub: "estimate" });
    expect(metricCells(lane({ estCostUsd: 0.004, unpricedCalls: 2 }), priced)[3]).toEqual({ label: "Cost", value: "< $0.01", sub: "est. · 2 unpriced" });
    expect(metricCells(lane({ estCostUsd: 0, unpricedCalls: 0 }), priced)[3].value).toBe("$0.00");
    // phase on but nothing to show: the reason names why
    expect(metricCells(lane({ ledger: "unrecordable", unrecordableReason: "audio" }), priced)[3].reason).toBe("not in the ledger");
    expect(metricCells(lane(), { cost: { ...priced.cost, priced: false } })[3].reason).toBe("waiting for the first price pull");
  });
});
