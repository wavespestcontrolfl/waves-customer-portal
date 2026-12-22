// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeData } from "./agents/modelDraft.fixture";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));

import { adminFetch } from "../../utils/admin-fetch";
import AgentModelsTab from "./AgentModelsTab";

afterEach(cleanup);
beforeEach(() => {
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, init) => {
    if (path === "/admin/agents/models") return makeData();
    if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
    if (path === "/admin/agents/models/probe") return { ok: true, provider: JSON.parse(init.body).provider, id: JSON.parse(init.body).id };
    throw new Error(`unexpected fetch ${path}`);
  });
});

function renderTab(entry = "/admin/agents?tab=models") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <AgentModelsTab />
    </MemoryRouter>,
  );
}

describe("AgentModelsTab", () => {
  it("renders one row per lane grouped by area, with model names only", async () => {
    renderTab();
    expect(await screen.findByText("SMS intent")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "SMS & messaging" })).toBeInTheDocument();
    const card = screen.getByText("SMS intent").closest("[data-lane-model]");
    expect(within(card).getByText("Claude Opus 4.8")).toBeInTheDocument();
    expect(within(card).getByText("GPT-5.6 Luna")).toBeInTheDocument();
    // No env / file vocabulary on a row.
    expect(within(card).queryByText(/MODEL_FLAGSHIP|Model via|Where/)).toBeNull();
    const draftCard = screen.getByText("SMS draft").closest("[data-lane-model]");
    expect(within(draftCard).getByText("No backup")).toBeInTheDocument();
  });

  it("search narrows the lanes by every typed word across name, what it does, area and models, and survives a chip change", async () => {
    renderTab();
    await screen.findByText("SMS intent");
    const search = screen.getByRole("searchbox", { name: "Search lanes" });
    // GPT-5.6 Luna is the backup of SMS intent and of Intelligence Bar, and of no other lane.
    fireEvent.change(search, { target: { value: "luna" } });
    expect(screen.getByText("SMS intent")).toBeInTheDocument();
    expect(screen.queryByText("SMS draft")).toBeNull();
    expect(screen.queryByText("Report copy")).toBeNull();
    // An area word plus a word from what the lane does: both must match.
    fireEvent.change(search, { target: { value: "messaging reply" } });
    expect(screen.getByText("SMS draft")).toBeInTheDocument();
    expect(screen.queryByText("SMS intent")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "No backup" }));
    expect(search).toHaveValue("messaging reply");
    expect(screen.getByText("SMS draft")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "no such lane" } });
    expect(screen.getByText("No lanes match this filter.")).toBeInTheDocument();
  });

  it("a row opens to what the lane does and why it is locked, and badges only a lane that has a check", async () => {
    renderTab();
    const locked = (await screen.findByText("Deep audit")).closest("[data-lane-model]");
    expect(within(locked).getByText("Bake-off")).toBeInTheDocument();
    expect(within(locked).getByText("Verified")).toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: /Change/ })).toBeNull();
    expect(within(locked).queryByText("Audits the books")).toBeNull();
    fireEvent.click(within(locked).getByRole("button", { name: "Show details for Deep audit" }));
    expect(within(locked).getByText("Audits the books")).toBeInTheDocument();
    expect(within(locked).getByText("pinned by ruling")).toBeInTheDocument();
    // Unchecked is the usual case, so the row carries no badge for it; its details still say so.
    const unchecked = screen.getAllByText("Intelligence Bar").map((e) => e.closest("[data-lane-model]")).find(Boolean);
    expect(within(unchecked).queryByText("Unchecked")).toBeNull();
    fireEvent.click(within(unchecked).getByRole("button", { name: "Show details for Intelligence Bar" }));
    expect(within(unchecked).getByText("Nothing catches a regression after a switch except you.")).toBeInTheDocument();
  });

  it("does not refresh while a picker or unsaved model draft is open", async () => {
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    const modelReads = () => adminFetch.mock.calls.filter(([path]) => path === "/admin/agents/models").length;
    expect(modelReads()).toBe(1);

    fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    await screen.findByRole("dialog");
    fireEvent(window, new Event("focus"));
    expect(modelReads()).toBe(1);

    fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Use" })[0]);
    await screen.findByText(/lanes move after restart/);
    fireEvent(window, new Event("focus"));
    expect(modelReads()).toBe(1);
  });

  it.each(["picker", "migration"])("resumes refresh after %s supersedes a foreground retry", async (dialogType) => {
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    adminFetch.mockRejectedValueOnce(new Error("registry unavailable"));
    fireEvent(window, new Event("focus"));
    await screen.findByRole("alert");
    let resolveRetry;
    adminFetch.mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(resolveRetry).toBeTypeOf("function"));
    if (dialogType === "picker") {
      fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    } else {
      fireEvent.click(screen.getByRole("button", { name: /Move a model/ }));
    }
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: dialogType === "picker" ? "Cancel" : "Close" }));
    await act(async () => { resolveRetry(makeData()); });
    const readsBefore = adminFetch.mock.calls.filter(([path]) => path === "/admin/agents/models").length;
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(adminFetch.mock.calls.filter(([path]) => path === "/admin/agents/models")).toHaveLength(readsBefore + 1));
  });

  it("?area= narrows to that area and the No backup chip filters", async () => {
    renderTab("/admin/agents?tab=models&area=ib");
    expect(await screen.findByRole("heading", { name: "Intelligence Bar" })).toBeInTheDocument();
    expect(screen.getAllByText("Intelligence Bar")).toHaveLength(2); // area heading + the one lane
    expect(screen.queryByText("SMS intent")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "No backup" }));
    expect(screen.getByText("No lanes match this filter.")).toBeInTheDocument();
  });

  it("a Change model link from Overview (?lane=) opens that lane's picker once", async () => {
    const laneId = makeData().lanes.find((l) => l.name === "SMS intent").id;
    renderTab(`/admin/agents?tab=models&lane=${laneId}`);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("SMS intent")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: /Cancel|Close/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("picking a model for a lane drafts the shared setting and the review dialog shows the env line", async () => {
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    // Dialog lists what the lane can run; Use probes then drafts.
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Claude Opus 5")).toBeInTheDocument();
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/agents/models/probe", expect.objectContaining({ method: "POST" })));
    // The selector moves every unpinned follower: SMS intent, SMS draft, Deep audit.
    expect(await screen.findByText(/lanes move after restart/)).toHaveTextContent(/^3 lanes move after restart$/);
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(await screen.findByText("MODEL_FLAGSHIP=m2")).toBeInTheDocument();
    // Two of the moving lanes have nothing to degrade to — the dialog says so instead of promising a backup.
    expect(screen.getByText(/No backup for SMS draft, Deep audit/)).toBeInTheDocument();
    expect(screen.queryByText(/Every moving lane keeps its backup/)).toBeNull();
  });

  it("drops the pending bar into the shell's bottom padding so list rows never show under it", async () => {
    // .admin-main pads its bottom (MAIN_PADDING in AdminLayoutV2.jsx): on
    // desktop the whole padding, on a phone the part past the 56px tab bar.
    // A bottom-0 bar pinned above that padding and list rows showed through.
    const shell = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../components/AdminLayoutV2.jsx"), "utf8");
    const padding = shell.match(/const MAIN_PADDING = \[\s*\{ top: \d+, bottom: (\d+), x: \d+ \},\s*\{ top: "[^"]*", bottom: "calc\(56px \+ env\(safe-area-inset-bottom\) \+ (\d+)px\)"/);
    expect(padding, "MAIN_PADDING in AdminLayoutV2.jsx").not.toBeNull();
    const [, desktop, phone] = padding;
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getAllByRole("button", { name: "Use" })[0]);
    const bar = (await screen.findByText(/lanes move after restart/)).closest(".sticky");
    expect(bar).toHaveClass(`bottom-[-${phone}px]`, `md:bottom-[-${desktop}px]`);
    expect(bar).not.toHaveClass("bottom-0");
    // On a phone the tab bar below it already clears the home indicator.
    expect(bar.getAttribute("style") || "").not.toMatch(/safe-area/);
  });

  it("a lane on an overridden selector can delete the override, back to the registry default", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/agents/models") {
        const data = makeData();
        Object.assign(data.selectors[0], { overridden: true, overrideEnv: "MODEL_FLAGSHIP", codeDefault: "m2", unpinnedModel: "m2" });
        return data;
      }
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
      throw new Error(path);
    });
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Remove the FLAGSHIP override · back to the registry default \(Claude Opus 5\)/ }));
    expect(await screen.findByText(/lanes move after restart/)).toHaveTextContent(/^3 lanes move after restart$/);
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(await screen.findByText(/# delete MODEL_FLAGSHIP \(unpin → Claude Opus 5\)/)).toBeInTheDocument();
  });

  it("moving a lane's backup never promises that backup as coverage", async () => {
    renderTab();
    await screen.findByText("SMS intent");
    const card = screen.getAllByText("Intelligence Bar").map((e) => e.closest("[data-lane-model]")).find(Boolean); // the lane card, not the area heading
    fireEvent.click(within(card).getByRole("button", { name: "Show details for Intelligence Bar" }));
    const change = within(card).getAllByRole("button", { name: "Change" });
    fireEvent.click(change[change.length - 1]); // the backup leg (OPENAI_FAST)
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/agents/models/probe", expect.objectContaining({ method: "POST" })));
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    expect(await screen.findByText(/No backup for SMS intent, Intelligence Bar/)).toBeInTheDocument();
    expect(screen.queryByText(/Every moving lane keeps its backup/)).toBeNull();
  });

  it("an unverified draft keeps its warning until THAT draft is replaced or discarded", async () => {
    adminFetch.mockImplementation(async (path, init) => {
      if (path === "/admin/agents/models") return makeData();
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
      if (path === "/admin/agents/models/probe") {
        const body = JSON.parse(init.body);
        return body.id === "m2" ? { ok: false, reason: "no_key" } : { ok: true, provider: body.provider, id: body.id }; // only Opus 5 is unverifiable here
      }
      return {};
    });
    renderTab();
    const sms = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    fireEvent.click(within(sms).getByRole("button", { name: /Change/ }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]); // Claude Opus 5 (m2) → cannot be checked here → unverified
    expect(await screen.findByText(/Drafted UNVERIFIED/)).toHaveTextContent(/Claude Opus 5 \(MODEL_FLAGSHIP\)/);
    // A later VERIFIED pick on another env must not clear it.
    const ib = screen.getAllByText("Intelligence Bar").map((e) => e.closest("[data-lane-model]")).find(Boolean);
    fireEvent.click(within(ib).getByRole("button", { name: "Show details for Intelligence Bar" }));
    const change = within(ib).getAllByRole("button", { name: "Change" });
    fireEvent.click(change[change.length - 1]);
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    await waitFor(() => expect(adminFetch.mock.calls.filter((c) => c[0] === "/admin/agents/models/probe")).toHaveLength(2));
    expect(screen.getByText(/Drafted UNVERIFIED/)).toHaveTextContent(/MODEL_FLAGSHIP/);
    // Discarding the unverified draft clears its warning.
    fireEvent.click(screen.getByRole("button", { name: "Discard change to SMS intent" }));
    await waitFor(() => expect(screen.queryByText(/Drafted UNVERIFIED/)).toBeNull());
  });

  it("discarding a selector draft also drops the hold it generated for a locked follower", async () => {
    adminFetch.mockImplementation(async (path, init) => {
      if (path === "/admin/agents/models") {
        const data = makeData();
        // A locked lane that follows FLAGSHIP through its own UNSET env: drafting FLAGSHIP holds it via PIN_PROBE.
        data.lanes.push({ id: "mentions_prober", name: "Mentions prober", describe: "Probes the answer engines", area: "sms", continuity: "verified", inbound: false, lock: { label: "Measurement probe", detail: "frozen" }, fanout: false, applies: "restart", primary: { model: "m1", selector: "FLAGSHIP", pinEnv: "PIN_PROBE", setEnv: null, pinned: false, unpinnedModel: "m1", accepts: { providers: ["anthropic"], cap: "text", deep: false }, live: false }, fallback: null, retry: null, also: [] });
        return data;
      }
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
      if (path === "/admin/agents/models/probe") return { ok: true, provider: JSON.parse(init.body).provider, id: JSON.parse(init.body).id };
      return {};
    });
    renderTab();
    const sms = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    fireEvent.click(within(sms).getByRole("button", { name: /Change/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    const envBlock = () => Array.from(document.querySelectorAll("pre")).map((e) => e.textContent).join("\n");
    await waitFor(() => expect(envBlock()).toMatch(/MODEL_FLAGSHIP=m2/));
    expect(envBlock()).toMatch(/PIN_PROBE=m1/); // the hold
    fireEvent.click(screen.getByRole("button", { name: "Discard change to SMS intent" }));
    await waitFor(() => expect(envBlock()).not.toMatch(/MODEL_FLAGSHIP=m2/));
    expect(envBlock()).not.toMatch(/PIN_PROBE=m1/);
    expect(screen.queryByText(/lanes? moves? after restart/)).toBeNull();
  });

  it("a fan-out lane shows its second model as running alongside, not as a backup", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/agents/models") {
        const data = makeData();
        data.lanes[0].fanout = true;
        return data;
      }
      throw new Error(path);
    });
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    expect(within(card).getByText(/Alongside/)).toBeInTheDocument();
    expect(within(card).queryByText(/Backup/)).toBeNull();
  });

  it("on a guarded ladder a backup that equals the primary is hidden (never called) and the retry becomes the backup — until a draft splits them", async () => {
    adminFetch.mockImplementation(async (path, init) => {
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
      if (path === "/admin/agents/models/probe") return { ok: true, provider: JSON.parse(init.body).provider, id: JSON.parse(init.body).id };
      if (path === "/admin/agents/models") {
        const data = makeData();
        const lane = data.lanes[0];
        lane.skipsEqualLeg = true;
        lane.retry = { ...lane.fallback, model: "m3", unpinnedModel: "m3" };
        lane.fallback = { ...lane.fallback, model: "m1", unpinnedModel: "m1", skipped: true }; // same as primary m1
        return data;
      }
      throw new Error(path);
    });
    renderTab();
    const card = (await screen.findByText("SMS intent")).closest("[data-lane-model]");
    expect(within(card).getByText(/Backup/)).toBeInTheDocument();
    expect(within(card).getByText("GPT-5.6 Terra")).toBeInTheDocument();
    expect(within(card).queryByText(/then/)).toBeNull();
    // Drafting the primary onto Opus 5 splits it from the backup: the Opus 4.8
    // rung runs again, so the chain shows it, then Terra.
    fireEvent.click(within(card).getByRole("button", { name: /Change/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]);
    // The dialog also carries the lane name, so re-find the lane card itself.
    const cardNow = () => screen.getAllByText("SMS intent").map((e) => e.closest("[data-lane-model]")).find((c) => c && /Runs on/.test(c.textContent));
    await waitFor(() => expect(within(cardNow()).getByText(/then/)).toBeInTheDocument());
    expect(within(cardNow()).getByText("Claude Opus 4.8")).toBeInTheDocument();
  });

  it("a failed load offers Retry, and a failed refresh keeps the lanes on screen", async () => {
    let fail = true;
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/agents/models") {
        if (fail) throw new Error("upstream 502");
        return makeData();
      }
      throw new Error(path);
    });
    renderTab();
    expect(await screen.findByRole("alert")).toHaveTextContent("upstream 502");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("SMS intent")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a background refresh error after automatic recovery", async () => {
    renderTab();
    await screen.findByText("SMS intent");
    adminFetch.mockRejectedValueOnce(new Error("temporary registry outage"));
    fireEvent(window, new Event("focus"));
    expect(await screen.findByRole("alert")).toHaveTextContent("temporary registry outage");
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByText("SMS intent")).toBeInTheDocument();
  });

  it.each([false, true])("clears Retry loading when focus supersedes it (failure=%s)", async (fails) => {
    adminFetch.mockRejectedValueOnce(new Error("Registry unavailable"));
    renderTab();
    const retry = await screen.findByRole("button", { name: "Retry" });
    let finishRetry;
    let finishRefresh;
    adminFetch.mockReturnValueOnce(new Promise((resolve) => { finishRetry = resolve; }));
    adminFetch.mockReturnValueOnce(new Promise((resolve, reject) => {
      finishRefresh = () => fails ? reject(new Error("Refresh unavailable")) : resolve(makeData());
    }));
    act(() => { retry.click(); window.dispatchEvent(new Event("focus")); });
    expect(adminFetch).toHaveBeenCalledTimes(3);
    await act(async () => finishRetry(makeData()));
    await act(async () => finishRefresh());
    if (fails) expect(screen.getByRole("alert")).toHaveTextContent("Refresh unavailable");
    else expect(screen.getByText("SMS intent")).toBeInTheDocument();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(adminFetch).toHaveBeenCalledTimes(4);
    expect(screen.getByText("SMS intent")).toBeInTheDocument();
  });

  it("Move a model… walks the migration set and drafts only the eligible env", async () => {
    renderTab();
    await screen.findByText("SMS intent");
    fireEvent.click(screen.getByRole("button", { name: /Move a model/ }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Move" })[0]); // Claude Opus 4.8, most used
    fireEvent.click(within(dialog).getByRole("button", { name: "Pick the target model" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]); // Claude Opus 5
    expect(await screen.findByText("Eligible")).toBeInTheDocument();
    dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Report copy")).toBeInTheDocument();
    expect(within(dialog).getByText(/carries customer content/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Draft eligible" }));
    const bar = await screen.findByText(/lane move after restart/);
    expect(bar).toHaveTextContent(/^1 lane move after restart$/);
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(await screen.findByText("PIN_REPORT=m2")).toBeInTheDocument();
    expect(screen.queryByText("MODEL_FLAGSHIP=m2")).toBeNull();
  });

  it("Move a model… to a target found by live search still classifies the set (not 'unknown model')", async () => {
    adminFetch.mockImplementation(async (path, init) => {
      if (path === "/admin/agents/models") return makeData();
      if (path.startsWith("/admin/agents/models/search")) {
        return path.includes("q=next") ? { results: [{ id: "m9", label: "Claude Next", provider: "anthropic" }], unavailable: [] } : { newest: [], results: [], unavailable: [] };
      }
      if (path === "/admin/agents/models/probe") return { ok: true, provider: JSON.parse(init.body).provider, id: JSON.parse(init.body).id };
      throw new Error(path);
    });
    renderTab();
    await screen.findByText("SMS intent");
    fireEvent.click(screen.getByRole("button", { name: /Move a model/ }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Move" })[0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Pick the target model" }));
    dialog = await screen.findByRole("dialog");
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
    adminFetch.mockImplementation(async (path, init) => {
      if (path === "/admin/agents/models") {
        const data = makeData();
        data.models.g1 = { label: "Gemini 3.8", provider: "gemini", caps: ["text"], status: "current" };
        data.models.g2 = { label: "Gemini 4", provider: "gemini", caps: ["text"], status: "current" };
        data.lanes = [
          {
            id: "shared_inbound",
            name: "Shared Gemini lane",
            describe: "Routes through shared adapter",
            area: "sms",
            continuity: "verified",
            inbound: true,
            geminiFoldsSystem: false,
            lock: null,
            fanout: false,
            applies: "restart",
            primary: { model: "g1", selector: null, pinEnv: "PIN_SHARED_G", setEnv: "PIN_SHARED_G", pinned: true, unpinnedModel: "g1", accepts: { providers: ["gemini"], cap: "text", deep: false }, live: false },
            fallback: null,
            retry: null,
            also: [],
          },
          {
            id: "contact_dictation",
            name: "Contact dictation decoder",
            describe: "Sends combined prompt without separated system channel",
            area: "sms",
            continuity: "verified",
            inbound: true,
            geminiFoldsSystem: true,
            lock: null,
            fanout: false,
            applies: "restart",
            primary: { model: "g1", selector: null, pinEnv: "GEMINI_CONTACT_DECODER_MODEL", setEnv: "GEMINI_CONTACT_DECODER_MODEL", pinned: true, unpinnedModel: "g1", accepts: { providers: ["gemini"], cap: "text", deep: false }, live: true },
            fallback: null,
            retry: null,
            also: [],
          },
          {
            id: "legacy_omitted_flag",
            name: "Legacy API inbound lane",
            describe: "Server response predates geminiFoldsSystem flag",
            area: "sms",
            continuity: "verified",
            inbound: true,
            lock: null,
            fanout: false,
            applies: "restart",
            primary: { model: "g1", selector: null, pinEnv: "PIN_LEGACY_INBOUND", setEnv: "PIN_LEGACY_INBOUND", pinned: true, unpinnedModel: "g1", accepts: { providers: ["gemini"], cap: "text", deep: false }, live: true },
            fallback: null,
            retry: null,
            also: [],
          },
        ];
        return data;
      }
      if (path.startsWith("/admin/agents/models/search")) return { newest: [], results: [], unavailable: [] };
      if (path === "/admin/agents/models/probe") return { ok: true, provider: JSON.parse(init.body).provider, id: JSON.parse(init.body).id };
      throw new Error(path);
    });
    renderTab();
    const sharedCard = (await screen.findByText("Shared Gemini lane")).closest("[data-lane-model]");
    fireEvent.click(within(sharedCard).getByRole("button", { name: /Change/ }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]); // Gemini 4
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    expect(await screen.findByText("PIN_SHARED_G=g2")).toBeInTheDocument();
    expect(screen.queryByText(/Moves customer text onto Gemini/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    const legacyCard = screen.getByText("Legacy API inbound lane").closest("[data-lane-model]");
    fireEvent.click(within(legacyCard).getByRole("button", { name: /Change/ }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]); // Gemini 4
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    let warning = await screen.findByText(/Moves customer text onto Gemini for/);
    expect(warning).toHaveTextContent(/Legacy API inbound lane/);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    const contactCard = screen.getByText("Contact dictation decoder").closest("[data-lane-model]");
    fireEvent.click(within(contactCard).getByRole("button", { name: /Change/ }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Use" })[0]); // Gemini 4
    fireEvent.click(await screen.findByRole("button", { name: "Review changes" }));
    warning = await screen.findByText(/Moves customer text onto Gemini for/);
    expect(warning).toHaveAttribute("role", "alert");
    expect(warning).toHaveTextContent(/Contact dictation decoder/);
    expect(warning).toHaveTextContent(/Legacy API inbound lane/);
    expect(warning).not.toHaveTextContent(/Shared Gemini lane/);
  });
});
