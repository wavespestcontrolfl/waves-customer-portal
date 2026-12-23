// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import CallLogTabV2, { VOICEMAIL_POLL_MS } from "./CallLogTabV2";

const now = new Date().toISOString();
const CALLS = [
  { id: "11111111-1111-4111-8111-111111111111", direction: "inbound", from_phone: "+19415550101", answered_by: "voicemail",
    customer_id: "cust-1", first_name: "Nora", last_name: "Open", transcription: "Please call me about ants", created_at: now },
  { id: "22222222-2222-4222-8222-222222222222", direction: "inbound", from_phone: "+19415550102", answered_by: "voicemail",
    customer_id: "cust-2", first_name: "Dana", last_name: "Done", transcription: "Already handled", created_at: now, voicemail_done_at: now },
  { id: "33333333-3333-4333-8333-333333333333", direction: "inbound", from_phone: "+19415550103", answered_by: "human",
    customer_id: "cust-3", first_name: "Hank", last_name: "Answered", created_at: now },
];

const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });

function stubFetch(writes, returned = []) {
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path.includes("/admin/voicemail/returned")) return ok({ returned });
    if (path.includes("/admin/voicemail/")) {
      writes.push(`${opts.method} ${path}`);
      const id = path.split("/admin/voicemail/")[1].split("/")[0];
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id, voicemail_done_at: opts.method === "POST" ? now : null }) };
    }
    const body = path.includes("/ai/admin/calls?") ? { calls: CALLS } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
}

// The Open and Done buttons carry the counts; "" until the list has loaded.
const counts = () => {
  const filter = screen.queryByRole("group", { name: "Filter voicemail" });
  return filter ? within(filter).getAllByRole("button").slice(0, 2).map((b) => b.textContent).join(" ") : "";
};

