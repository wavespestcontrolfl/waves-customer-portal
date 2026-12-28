// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AREAS, makeData } from "./agents/modelDraft.fixture";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../utils/admin-fetch";
import AgentControlCenterTab from "./agents/AgentControlCenterTab";

afterEach(cleanup);

// The hook has no screen of its own: these drive it where the owner does, from a lane's sheet and a model's page.
const laneRead = ({ id, name, describe: what, area, primary, continuity }) => ({ id, name, describe: what, area, continuity, modelNow: primary.model, status: "active", ledger: "call", attentionReasons: [] });
const USAGE = { window: { key: "30d", unit: "day", buckets: ["2026-12-23", "2026-12-24"] }, recording: true, costed: true, rows: [] };

function serve({ models = async () => makeData(), search = { newest: [], results: [], unavailable: [] }, probe = (b) => ({ ok: true, provider: b.provider, id: b.id }), lanes } = {}) {
  adminFetch.mockImplementation(async (path, init) => {
    if (path === "/admin/agents/models") return models();
    if (path.startsWith("/admin/agents/models/search")) return typeof search === "function" ? search(path) : search;
    if (path === "/admin/agents/models/probe") return probe(JSON.parse(init.body));
    if (path.startsWith("/admin/agents/control/lanes")) return { lanes: (lanes || makeData().lanes).map(laneRead) };
    if (path.startsWith("/admin/agents/control/usage")) return USAGE;
    if (path.startsWith("/admin/agents/control/runs")) return { runs: [] };
    throw new Error(`unexpected fetch ${path}`);
  });
}
const withData = (edit) => async () => { const data = makeData(); edit(data); return data; };

beforeEach(() => {
  adminFetch.mockReset();
  serve();
});

const readsOf = (path) => adminFetch.mock.calls.filter(([p]) => p === path).length;
const modelReads = () => readsOf("/admin/agents/models");

function renderTab(entry = "/admin/agents?tab=overview", view = "areas") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <AgentControlCenterTab areas={AREAS} view={view} />
    </MemoryRouter>,
  );
}
async function openLane(name) {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
  return screen.findByRole("dialog", { name: `${name} details` });
}
async function openPicker(name, leg = "Runs on") {
  const sheet = await openLane(name);
  fireEvent.click(await within(sheet).findByRole("button", { name: `Change ${leg}` }));
  return screen.findByRole("dialog");
}
// Picks the first model offered; the review opens on its own.
async function draftFirst(name, leg) {
  fireEvent.click(within(await openPicker(name, leg)).getAllByRole("button", { name: "Use" })[0]);
  await screen.findByRole("button", { name: "Copy env lines" });
}
const closeDialog = () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^(Close|Cancel)$/ }));
const envBlock = () => [...document.querySelectorAll("pre")].map((e) => e.textContent).join("\n");

