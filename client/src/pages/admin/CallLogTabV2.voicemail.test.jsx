// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import CallLogTabV2 from "./CallLogTabV2";

const now = new Date().toISOString();
const CALLS = [
  { id: "11111111-1111-4111-8111-111111111111", direction: "inbound", from_phone: "+19415550101", answered_by: "voicemail",
    customer_id: "cust-1", first_name: "Nora", last_name: "Open", transcription: "Please call me about ants", created_at: now },
  { id: "22222222-2222-4222-8222-222222222222", direction: "inbound", from_phone: "+19415550102", answered_by: "voicemail",
    customer_id: "cust-2", first_name: "Dana", last_name: "Done", transcription: "Already handled", created_at: now, voicemail_done_at: now },
  { id: "33333333-3333-4333-8333-333333333333", direction: "inbound", from_phone: "+19415550103", answered_by: "human",
    customer_id: "cust-3", first_name: "Hank", last_name: "Answered", created_at: now },
];

function stubFetch(writes) {
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path.includes("/admin/voicemail/")) {
      writes.push(`${opts.method} ${path}`);
      const id = path.split("/admin/voicemail/")[1].split("/")[0];
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id, voicemail_done_at: opts.method === "POST" ? now : null }) };
    }
    const body = path.includes("/ai/admin/calls?") ? { calls: CALLS } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
}

describe("CallLogTabV2 voicemail view", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists open voicemail, marks one done (sending nothing else), and can undo it", async () => {
    const writes = [];
    stubFetch(writes);
    const onVoicemailChange = vi.fn();
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" onVoicemailChange={onVoicemailChange} /></MemoryRouter>);

    expect(await screen.findByText("1 open · 1 done")).toBeInTheDocument();
    expect(screen.getByText("Nora Open")).toBeInTheDocument();
    expect(screen.queryByText("Dana Done")).not.toBeInTheDocument();
    expect(screen.queryByText("Hank Answered")).not.toBeInTheDocument();
    expect(screen.queryByText("Call History")).not.toBeInTheDocument();
    expect(screen.getAllByText("Make a Call").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    expect(await screen.findByText("Voicemail from Nora Open marked done.")).toBeInTheDocument();
    expect(writes).toEqual(["POST /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done"]);
    expect(onVoicemailChange).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No open voicemails.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText("Nora Open")).toBeInTheDocument());
    expect(writes[1]).toBe("DELETE /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done");

    fireEvent.click(within(screen.getByRole("group", { name: "Filter voicemail" })).getByRole("button", { name: /Done/ }));
    expect(screen.getByText("Dana Done")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen" })).toBeInTheDocument();
  });

  it("keeps voicemail out of the Calls view: no voicemail card and no Voicemail filter", async () => {
    stubFetch([]);
    render(<MemoryRouter><CallLogTabV2 active /></MemoryRouter>);
    expect(await screen.findByText("Call History")).toBeInTheDocument();
    const filters = screen.getByRole("group", { name: "Filter recent calls" });
    expect(within(filters).queryByRole("button", { name: /Voicemail/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark done" })).not.toBeInTheDocument();
    expect(screen.queryByText(/open · .* done/)).not.toBeInTheDocument();
  });
});