describe("CallLogTabV2 voicemail view", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists open voicemail, marks one done (sending nothing else), and can undo it", async () => {
    const writes = [];
    stubFetch(writes);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);

    await waitFor(() => expect(counts()).toBe("Open1 Done1"));
    expect(screen.getByText("Nora Open")).toBeInTheDocument();
    expect(screen.queryByText("Inbound")).not.toBeInTheDocument();
    expect(screen.getAllByText(/Nora Open/)).toHaveLength(1);
    expect(screen.queryByText("Dana Done")).not.toBeInTheDocument();
    expect(screen.queryByText("Hank Answered")).not.toBeInTheDocument();
    expect(screen.queryByText("Call History")).not.toBeInTheDocument();
    expect(screen.getAllByText("Call").length).toBeGreaterThan(0);

    fireEvent.click(within(screen.getByRole("group", { name: "Voicemail actions" })).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Voicemail from Nora Open marked done.")).toBeInTheDocument();
    expect(writes).toEqual(["POST /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done"]);
    expect(await screen.findByText("No open voicemails.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText("Nora Open")).toBeInTheDocument());
    expect(writes[1]).toBe("DELETE /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done");

    fireEvent.click(within(screen.getByRole("group", { name: "Filter voicemail" })).getByRole("button", { name: /Done/ }));
    expect(screen.getByText("Dana Done")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen" })).toBeInTheDocument();
  });

  it("counts a voicemail a text back answered as done, and says so", async () => {
    stubFetch([], [{ id: CALLS[0].id, via: "text", at: now }]);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    await waitFor(() => expect(counts()).toBe("Open0 Done2"));
    expect(fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes("/returned")))
      .toBe(`/api/admin/voicemail/returned?ids=${CALLS[0].id}`);
    fireEvent.click(within(screen.getByRole("group", { name: "Filter voicemail" })).getByRole("button", { name: /Done/ }));
    expect(screen.getByText("Texted back: counted as done")).toBeInTheDocument();
    expect(screen.getAllByText(/: counted as done/)).toHaveLength(1);
  });

  it("reads its own 30-day voicemail list, apart from the Calls page and search", async () => {
    const older = { ...CALLS[0], id: "44444444-4444-4444-8444-444444444444", first_name: "Olive", last_name: "Older" };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/ai/admin/calls?voicemail=1")) return ok({ calls: [older] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Olive Older")).toBeInTheDocument();
    expect(screen.queryByText("Nora Open")).not.toBeInTheDocument();
    expect(fetch.mock.calls.map(([u]) => String(u))).toContain("/api/ai/admin/calls?voicemail=1&days=30&limit=1000");
  });

  it("says the voicemail list failed to load instead of showing an empty inbox, and retries", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/ai/admin/calls?voicemail=1") && fail) return { ok: false, status: 500, headers: new Headers(), json: async () => ({ error: "down" }) };
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Could not load voicemail.")).toBeInTheDocument();
    expect(screen.queryByText("No open voicemails.")).not.toBeInTheDocument();
    expect(counts()).toBe("");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(counts()).toBe("Open1 Done1"));
    expect(screen.queryByText("Could not load voicemail.")).not.toBeInTheDocument();
  });

  it("after a Reopen, the reloaded list wins over this screen's write: a later return counts it done again", async () => {
    const reopenedAt = new Date(Date.now() + 1000).toISOString();
    let row = { ...CALLS[0], voicemail_done_at: now };
    // A call back logged after the Reopen (the server's /returned only reports those).
    const returned = [{ id: row.id, via: "call", at: new Date(Date.now() + 5000).toISOString() }];
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned });
      if (path.includes("/admin/voicemail/") && opts.method === "DELETE") {
        row = { ...row, voicemail_done_at: null, voicemail_reopened_at: reopenedAt };
        return ok({ id: row.id, voicemail_done_at: null, voicemail_reopened_at: reopenedAt });
      }
      if (path.includes("/ai/admin/calls?voicemail=1")) return ok({ calls: [row] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(within(await screen.findByRole("group", { name: "Filter voicemail" })).getByRole("button", { name: /Done/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Reopen" }));
    expect(await screen.findByText("Called back: counted as done")).toBeInTheDocument();
    expect(counts()).toBe("Open0 Done1");
  });

  it("keeps Call, Text and Done on one swipe row (phone-first contract)", async () => {
    stubFetch([]);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    const row = await screen.findByRole("group", { name: "Voicemail actions" });
    expect(row).toHaveClass("u-mobile-slider");
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Call", "Done", "Text"]);
  });

  it("reads return evidence for every loaded voicemail, in batches of the route's 200", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...CALLS[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const last = many[200].id;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned: path.includes(last) ? [{ id: last, via: "text", at: now }] : [] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: many } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    await waitFor(() => expect(counts()).toBe("Open200 Done1"));
    const reads = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/returned?ids="));
    expect([...new Set(reads.map((u) => u.split("ids=")[1].split(",").length))].sort((a, b) => a - b)).toEqual([1, 200]);
  });

  it("re-reads the list each minute while shown, so a text delivered after Text moves the voicemail to Done", async () => {
    let returned = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
      await waitFor(() => expect(counts()).toBe("Open1 Done1"));
      returned = [{ id: CALLS[0].id, via: "text", at: new Date(Date.now() + 1000).toISOString() }];
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICEMAIL_POLL_MS); });
      await waitFor(() => expect(counts()).toBe("Open0 Done2"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when the return check fails instead of showing returned voicemail as surely open, and retries", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) {
        return fail ? { ok: false, status: 500, headers: new Headers(), json: async () => ({ error: "down" }) } : ok({ returned: [{ id: CALLS[0].id, via: "call", at: now }] });
      }
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Could not load all voicemail. Some shown as open may already be done.")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(counts()).toBe("Open0 Done2"));
    expect(screen.queryByText(/Could not load all voicemail/)).not.toBeInTheDocument();
  });

  it("cancels a Call confirmation when the view changes to Calls (Back/Forward), so it cannot be approved there", async () => {
    stubFetch([]);
    const { rerender } = render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    const row = await screen.findByRole("group", { name: "Voicemail actions" });
    fireEvent.click(within(row).getByRole("button", { name: "Call" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    rerender(<MemoryRouter><CallLogTabV2 active view="calls" /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("is a filter on Calls: Voicemail asks for its own list, and any other filter goes back to the calls", async () => {
    stubFetch([]);
    const onView = vi.fn();
    const filter = (name) => within(screen.getByRole("group", { name: "Filter calls" })).getByRole("button", { name });
    const { rerender } = render(<MemoryRouter><CallLogTabV2 active view="calls" onView={onView} /></MemoryRouter>);
    expect(await screen.findByText("Call History")).toBeInTheDocument();
    expect(filter("All")).toHaveAttribute("aria-pressed", "true");
    expect(counts()).toBe("");
    fireEvent.click(filter("Voicemail"));
    expect(onView).toHaveBeenLastCalledWith("voicemail");
    rerender(<MemoryRouter><CallLogTabV2 active view="voicemail" onView={onView} /></MemoryRouter>);
    await waitFor(() => expect(counts()).toBe("Open1 Done1"));
    expect(filter("Voicemail")).toHaveAttribute("aria-pressed", "true");
    expect(filter("All")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(filter(/^Missed/));
    expect(onView).toHaveBeenLastCalledWith("calls");
    rerender(<MemoryRouter><CallLogTabV2 active view="calls" onView={onView} /></MemoryRouter>);
    expect(filter(/^Missed/)).toHaveAttribute("aria-pressed", "true");
  });
});