describe("useModelChanges, from the Overview", () => {
  it("does not refresh while a picker or unsaved model draft is open", async () => {
    renderTab();
    const dialog = await openPicker("SMS intent");
    expect(modelReads()).toBe(1);
    fireEvent(window, new Event("focus"));
    expect(modelReads()).toBe(1);
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    await screen.findByText(/lanes move after restart/);
    fireEvent(window, new Event("focus"));
    expect(modelReads()).toBe(1);
  });

  it("a locked lane says why and offers no change", async () => {
    renderTab();
    const sheet = await openLane("Deep audit");
    expect(await within(sheet).findByText("Locked: pinned by ruling")).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: /Change/ })).toBeNull();
  });

  it("a ?lane= link opens that lane's picker once", async () => {
    renderTab("/admin/agents?tab=models&lane=sms_intent", "models");
    expect(within(await screen.findByRole("dialog")).getByText("SMS intent")).toBeInTheDocument();
    closeDialog();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("picking a model for a lane drafts the shared setting and opens the review on its env line", async () => {
    renderTab();
    const dialog = await openPicker("SMS intent");
    expect(within(dialog).getByText("Claude Opus 5")).toBeInTheDocument();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    expect(await screen.findByText("MODEL_FLAGSHIP=m2")).toBeInTheDocument();
    expect(readsOf("/admin/agents/models/probe")).toBe(1);
    // The selector moves every unpinned follower: SMS intent, SMS draft, Deep audit.
    expect(screen.getByText(/lanes move after restart/)).toHaveTextContent(/^3 lanes move after restart$/);
    // Two of the moving lanes have nothing to degrade to: the dialog says so instead of promising a backup.
    expect(screen.getByText(/No backup for SMS draft, Deep audit/)).toBeInTheDocument();
    expect(screen.queryByText(/Every moving lane keeps its backup/)).toBeNull();
    closeDialog();
    expect(screen.getAllByText("Changing")).toHaveLength(3);
  });

  it("drops the pending bar into the shell's bottom padding so list rows never show under it", async () => {
    // .admin-main pads its bottom (MAIN_PADDING in AdminLayoutV2.jsx): on desktop the whole padding, on a phone the
    // part past the 56px tab bar. A bottom-0 bar pinned above that padding and list rows showed through.
    const shell = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../components/AdminLayoutV2.jsx"), "utf8");
    const padding = shell.match(/const MAIN_PADDING = \[\s*\{ top: \d+, bottom: (\d+), x: \d+ \},\s*\{ top: "[^"]*", bottom: "calc\(56px \+ env\(safe-area-inset-bottom\) \+ (\d+)px\)"/);
    expect(padding, "MAIN_PADDING in AdminLayoutV2.jsx").not.toBeNull();
    const [, desktop, phone] = padding;
    renderTab();
    await draftFirst("SMS intent");
    const bar = screen.getByText(/lanes move after restart/).closest(".sticky");
    expect(bar).toHaveClass(`bottom-[-${phone}px]`, `md:bottom-[-${desktop}px]`);
    expect(bar).not.toHaveClass("bottom-0");
    // On a phone the tab bar below it already clears the home indicator.
    expect(bar.getAttribute("style") || "").not.toMatch(/safe-area/);
  });

  it("a lane on an overridden selector can delete the override, back to the registry default", async () => {
    serve({ models: withData((d) => Object.assign(d.selectors[0], { overridden: true, overrideEnv: "MODEL_FLAGSHIP", codeDefault: "m2", unpinnedModel: "m2" })) });
    renderTab();
    const dialog = await openPicker("SMS intent");
    fireEvent.click(within(dialog).getByRole("button", { name: /Remove the FLAGSHIP override · back to the registry default \(Claude Opus 5\)/ }));
    expect(await screen.findByText(/# delete MODEL_FLAGSHIP \(unpin → Claude Opus 5\)/)).toBeInTheDocument();
    expect(screen.getByText(/lanes move after restart/)).toHaveTextContent(/^3 lanes move after restart$/);
  });

  it("deleting a variable two lanes share shows both lanes in the review, and warns about the locked one", async () => {
    serve({ models: withData((d) => {
      const leg = (pinEnv) => ({ model: "m4", selector: null, pinEnv, setEnv: "OPENAI_MODEL", pinned: true, unpinnedModel: "m3", accepts: { providers: ["openai"], cap: "text", deep: false }, live: false });
      d.lanes[2].primary = leg("OPENAI_PROPERTY_MODEL");
      d.lanes[4].primary = leg("OPENAI_LABEL_MODEL");
    }) });
    renderTab();
    const dialog = await openPicker("Intelligence Bar");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Unpin/ }));
    expect(await screen.findByText(/# delete OPENAI_MODEL \(unpin → GPT-5.6 Terra\)/)).toBeInTheDocument();
    expect(screen.getByText("Intelligence Bar · Deep audit")).toBeInTheDocument();
    expect(screen.getByText("Also moves locked lanes that follow this setting by design: Deep audit.")).toBeInTheDocument();
    expect(screen.getByText(/lanes move after restart/)).toHaveTextContent(/^2 lanes move after restart · 1 unchecked$/);
  });

  it("moving a lane's backup never promises that backup as coverage", async () => {
    renderTab();
    await draftFirst("Intelligence Bar", "Backup");
    expect(screen.getByText(/No backup for SMS intent, Intelligence Bar/)).toBeInTheDocument();
    expect(screen.queryByText(/Every moving lane keeps its backup/)).toBeNull();
  });

  it("an unverified draft keeps its warning until THAT draft is replaced or undone", async () => {
    serve({ probe: (b) => (b.id === "m2" ? { ok: false, reason: "no_key" } : { ok: true, provider: b.provider, id: b.id }) }); // only Opus 5 cannot be checked here
    renderTab();
    await draftFirst("SMS intent");
    expect(screen.getByText(/Drafted UNVERIFIED/)).toHaveTextContent(/Claude Opus 5 \(MODEL_FLAGSHIP\)/);
    closeDialog();
    // A later VERIFIED pick on another env must not clear it.
    await draftFirst("Intelligence Bar", "Backup");
    expect(readsOf("/admin/agents/models/probe")).toBe(2);
    expect(screen.getByText(/Drafted UNVERIFIED/)).toHaveTextContent(/MODEL_FLAGSHIP/);
    closeDialog();
    const sheet = await openLane("SMS intent");
    fireEvent.click(within(sheet).getAllByRole("button", { name: "Undo" })[0]);
    await waitFor(() => expect(screen.queryByText(/Drafted UNVERIFIED/)).toBeNull());
  });

  it("undoing a selector draft also drops the hold it generated for a locked follower", async () => {
    // A locked lane that follows FLAGSHIP through its own UNSET env: drafting FLAGSHIP holds it via PIN_PROBE.
    serve({ models: withData((d) => d.lanes.push({ id: "mentions_prober", name: "Mentions prober", describe: "Probes the answer engines", area: "sms", continuity: "verified", inbound: false, lock: { label: "Measurement probe", detail: "frozen" }, fanout: false, applies: "restart", primary: { model: "m1", selector: "FLAGSHIP", pinEnv: "PIN_PROBE", setEnv: null, pinned: false, unpinnedModel: "m1", accepts: { providers: ["anthropic"], cap: "text", deep: false }, live: false }, fallback: null, retry: null, also: [] })) });
    renderTab();
    await draftFirst("SMS intent");
    expect(envBlock()).toMatch(/MODEL_FLAGSHIP=m2/);
    expect(envBlock()).toMatch(/PIN_PROBE=m1/); // the hold
    closeDialog();
    fireEvent.click(within(await openLane("SMS intent")).getByRole("button", { name: "Undo" }));
    expect(screen.queryByText(/lanes? moves? after restart/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull(); // no change left, the hold included
  });

  it("a fan-out lane shows its second model as running alongside, not as a backup", async () => {
    serve({ models: withData((d) => { d.lanes[0].fanout = true; }) });
    renderTab();
    const sheet = await openLane("SMS intent");
    expect(await within(sheet).findByText("Alongside")).toBeInTheDocument();
    expect(within(sheet).queryByText(/Backup/)).toBeNull();
  });

  it("on a guarded ladder a backup equal to the primary is marked not used, until a draft splits them", async () => {
    serve({ models: withData(({ lanes: [lane] }) => {
      lane.skipsEqualLeg = true;
      lane.retry = { ...lane.fallback, model: "m3", unpinnedModel: "m3" };
      lane.fallback = { ...lane.fallback, model: "m1", unpinnedModel: "m1", skipped: true }; // same as primary m1
    }) });
    renderTab();
    let sheet = await openLane("SMS intent");
    expect(await within(sheet).findByText("Backup, not used: same model")).toBeInTheDocument();
    expect(within(sheet).getByText("Backup").closest("li")).toHaveTextContent("GPT-5.6 Terra");
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    await draftFirst("SMS intent");
    closeDialog();
    sheet = await openLane("SMS intent");
    expect(within(sheet).getByText("Backup").closest("li")).toHaveTextContent("Claude Opus 4.8");
    expect(within(sheet).getByText("Second backup").closest("li")).toHaveTextContent("GPT-5.6 Terra");
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    // The backup the draft brings back counts everywhere, not only in the sheet.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search lanes, models and usage" }), { target: { value: "opus 4.8 intent" } });
    expect(within(screen.getByRole("region", { name: "Results" })).getByRole("button", { name: /^SMS intent/ })).toBeInTheDocument();
  });

  it("a failed registry read offers Retry and keeps the lanes; a background recovery clears the error", async () => {
    let fail = true;
    serve({ models: async () => { if (fail) throw new Error("upstream 502"); return makeData(); } });
    renderTab();
    expect(await screen.findByRole("alert")).toHaveTextContent("upstream 502");
    expect(screen.getByRole("button", { name: /^SMS intent/ })).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    fail = true;
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("alert")).toHaveTextContent("upstream 502");
    fail = false;
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it.each(["picker", "move"])("resumes refresh after a %s supersedes a foreground retry", async (kind) => {
    let hold = null;
    let fail = false;
    serve({ models: () => {
      if (hold) return hold;
      return fail ? Promise.reject(new Error("registry unavailable")) : Promise.resolve(makeData());
    } });
    if (kind === "move") renderTab("/admin/agents?tab=models&model=m1", "models");
    else renderTab();
    await screen.findByRole("button", { name: /^SMS intent/ });
    fail = true;
    fireEvent(window, new Event("focus"));
    await screen.findByRole("alert");
    let answer;
    hold = new Promise((done) => { answer = done; });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    if (kind === "picker") await openPicker("SMS intent");
    else fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await screen.findByRole("dialog");
    closeDialog();
    hold = null;
    fail = false;
    await act(async () => { answer(makeData()); });
    const before = modelReads();
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(modelReads()).toBe(before + 1));
  });

  it.each([false, true])("clears Retry loading when focus supersedes it (failure=%s)", async (fails) => {
    const answers = [];
    let live = true;
    serve({ models: () => (live ? Promise.reject(new Error("Registry unavailable")) : new Promise((done, fail) => { answers.push({ done, fail }); })) });
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry" });
    live = false;
    act(() => { retry.click(); window.dispatchEvent(new Event("focus")); });
    expect(answers).toHaveLength(2);
    await act(async () => answers[0].done(makeData()));
    await act(async () => (fails ? answers[1].fail(new Error("Refresh unavailable")) : answers[1].done(makeData())));
    if (fails) expect(await screen.findByRole("alert")).toHaveTextContent("Refresh unavailable");
    else await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(answers).toHaveLength(3);
  });

  it("Move on a model's page walks the migration set and drafts only the eligible env", async () => {
    renderTab("/admin/agents?tab=models&model=m1", "models");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getAllByRole("button", { name: "Use" })[0]); // Claude Opus 5
    expect(await screen.findByText("Eligible")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Report copy")).toBeInTheDocument();
    expect(within(dialog).getByText(/carries customer content/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Draft eligible" }));
    expect(await screen.findByText("PIN_REPORT=m2")).toBeInTheDocument();
    expect(screen.queryByText("MODEL_FLAGSHIP=m2")).toBeNull();
    expect(screen.getByText(/lane move after restart/)).toHaveTextContent(/^1 lane move after restart$/);
  });

  it("Move waits for the model registry, so an early tap cannot lose it", async () => {
    let answer;
    serve({ models: () => new Promise((done) => { answer = done; }) });
    renderTab("/admin/agents?tab=models&model=m1", "models");
    expect(await screen.findByRole("button", { name: "Move" })).toBeDisabled();
    await act(async () => answer(makeData()));
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("Move is off on a model that a lane only reaches by a change not applied yet, until it is discarded", async () => {
    renderTab("/admin/agents?tab=models&model=m1", "models");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getAllByRole("button", { name: "Use" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Draft eligible" }));
    await screen.findByText("PIN_REPORT=m2");
    closeDialog();
    expect(screen.getByRole("button", { name: "Move" })).toBeEnabled(); // m1 still has its live lanes
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Claude Opus 5/ }));
    expect(screen.getByText("Apply or discard your changes before moving this model.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("Apply or discard your changes before moving this model.")).toBeNull();
  });

  it("Move to a target found by live search still classifies the set (not 'unknown model')", async () => {
    serve({ search: (path) => (path.includes("q=next") ? { results: [{ id: "m9", label: "Claude Next", provider: "anthropic" }], unavailable: [] } : { newest: [], results: [], unavailable: [] }) });
    renderTab("/admin/agents?tab=models&model=m1", "models");
    fireEvent.click(await screen.findByRole("button", { name: "Move" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/^(Search|Filter) /), { target: { value: "next" } });
    expect(await within(dialog).findByText("Claude Next")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    expect(await screen.findByText("Eligible")).toBeInTheDocument();
    dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByText(/unknown model/)).toBeNull();
    expect(within(dialog).getByText("Report copy")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Draft eligible" })).toBeEnabled();
  });

  it("warns on inbound Gemini moves only for lanes without a systemInstruction boundary (including combined-prompt callers like contact dictation)", async () => {
    const gemini = (id, name, pinEnv, over) => ({ id, name, describe: name, area: "sms", continuity: "verified", inbound: true, lock: null, fanout: false, applies: "restart", primary: { model: "g1", selector: null, pinEnv, setEnv: pinEnv, pinned: true, unpinnedModel: "g1", accepts: { providers: ["gemini"], cap: "text", deep: false }, live: false }, fallback: null, retry: null, also: [], ...over });
    const lanes = [
      gemini("shared_inbound", "Shared Gemini lane", "PIN_SHARED_G", { geminiFoldsSystem: false }),
      gemini("contact_dictation", "Contact dictation decoder", "GEMINI_CONTACT_DECODER_MODEL", { geminiFoldsSystem: true }),
      gemini("legacy_omitted_flag", "Legacy API inbound lane", "PIN_LEGACY_INBOUND"), // the server response predates the flag
    ];
    serve({ lanes, models: withData((d) => {
      d.models.g1 = { label: "Gemini 3.8", provider: "gemini", caps: ["text"], status: "current" };
      d.models.g2 = { label: "Gemini 4", provider: "gemini", caps: ["text"], status: "current" };
      d.lanes = lanes;
    }) });
    renderTab();
    await draftFirst("Shared Gemini lane");
    expect(envBlock()).toMatch(/PIN_SHARED_G=g2/);
    expect(screen.queryByText(/Moves customer text onto Gemini/)).toBeNull();
    closeDialog();
    await draftFirst("Legacy API inbound lane");
    expect(screen.getByText(/Moves customer text onto Gemini for/)).toHaveTextContent(/Legacy API inbound lane/);
    closeDialog();
    await draftFirst("Contact dictation decoder");
    const warning = screen.getByText(/Moves customer text onto Gemini for/);
    expect(warning).toHaveAttribute("role", "alert");
    expect(warning).toHaveTextContent(/Contact dictation decoder/);
    expect(warning).toHaveTextContent(/Legacy API inbound lane/);
    expect(warning).not.toHaveTextContent(/Shared Gemini lane/);
  });
});
