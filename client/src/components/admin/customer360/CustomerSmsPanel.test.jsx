// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CustomerSmsPanel, { CustomerSmsProvider, useCustomerSms } from "./CustomerSmsPanel";
import { buildScheduleQuickReplies } from "../../../lib/scheduleQuickReplies";
import { adminFetch } from "../../../utils/admin-fetch";
import { UNREAD_CHANGED_EVENT } from "../../../hooks/useUnreadConversations";

const mobileState = vi.hoisted(() => ({ isMobile: false }));
vi.mock("../../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../../hooks/useIsMobile", () => ({ default: () => mobileState.isMobile }));
vi.mock("../AuthenticatedCallAudio", () => ({ default: () => null }));

const render = (ui, options = {}) => rtlRender(ui, { wrapper: MemoryRouter, ...options });

const CUSTOMER_A = { id: "cust-a", firstName: "Avery", lastName: "Sample", phone: "+19415550101" };
const CUSTOMER_B = { id: "cust-b", firstName: "Blair", lastName: "Sample", phone: "+19415550102" };

function thread() {
  return {
    comms: [
      { id: "m1", channel: "sms", direction: "inbound", body: "Can you come Friday?", isRead: false, createdAt: "2026-09-05T14:00:00Z" },
      { id: "m2", channel: "sms", direction: "inbound", body: "Thanks!", isRead: true, createdAt: "2026-09-01T14:00:00Z" },
      { id: "m3", channel: "sms", direction: "outbound", body: "On it.", deliveryStatus: "queued", isRead: true, createdAt: "2026-09-05T14:05:00Z" },
    ],
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("CustomerSmsPanel", () => {
  beforeEach(() => {
    mobileState.isMobile = false;
    sessionStorage.clear();
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "staff-a", role: "admin" }));
    adminFetch.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("loads the thread, marks only the unread inbound texts read after a successful load, and tells the badge", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith("/admin/customers/cust-a/comms")) return thread();
      if (path === "/admin/communications/messages/read") return { success: true, updated: 1 };
      throw new Error(`unexpected ${path}`);
    });
    const onEvent = vi.fn();
    window.addEventListener(UNREAD_CHANGED_EVENT, onEvent);
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    expect(await screen.findByText("Can you come Friday?")).toBeInTheDocument();
    // Provider "queued" is not delivery.
    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect(screen.queryByText("Delivered")).not.toBeInTheDocument();
    await waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    const readCall = adminFetch.mock.calls.find(([p]) => p === "/admin/communications/messages/read");
    expect(JSON.parse(readCall[1].body)).toEqual({ messageIds: ["m1"] });
    window.removeEventListener(UNREAD_CHANGED_EVENT, onEvent);
  });

  it("never marks anything read when the thread fails to load, and offers a retry", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith("/admin/customers/cust-a/comms")) throw new Error("Boom");
      throw new Error(`unexpected ${path}`);
    });
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Boom");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(adminFetch.mock.calls.some(([p]) => p === "/admin/communications/messages/read")).toBe(false);
  });

  it("keeps a draft per customer across switches", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    const { rerender } = render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: "draft for Avery" } });
    rerender(<CustomerSmsPanel customer={CUSTOMER_B} open onClose={vi.fn()} />);
    expect(await screen.findByLabelText(/Message to Blair Sample/)).toHaveValue("");
    rerender(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    expect(await screen.findByLabelText(/Message to Avery Sample/)).toHaveValue("draft for Avery");
  });

  // Pre-push Codex P2: initialDraft only seeds an EMPTY draft — an existing
  // stored draft silently wins and a caller's text (e.g. "Send consultation
  // link") is lost. appendDraft joins onto whatever draft already exists
  // instead, matching how the Communications composer's own Insert Link
  // actions add a clause to the current body rather than dropping it.
  it("appendDraft joins onto an existing draft instead of being silently dropped by it", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem("c360:sms-draft:staff-a:cust-a", "already typed this");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Pick a time: https://waves.link/l/abc\n\n"} />);
    expect(await screen.findByLabelText(/Message to Avery Sample/))
      .toHaveValue("already typed this\n\nPick a time: https://waves.link/l/abc\n\n");
  });

  it("appendDraft with no existing draft becomes the whole body (never dropped for an empty draft either)", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Pick a time: https://waves.link/l/abc\n\n"} />);
    expect(await screen.findByLabelText(/Message to Avery Sample/))
      .toHaveValue("Pick a time: https://waves.link/l/abc\n\n");
  });

  // Pre-push Codex P2: a stored draft that already carries an earlier
  // consultation insert (the operator collapsed/re-expanded the lead row,
  // or clicked Send consultation link twice) must not get a SECOND copy —
  // each mint is a fresh short code, so the new URL never literally
  // matches the old one; the stale line (remembered verbatim, alongside
  // the draft — pre-push Codex P1) is replaced in place instead of
  // appended alongside it.
  it("appendDraft REPLACES an earlier consultation clause already in the stored draft, instead of appending a second one", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem(
      "c360:sms-draft:staff-a:cust-a",
      "Hi Jamie, it's Waves. Pick a time: https://waves.link/l/old111\n\nReply STOP to opt out.",
    );
    // The exact URL line an earlier insert remembered — written alongside
    // the draft by the same code path in real sessions.
    sessionStorage.setItem("c360:sms-consult-line:staff-a:cust-a", "Hi Jamie, it's Waves. Pick a time: https://waves.link/l/old111");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Hi Jamie, it's Waves. Pick a time: https://waves.link/l/new222\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    expect(box.value).not.toContain("old111");
    expect(box.value).toContain("new222");
    expect((box.value.match(/waves\.link/g) || []).length).toBe(1);
  });

  it("appendDraft leaves unrelated typed text alone while replacing only the stale consultation line", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem(
      "c360:sms-draft:staff-a:cust-a",
      "Also, we'll need someone home.\n\nPick a time: https://waves.link/l/old111\n\n",
    );
    sessionStorage.setItem("c360:sms-consult-line:staff-a:cust-a", "Pick a time: https://waves.link/l/old111");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Pick a time: https://waves.link/l/new222\n\n"} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    expect(box.value).toContain("Also, we'll need someone home.");
    expect(box.value).not.toContain("old111");
    expect(box.value).toContain("new222");
  });

  // Pre-push Codex P1: every short link (pay, review, estimate,
  // consultation) shares the same short-link host — combineAppendedDraft
  // used to drop ANY line on that host, silently deleting a pasted
  // non-consultation link. With nothing remembered yet for this identity
  // (a fresh session), the fallback requires the consultation WORDING too,
  // not just the shared host.
  it("a draft with a non-consultation short link is preserved when a consultation link is inserted", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem(
      "c360:sms-draft:staff-a:cust-a",
      "Here's your invoice: https://waves.link/l/pay1",
    );
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Pick a time for us to stop by for a free consultation: https://waves.link/l/cons1\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    expect(box.value).toContain("Here's your invoice: https://waves.link/l/pay1");
    expect(box.value).toContain("free consultation: https://waves.link/l/cons1");
  });

  // Same fallback, the other half: a stale consultation clause from BEFORE
  // this remember-the-line fix shipped (draft persisted, no remembered
  // line yet) is still recognized and replaced — by its wording, not just
  // its host — rather than left to duplicate forever.
  it("a stale consultation clause with no remembered line yet is still replaced, by template wording", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem(
      "c360:sms-draft:staff-a:cust-a",
      "Pick a time for us to stop by for a free consultation: https://waves.link/l/old111\n\nReply STOP to opt out.",
    );
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Pick a time for us to stop by for a free consultation: https://waves.link/l/new222\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    expect(box.value).not.toContain("old111");
    expect(box.value).toContain("new222");
    expect((box.value.match(/waves\.link/g) || []).length).toBe(1);
  });

  // Codex #4709 P1: StrictMode runs a setState updater twice with the same
  // previous draft. The remembered line is read before the update, so both
  // runs strip the OLD consultation line and the replacement is persisted.
  it("under StrictMode, re-inserting a consultation link replaces the previous one (draft updater stays pure)", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    const first = "Hi Avery, it's Waves. Pick a time: https://waves.link/l/old111\n\nReply STOP to opt out.";
    const second = "Hi Avery, it's Waves. Pick a time: https://waves.link/l/new222\n\nReply STOP to opt out.";
    const { rerender } = render(
      <React.StrictMode><CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={first} /></React.StrictMode>,
    );
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    await waitFor(() => expect(box.value).toContain("old111"));
    rerender(<React.StrictMode><CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={second} /></React.StrictMode>);
    await waitFor(() => expect(box.value).toContain("new222"));
    expect(box.value).not.toContain("old111");
    await waitFor(() => expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).toContain("new222"));
    expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).not.toContain("old111");
  });

  // Codex #4709 P1: the template renderer strips https://, so the real line
  // is scheme-free. Re-inserting must still replace the previous invite.
  it("re-inserting a scheme-free consultation line (the renderer's real output) replaces the previous one", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    const first = "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/old111\n\nReply STOP to opt out.";
    const second = "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/new222\n\nReply STOP to opt out.";
    const { rerender } = render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={first} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    await waitFor(() => expect(box.value).toContain("old111"));
    rerender(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={second} />);
    await waitFor(() => expect(box.value).toContain("new222"));
    expect(box.value).not.toContain("old111");
    expect((box.value.match(/wavespest\.co\/l\//g) || []).length).toBe(1);
  });

  // Codex #4709 r5 P2: the operator edited the inserted line, so the
  // remembered line is no longer in the draft verbatim — the wording + host
  // fallback must still replace the old invite.
  it("replaces an edited consultation line on re-insert (stale remembered line falls back to the heuristic)", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem("c360:sms-consult-line:staff-a:cust-a", "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/old111");
    sessionStorage.setItem("c360:sms-draft:staff-a:cust-a", "Hi Avery!! Pick a time for a free consultation: wavespest.co/l/old111\n\nReply STOP to opt out.");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/new222\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    await waitFor(() => expect(box.value).toContain("new222"));
    expect(box.value).not.toContain("old111");
  });

  // Codex #4709 r10 P2: rewording the invite (no "consultation" left) must
  // still replace the old link on re-insert — matched by its own URL.
  it("an edited invite without the word consultation is still replaced by its remembered link", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem("c360:sms-consult-line:staff-a:cust-a", "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/old111");
    sessionStorage.setItem("c360:sms-draft:staff-a:cust-a", "Hi Avery! Book your free inspection: wavespest.co/l/old111\n\nReply STOP to opt out.");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/new222\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    await waitFor(() => expect(box.value).toContain("new222"));
    expect(box.value).not.toContain("old111");
  });

  // Codex #4709 r14 P2: an edit to the remembered URL itself falls back to
  // the wording + host heuristic, and the old STOP footer is not doubled.
  it("an edited remembered URL falls back to the heuristic and never doubles the STOP line", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return { comms: [] };
      return {};
    });
    sessionStorage.setItem("c360:sms-consult-line:staff-a:cust-a", "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/old111");
    sessionStorage.setItem("c360:sms-draft:staff-a:cust-a", "Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/old11X\n\nReply STOP to opt out.");
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} appendDraft={"Hi Avery, it's Waves. Pick a time for a free consultation: wavespest.co/l/new222\n\nReply STOP to opt out."} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    await waitFor(() => expect(box.value).toContain("new222"));
    expect(box.value).not.toContain("old11X");
    expect((box.value.match(/Reply STOP to opt out\./g) || []).length).toBe(1);
  });

  it("sends once per click through the canonical route, pinned to the customer, and keeps the draft on failure", async () => {
    const send = deferred();
    adminFetch.mockImplementation(async (path, options = {}) => {
      if (path.includes("/comms")) return { comms: [] };
      if (path === "/admin/communications/sms") return send.promise;
      return {};
    });
    const onSent = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} onSent={onSent} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: "Hello there" } });
    const button = screen.getByRole("button", { name: "Send text" });
    fireEvent.click(button);
    fireEvent.click(button);
    const sends = () => adminFetch.mock.calls.filter(([p]) => p === "/admin/communications/sms");
    expect(sends()).toHaveLength(1);
    expect(JSON.parse(sends()[0][1].body)).toEqual({ to: "+19415550101", body: "Hello there", customerId: "cust-a", messageType: "manual" });
    await act(async () => { send.reject(new Error("Recipient opted out")); });
    expect(await screen.findByText("Recipient opted out")).toBeInTheDocument();
    expect(screen.getByLabelText(/Message to Avery Sample/)).toHaveValue("Hello there");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("clears the draft and reloads the thread after a successful send", async () => {
    let loads = 0;
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) { loads += 1; return { comms: [] }; }
      if (path === "/admin/communications/sms") return { sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
      return {};
    });
    const onSent = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} onSent={onSent} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: "Hello" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(loads).toBe(2));
    expect(screen.getByLabelText(/Message to Avery Sample/)).toHaveValue("");
    expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).toBeNull();
  });

  it("on a phone Return adds a line and sends nothing; only the button sends", async () => {
    mobileState.isMobile = true;
    adminFetch.mockImplementation(async (path) => (path.includes("/comms") ? { comms: [] } : { sent: true }));
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: "Hello" } });
    const sends = () => adminFetch.mock.calls.filter(([p]) => p === "/admin/communications/sms");
    // fireEvent answers true when nothing stopped the key: the box adds its own line.
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(true);
    expect(sends()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
  });

  it("links to the full conversation in the inbox and closes on Escape", async () => {
    adminFetch.mockImplementation(async (path) => (path.includes("/comms") ? thread() : {}));
    const onClose = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={onClose} />);
    await screen.findByText("Can you come Friday?");
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute("href", "/admin/communications?thread=cust-a#tab=sms");
    fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
  it("isolates drafts between staff accounts and uses exact phone history for unlinked leads", async () => {
    adminFetch.mockResolvedValue({ messages: [] });
    const lead = { firstName: "QA lead", phone: "+19415550103" };
    const { unmount } = render(<CustomerSmsPanel customer={lead} open onClose={vi.fn()} />);
    const box = await screen.findByLabelText("Message to QA lead");
    fireEvent.change(box, { target: { value: "private staff draft" } });
    expect(adminFetch).toHaveBeenCalledWith("/admin/communications/log?phone=%2B19415550103&limit=100");
    unmount();
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "staff-b" }));
    render(<CustomerSmsPanel customer={lead} open onClose={vi.fn()} />);
    expect(await screen.findByLabelText("Message to QA lead")).toHaveValue("");
  });

  it("retains the draft when the canonical transport suppresses a send", async () => {
    adminFetch.mockImplementation(async (path) => path.endsWith("/sms")
      ? { sent: true, providerMessageId: "GATE_BLOCKED", reason: "Messaging disabled" }
      : { comms: [] });
    const onSent = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} onSent={onSent} />);
    fireEvent.change(await screen.findByLabelText(/Message to Avery/), { target: { value: "Retain this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    expect(await screen.findByText("Messaging disabled")).toBeInTheDocument();
    expect(screen.getByLabelText(/Message to Avery/)).toHaveValue("Retain this");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("keeps international drafts separate from a NANP contact with the same suffix", async () => {
    adminFetch.mockResolvedValue({ messages: [] });
    const international = { firstName: "International", phone: "+449415550103" };
    const domestic = { firstName: "Domestic", phone: "+19415550103" };
    const { rerender } = render(<CustomerSmsPanel customer={international} open onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Message to International"), { target: { value: "International draft" } });
    rerender(<CustomerSmsPanel customer={domestic} open onClose={vi.fn()} />);
    expect(await screen.findByLabelText("Message to Domestic")).toHaveValue("");
    rerender(<CustomerSmsPanel customer={international} open onClose={vi.fn()} />);
    expect(await screen.findByLabelText("Message to International")).toHaveValue("International draft");
  });

  it("uses the lead outreach route and retains its provider outcome boundary", async () => {
    adminFetch.mockImplementation(async (path) => path.endsWith("/send-sms")
      ? { sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } : { messages: [] });
    const onSent = vi.fn();
    render(<CustomerSmsPanel customer={{ firstName: "QA lead", phone: "+19415550103" }} leadId="lead-qa" open onClose={vi.fn()} onSent={onSent} />);
    fireEvent.change(await screen.findByLabelText("Message to QA lead"), { target: { value: "Hello lead" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    const sent = adminFetch.mock.calls.find(([path]) => path.endsWith("/send-sms"));
    expect(sent[0]).toBe("/admin/leads/lead-qa/send-sms");
    expect(JSON.parse(sent[1].body)).toEqual({ message: "Hello lead", to: "+19415550103" });
    expect(adminFetch.mock.calls.some(([path]) => path === "/admin/communications/sms")).toBe(false);
  });

  it("keeps the panel mounted through a pending send across close, Escape, backdrop and navigation", async () => {
    const pending = deferred();
    adminFetch.mockImplementation((path) => path.endsWith("/sms") ? pending.promise : Promise.resolve({ comms: [] }));
    const onClose = vi.fn();
    const onSent = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={onClose} onSent={onSent} />);
    fireEvent.change(await screen.findByLabelText(/Message to Avery/), { target: { value: "One request only" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    const close = screen.getByRole("button", { name: "Close messages" });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    fireEvent.click(document.querySelector('div[aria-hidden="true"]'));
    expect(fireEvent.click(screen.getByRole("link", { name: "Open full conversation" }))).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(adminFetch.mock.calls.filter(([path]) => path.endsWith("/sms"))).toHaveLength(1);
    await act(async () => pending.resolve({ sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(close).not.toBeDisabled();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("notes a greeting name that differs from the record, fixes it on tap, and never blocks Send", async () => {
    const nameChecks = [];
    adminFetch.mockImplementation(async (path, opts) => {
      if (path.includes("/comms")) return { comms: [] };
      if (path === "/admin/communications/name-check") {
        const { customer_id: id, text } = JSON.parse(opts.body);
        nameChecks.push({ id, text });
        return text.includes("Avry") ? { fixes: [{ heard: "Avry", spelled: "Avery" }], text: text.replace("Avry", "Avery") } : { fixes: [], text };
      }
      return {};
    });
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: "Hi Avry, see you Friday." } });
    expect(await screen.findByText("Record says Avery")).toBeInTheDocument();
    expect(nameChecks).toEqual([{ id: "cust-a", text: "Hi Avry, see you Friday." }]);
    expect(screen.getByRole("button", { name: "Send text" })).toBeEnabled();
    expect(box).toHaveValue("Hi Avry, see you Friday.");
    fireEvent.click(screen.getByRole("button", { name: "Change to Avery" }));
    expect(box).toHaveValue("Hi Avery, see you Friday.");
    expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).toBe("Hi Avery, see you Friday.");
    await waitFor(() => expect(screen.queryByText("Record says Avery")).not.toBeInTheDocument());
  });

  it("skips the name check when the thread has no customer id", async () => {
    adminFetch.mockImplementation(async (path) => (path.includes("/comms") ? { comms: [] } : {}));
    render(<CustomerSmsPanel customer={{ firstName: "Lee", lastName: "Sample", phone: "+19415550109" }} open onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(/Message to Lee Sample/), { target: { value: "Hi Lea," } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(adminFetch.mock.calls.some(([p]) => p === "/admin/communications/name-check")).toBe(false);
  });

  it("technician login loads /admin/communications/log?customerId=... without phone= and never calls /customers/:id/comms", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/communications/log?customerId=cust-a&limit=100") {
        return {
          messages: [
            { id: "m-tech-1", direction: "inbound", body: "Gate code is 4321", isRead: false, status: "received", createdAt: "2026-09-05T14:00:00Z" },
            { id: "m-tech-2", direction: "outbound", body: "On my way", isRead: true, status: "delivered", createdAt: "2026-09-05T14:05:00Z" },
          ],
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    render(
      <CustomerSmsPanel
        customer={CUSTOMER_A}
        open
        onClose={vi.fn()}
        isAdmin={false}
        markReadOnOpen={false}
      />,
    );
    expect(await screen.findByText("Gate code is 4321")).toBeInTheDocument();
    expect(screen.getByText("On my way")).toBeInTheDocument();
    const loadedUrls = adminFetch.mock.calls.map(([p]) => p);
    expect(loadedUrls).toContain("/admin/communications/log?customerId=cust-a&limit=100");
    expect(loadedUrls.some((p) => p.includes("/comms"))).toBe(false);
    expect(loadedUrls.some((p) => p.includes("phone="))).toBe(false);
  });

  it("technician login with markReadOnOpen=false never marks unread texts read on open or on the 30s poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let logCalls = 0;
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/communications/log?customerId=cust-a&limit=100") {
        logCalls += 1;
        return {
          messages: [
            { id: "m-unread-1", direction: "inbound", body: "Please text when close", isRead: false, status: "received", createdAt: "2026-09-05T14:00:00Z" },
          ],
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    const onUnread = vi.fn();
    window.addEventListener(UNREAD_CHANGED_EVENT, onUnread);
    try {
      render(
        <CustomerSmsPanel
          customer={CUSTOMER_A}
          open
          onClose={vi.fn()}
          isAdmin={false}
          markReadOnOpen={false}
        />,
      );
      expect(await screen.findByText("Please text when close")).toBeInTheDocument();
      expect(logCalls).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(logCalls).toBeGreaterThanOrEqual(2);
      expect(adminFetch.mock.calls.some(([p]) => p === "/admin/communications/messages/read")).toBe(false);
      expect(onUnread).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(UNREAD_CHANGED_EVENT, onUnread);
    }
  });

  it("keeps customerId on the Open full conversation fallback link when the thread is empty", async () => {
    adminFetch.mockResolvedValue({ messages: [] });
    const { rerender } = render(
      <CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} isAdmin={false} markReadOnOpen={false} />,
    );
    await screen.findByText("No messages yet.");
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?phone=%2B19415550101&customerId=cust-a&action=sms#tab=sms",
    );

    rerender(
      <CustomerSmsPanel customer={{ firstName: "Unlinked", phone: "+19415550103" }} open onClose={vi.fn()} />,
    );
    await screen.findByText("No messages yet.");
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?phone=%2B19415550103&action=sms#tab=sms",
    );
  });

  it("renders a bottom sheet with subtitle, scroll lock, and backdrop close (blocked while sending) on mobile layout='sheet'", async () => {
    mobileState.isMobile = true;
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const pending = deferred();
    adminFetch.mockImplementation((path) => (path.endsWith("/sms") ? pending.promise : Promise.resolve({ comms: [] })));
    const onClose = vi.fn();
    try {
      const { unmount } = render(
        <CustomerSmsPanel
          customer={CUSTOMER_A}
          subtitle="9:00–10:00 AM · 123 Palm Ave, Bradenton"
          layout="sheet"
          open
          onClose={onClose}
        />,
      );
      const dialog = await screen.findByRole("dialog", { name: "Messages with Avery Sample" });
      expect(dialog).toHaveAttribute("data-layout", "sheet");
      expect(dialog).toHaveClass("customer-sms-sheet");
      expect(screen.getByText("9:00–10:00 AM · 123 Palm Ave, Bradenton")).toBeInTheDocument();
      expect(document.body.style.position).toBe("fixed");

      const backdrop = document.querySelector('div[aria-hidden="true"]');
      expect(backdrop).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText(/Message to Avery/), { target: { value: "Heading over" } });
      fireEvent.click(screen.getByRole("button", { name: "Send text" }));
      fireEvent.click(backdrop);
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => pending.resolve({ sent: true, providerMessageId: "SMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Close messages" })).not.toBeDisabled());
      fireEvent.click(backdrop);
      expect(onClose).toHaveBeenCalledTimes(1);

      unmount();
      expect(document.body.style.position).toBe("");
      expect(scrollToSpy).toHaveBeenCalled();
    } finally {
      scrollToSpy.mockRestore();
    }
  });

  it("leaves default mobile layout (Leads/Estimates) and desktop 420px side panel unchanged", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    mobileState.isMobile = true;
    const { rerender } = render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    const mobileDefault = await screen.findByRole("dialog", { name: "Messages with Avery Sample" });
    expect(mobileDefault).toHaveAttribute("data-layout", "fullscreen");
    expect(mobileDefault).toHaveClass("inset-0");
    expect(mobileDefault).not.toHaveClass("customer-sms-sheet");
    expect(document.querySelector('div[aria-hidden="true"]')).toBeNull();
    expect(document.body.style.position).toBe("");

    mobileState.isMobile = false;
    rerender(<CustomerSmsPanel customer={CUSTOMER_A} layout="sheet" open onClose={vi.fn()} />);
    const desktopSide = screen.getByRole("dialog", { name: "Messages with Avery Sample" });
    expect(desktopSide).toHaveAttribute("data-layout", "side-panel");
    expect(desktopSide).toHaveClass("w-[420px]");
    expect(desktopSide).not.toHaveClass("customer-sms-sheet");
    expect(document.querySelector('div[aria-hidden="true"]')).toBeInTheDocument();
  });

  it("renders no quick-reply chips by default (Leads, Estimates, Customer 360 stay unchanged)", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={vi.fn()} />);
    await screen.findByLabelText(/Message to Avery Sample/);
    expect(screen.queryByRole("group", { name: "Quick replies" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Running behind" })).not.toBeInTheDocument();
  });

  it("fills, swaps, appends, persists draft, keeps focus off the textarea, and never sends on quick-reply tap", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    const chips = buildScheduleQuickReplies("Avery");
    render(
      <CustomerSmsPanel
        customer={CUSTOMER_A}
        quickReplies={chips}
        layout="sheet"
        open
        onClose={vi.fn()}
      />,
    );
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    expect(screen.getByRole("group", { name: "Quick replies" })).toBeInTheDocument();

    const behindBtn = screen.getByRole("button", { name: "Running behind" });
    const gateBtn = screen.getByRole("button", { name: "Gate locked" });
    const dogBtn = screen.getByRole("button", { name: "Dog outside" });

    // Empty box -> full text; textarea does not steal focus (mobile keyboard stays down).
    fireEvent.click(behindBtn);
    expect(box).toHaveValue(chips[0].fullText);
    expect(document.activeElement).not.toBe(box);
    expect(behindBtn).toHaveAttribute("aria-pressed", "true");
    expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).toBe(chips[0].fullText);

    // Untouched chip -> swap cleanly to new chip.
    fireEvent.click(gateBtn);
    expect(box).toHaveValue(chips[1].fullText);
    expect(gateBtn).toHaveAttribute("aria-pressed", "true");
    expect(behindBtn).toHaveAttribute("aria-pressed", "false");
    expect(box).toHaveAttribute("rows", "4");

    // Edited / typed text -> append body without greeting on a new line, without wiping edits.
    const edited = `${chips[1].fullText} Thanks!`;
    fireEvent.change(box, { target: { value: edited } });
    fireEvent.click(dogBtn);
    expect(box).toHaveValue(`${edited}\n${chips[2].body}`);
    expect(sessionStorage.getItem("c360:sms-draft:staff-a:cust-a")).toBe(`${edited}\n${chips[2].body}`);

    // Re-tapping an already-appended chip does not duplicate it.
    fireEvent.click(dogBtn);
    expect(box).toHaveValue(`${edited}\n${chips[2].body}`);

    // Guard assertion: tapping chips never triggers a send request.
    expect(adminFetch.mock.calls.some(([p]) => p === "/admin/communications/sms")).toBe(false);
    expect(adminFetch.mock.calls.some(([p]) => p.endsWith("/send-sms"))).toBe(false);
  });

  it("disables quick-reply chips while a send is in flight", async () => {
    const pending = deferred();
    adminFetch.mockImplementation((path) => (path.endsWith("/sms") ? pending.promise : Promise.resolve({ comms: [] })));
    const chips = buildScheduleQuickReplies("Avery");
    render(<CustomerSmsPanel customer={CUSTOMER_A} quickReplies={chips} layout="sheet" open onClose={vi.fn()} />);
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.click(screen.getByRole("button", { name: "Running behind" }));
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));

    const gateBtn = screen.getByRole("button", { name: "Gate locked" });
    expect(gateBtn).toBeDisabled();
    fireEvent.click(gateBtn);
    expect(box).toHaveValue(chips[0].fullText);

    await act(async () => pending.resolve({ sent: true, providerMessageId: "SMcccccccccccccccccccccccccccccccc" }));
    await waitFor(() => expect(box).toHaveValue(""));
    expect(gateBtn).not.toBeDisabled();
  });

  it("pins mobile sheet to visual viewport on composer focus, delays blur collapse, blurs on close, and keeps Send tap from blurring", async () => {
    mobileState.isMobile = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    adminFetch.mockResolvedValue({ comms: [] });
    const onClose = vi.fn();
    try {
      render(<CustomerSmsPanel customer={CUSTOMER_A} quickReplies={buildScheduleQuickReplies("Avery")} layout="sheet" open onClose={onClose} />);
      const dialog = await screen.findByRole("dialog", { name: "Messages with Avery Sample" });
      const box = screen.getByLabelText(/Message to Avery Sample/);
      const composer = dialog.querySelector(".customer-sms-composer");
      const header = dialog.querySelector(".customer-sms-header");
      const list = dialog.querySelector(".customer-sms-list");

      // Visual-viewport sheet never relies on inline --keyboard-inset paddingBottom.
      expect(composer.style.paddingBottom).toBe("");
      expect(header).toHaveClass("touch-none");
      expect(list).toHaveClass("overscroll-contain");
      expect(dialog).not.toHaveAttribute("data-composer-focused");

      // Focusing the textarea switches to the top-anchored mobile keyboard layout immediately.
      fireEvent.focus(box);
      expect(dialog).toHaveAttribute("data-composer-focused", "true");

      // Mousedown on Send prevents blur so a tap never drops mid-re-layout.
      fireEvent.change(box, { target: { value: "Heading over" } });
      const sendBtn = screen.getByRole("button", { name: "Send text" });
      const downEvt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      sendBtn.dispatchEvent(downEvt);
      expect(downEvt.defaultPrevented).toBe(true);

      // Blur delays collapse by 150ms so switching controls doesn't flicker.
      fireEvent.blur(box);
      expect(dialog).toHaveAttribute("data-composer-focused", "true");
      act(() => { vi.advanceTimersByTime(160); });
      expect(dialog).not.toHaveAttribute("data-composer-focused");

      // Refocus, then close via backdrop: active textarea blurs before onClose so iOS resets offsetTop.
      box.focus();
      expect(document.activeElement).toBe(box);
      const backdrop = document.querySelector('div[aria-hidden="true"]');
      expect(backdrop).toHaveClass("touch-none");
      fireEvent.click(backdrop);
      expect(document.activeElement).not.toBe(box);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows scroll affordances when quick replies overflow, scrolls on arrow click/wheel, resets on customer switch, and uses two rows above 6 chips", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    const manyChips = Array.from({ length: 8 }, (_, idx) => ({
      id: `chip_${idx}`,
      label: `Option ${idx + 1}`,
      body: `Body ${idx + 1}.`,
      fullText: `Hi Avery, it's Waves. Body ${idx + 1}.`,
    }));
    const { rerender } = render(
      <CustomerSmsPanel customer={CUSTOMER_A} quickReplies={manyChips} layout="sheet" open onClose={vi.fn()} />,
    );
    const strip = await screen.findByRole("group", { name: "Quick replies" });
    expect(strip).toHaveClass("quick-reply-strip--two-row");

    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
    strip.scrollLeft = 0;
    fireEvent.scroll(strip);

    const rightArrow = screen.getByRole("button", { name: "Scroll quick replies right" });
    expect(screen.queryByRole("button", { name: "Scroll quick replies left" })).not.toBeInTheDocument();

    // Vertical wheel translates to horizontal scroll without blurring or sending.
    const wheelEvt = new WheelEvent("wheel", { deltaY: 120, deltaX: 0, bubbles: true, cancelable: true });
    strip.dispatchEvent(wheelEvt);
    expect(strip.scrollLeft).toBe(120);
    expect(wheelEvt.defaultPrevented).toBe(true);
    fireEvent.scroll(strip);
    expect(screen.getByRole("button", { name: "Scroll quick replies left" })).toBeInTheDocument();

    // Right arrow advances scrollLeft; mousedown prevents focus loss.
    const arrowDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    rightArrow.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);
    fireEvent.click(rightArrow);
    expect(strip.scrollLeft).toBeGreaterThan(120);

    // Switching customer resets scrollLeft back to 0.
    rerender(<CustomerSmsPanel customer={CUSTOMER_B} quickReplies={manyChips} layout="sheet" open onClose={vi.fn()} />);
    await waitFor(() => expect(strip.scrollLeft).toBe(0));
  });

  it("refuses to render or fetch for a technician without a customerId (never queries log?phone=)", async () => {
    adminFetch.mockResolvedValue({ messages: [] });
    render(
      <CustomerSmsPanel
        customer={{ firstName: "Unlinked", phone: "+19415550109" }}
        open
        onClose={vi.fn()}
        isAdmin={false}
        markReadOnOpen={false}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(adminFetch).not.toHaveBeenCalled();
  });

  it("closes on Open full conversation when idle so same-shell navigation clears the panel", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    const onClose = vi.fn();
    render(<CustomerSmsPanel customer={CUSTOMER_A} open onClose={onClose} />);
    await screen.findByText("No messages yet.");
    fireEvent.click(screen.getByRole("link", { name: "Open full conversation" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("passes fromNumber to POST /sms, shows the sending line, and carries fromNumber + #tab=sms in Open full conversation", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/comms")) return thread();
      if (path === "/admin/communications/sms") return { sent: true, providerMessageId: "SMeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" };
      return { success: true };
    });
    render(
      <CustomerSmsPanel
        customer={CUSTOMER_A}
        fromNumber="+19412975749"
        layout="sheet"
        open
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("Can you come Friday?");
    expect(screen.getByText(/Sending from/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?thread=cust-a&fromNumber=%2B19412975749#tab=sms",
    );
    fireEvent.change(screen.getByLabelText(/Message to Avery Sample/), { target: { value: "Calling you back shortly" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    await waitFor(() => {
      const sendCall = adminFetch.mock.calls.find(([p]) => p === "/admin/communications/sms");
      expect(sendCall).toBeTruthy();
      expect(JSON.parse(sendCall[1].body)).toEqual({
        to: "+19415550101",
        body: "Calling you back shortly",
        customerId: "cust-a",
        fromNumber: "+19412975749",
        messageType: "manual",
      });
    });
  });

  it("carries fromNumber + #tab=sms on phone-only Open full conversation and keeps draft on WEBSITE_LINE_FIRST_CONTACT refusal", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.includes("/log")) return { messages: [] };
      if (path === "/admin/communications/sms") {
        throw new Error("That line is shown only on a Waves website. Use it only for someone who already called or texted it, or pick another line.");
      }
      return {};
    });
    render(
      <CustomerSmsPanel
        customer={{ firstName: "", lastName: "", phone: "+19415550199" }}
        fromNumber="+19412975749"
        layout="sheet"
        open
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("No messages yet.");
    expect(screen.getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?phone=%2B19415550199&fromNumber=%2B19412975749&action=sms#tab=sms",
    );
    const box = screen.getByLabelText("Message to Customer");
    fireEvent.change(box, { target: { value: "Missed your call" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    expect(await screen.findByText(/shown only on a Waves website/)).toBeInTheDocument();
    expect(box).toHaveValue("Missed your call");
  });
});

describe("CustomerSmsProvider (Phase 3 shell host)", () => {
  beforeEach(() => {
    mobileState.isMobile = false;
    sessionStorage.clear();
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "staff-a", role: "admin" }));
    adminFetch.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function Harness({ customer = CUSTOMER_A, options = { layout: "sheet" }, onMount }) {
    const open = useCustomerSms();
    React.useEffect(() => { onMount?.(); }, [onMount]);
    return <button type="button" onClick={() => open?.(customer, options)}>Launch SMS</button>;
  }

  it("fails closed on role, ignores caller isAdmin escalation, and refuses phone-only opens for technicians", async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path === "/admin/communications/log?customerId=cust-a&limit=100") {
        return { messages: [{ id: "m1", direction: "inbound", body: "Tech thread", isRead: false, status: "received", createdAt: "2026-09-05T14:00:00Z" }] };
      }
      throw new Error(`unexpected ${path}`);
    });
    const { rerender } = render(
      <CustomerSmsProvider isAdmin={false} markReadOnOpen={false} userId="tech-1">
        <Harness customer={{ firstName: "PhoneOnly", phone: "+19415550199" }} options={{ isAdmin: true, markReadOnOpen: true }} />
      </CustomerSmsProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(adminFetch).not.toHaveBeenCalled();

    rerender(
      <CustomerSmsProvider isAdmin={false} markReadOnOpen={false} userId="tech-1">
        <Harness customer={CUSTOMER_A} options={{ isAdmin: true, markReadOnOpen: true }} />
      </CustomerSmsProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    expect(await screen.findByText("Tech thread")).toBeInTheDocument();
    expect(adminFetch.mock.calls.some(([p]) => p === "/admin/communications/messages/read")).toBe(false);
    expect(adminFetch.mock.calls.some(([p]) => p.includes("/comms"))).toBe(false);
  });

  it("closes on userId change without remounting children", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    const mounts = vi.fn();
    const { rerender } = render(
      <CustomerSmsProvider isAdmin userId="staff-a">
        <Harness onMount={mounts} />
      </CustomerSmsProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    expect(await screen.findByRole("dialog", { name: "Messages with Avery Sample" })).toBeInTheDocument();
    expect(mounts).toHaveBeenCalledTimes(1);

    rerender(
      <CustomerSmsProvider isAdmin userId="staff-b">
        <Harness onMount={mounts} />
      </CustomerSmsProvider>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mounts).toHaveBeenCalledTimes(1);
  });

  it("auto-closes on pathname change and POP navigation, but stays open on same-path REPLACE/PUSH", async () => {
    adminFetch.mockResolvedValue({ comms: [] });
    const { rerender } = render(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/customers" routeKey="/admin/customers?page=1" navigationType="PUSH">
        <Harness />
      </CustomerSmsProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    // Same-path REPLACE (background search param update) must NOT close.
    rerender(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/customers" routeKey="/admin/customers?page=2" navigationType="REPLACE">
        <Harness />
      </CustomerSmsProvider>,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // POP to a different search URL closes.
    rerender(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/customers" routeKey="/admin/customers?page=1" navigationType="POP">
        <Harness />
      </CustomerSmsProvider>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Reopen, then change pathname -> closes.
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    rerender(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/dispatch" routeKey="/admin/dispatch" navigationType="PUSH">
        <Harness />
      </CustomerSmsProvider>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("defers route auto-close while a send is in flight: closes on success and stays open with draft on failure", async () => {
    const firstSend = deferred();
    adminFetch.mockImplementation((path) => (path === "/admin/communications/sms" ? firstSend.promise : Promise.resolve({ comms: [] })));
    const { rerender } = render(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/customers" routeKey="/admin/customers" navigationType="PUSH">
        <Harness />
      </CustomerSmsProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Launch SMS" }));
    fireEvent.change(await screen.findByLabelText(/Message to Avery/), { target: { value: "Do not double send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));

    // Route changes mid-send -> panel stays mounted.
    rerender(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/dispatch" routeKey="/admin/dispatch" navigationType="PUSH">
        <Harness />
      </CustomerSmsProvider>,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Send fails -> panel stays open with error and draft retained.
    await act(async () => { firstSend.reject(new Error("Network dropped")); });
    expect(await screen.findByText("Network dropped")).toBeInTheDocument();
    expect(screen.getByLabelText(/Message to Avery/)).toHaveValue("Do not double send");

    // Retry succeeds after another route change -> closes once settled.
    const secondSend = deferred();
    adminFetch.mockImplementation((path) => (path === "/admin/communications/sms" ? secondSend.promise : Promise.resolve({ comms: [] })));
    fireEvent.click(screen.getByRole("button", { name: "Send text" }));
    rerender(
      <CustomerSmsProvider isAdmin userId="staff-a" routePathname="/admin/reviews" routeKey="/admin/reviews" navigationType="PUSH">
        <Harness />
      </CustomerSmsProvider>,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => { secondSend.resolve({ sent: true, providerMessageId: "SMdddddddddddddddddddddddddddddddd" }); });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
