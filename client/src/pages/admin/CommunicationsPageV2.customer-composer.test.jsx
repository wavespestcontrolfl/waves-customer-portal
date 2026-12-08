// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsTab } from "./CommunicationsPageV2";
import { buildAiDraftPayload } from "./AiDraftMetaPanel";
import { reloadHoldNames } from "../../lib/reloadHolds";

const speech = vi.hoisted(() => ({ callback: null, toggle: vi.fn() }));
vi.mock("../../hooks/useSpeechDictation", () => ({ default: (callback) => {
  speech.callback = callback;
  return { listening: false, supported: true, toggle: speech.toggle };
} }));
const compression = vi.hoisted(() => ({ wait: null }));
vi.mock("../../utils/imageCompression", async (original) => ({
  ...await original(),
  fitImagesToBudget: async (files) => {
    await compression.wait;
    return { ok: true, files };
  },
}));

const customer = { id: "customer-a", phone: "+19415550100" };
const line = "+19415550199";
const customerMessages = [
  { channel: "sms", contactPhone: customer.phone, ourEndpointId: line, ourEndpointLabel: "Test line", direction: "inbound", body: "Please close the side gate.", createdAt: "2024-07-02T12:00:00Z" },
  { channel: "sms", contactPhone: customer.phone, ourEndpointId: "+19415550198", direction: "inbound", body: "Other line", createdAt: "2024-07-01T12:00:00Z" },
  { channel: "sms", contactPhone: "+19415550101", ourEndpointId: line, direction: "inbound", body: "Other contact", createdAt: "2024-07-01T12:00:00Z" },
];
let responses;
const response = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
const requests = (path) => fetch.mock.calls.filter(([url]) => String(url).endsWith(path));
const bodyOf = (path) => JSON.parse(requests(path)[0][1].body);
function setup() {
  const onSent = vi.fn();
  const view = render(<SmsTab active customer={customer} customerMessages={customerMessages} onSent={onSent} />, { wrapper: MemoryRouter });
  return { ...view, onSent, field: screen.getByRole("textbox", { name: "Text message" }) };
}
beforeEach(() => {
  responses = {};
  localStorage.setItem("waves_admin_token", "test-token");
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const value = responses[String(url).replace(/^\/api/, "")];
    return response(typeof value === "function" ? await value() : value || {});
  }));
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:qa-preview");
    static revokeObjectURL = vi.fn();
  });
});
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); compression.wait = null; window.history.replaceState({}, "", "/"); });

it("keeps inbox filters and log loading out of the Customer360 composer", () => {
  setup();

  expect(screen.queryByRole("combobox", { name: "Filter conversations" })).not.toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).includes("/admin/communications/log?"))).toBe(false);
});

it("shows gated customer-history feedback, retries through the existing loader, and preserves the draft", () => {
  const retryHistory = vi.fn();
  const view = render(
    <SmsTab
      active
      customer={customer}
      customerMessages={[]}
      customerHistoryError="Message history could not be loaded."
      feedbackEnabled
      onRetryCustomerHistory={retryHistory}
    />,
    { wrapper: MemoryRouter },
  );
  const field = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(field, { target: { value: "Keep this draft while retrying" } });

  expect(screen.getByRole("alert")).toHaveTextContent("Message history could not be loaded.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retryHistory).toHaveBeenCalledOnce();
  expect(field).toHaveValue("Keep this draft while retrying");

  view.rerender(
    <SmsTab
      active
      customer={customer}
      customerMessages={customerMessages}
      feedbackEnabled
      onRetryCustomerHistory={retryHistory}
    />,
  );
  expect(screen.queryByText("Message history could not be loaded.")).not.toBeInTheDocument();
  expect(field).toHaveValue("Keep this draft while retrying");
});

it("keeps customer-history feedback hidden when the gate is off", () => {
  const retryHistory = vi.fn();
  render(
    <SmsTab
      active
      customer={customer}
      customerMessages={[]}
      customerHistoryError="Message history could not be loaded."
      onRetryCustomerHistory={retryHistory}
    />,
    { wrapper: MemoryRouter },
  );

  expect(screen.queryByText("Message history could not be loaded.")).not.toBeInTheDocument();
  expect(retryHistory).not.toHaveBeenCalled();
});

it("keeps the profile recipient and thread line, sends once, and clears only on provider acceptance", async () => {
  window.history.replaceState({}, "", "/?phone=9415550197&draftId=unrelated");
  let accept;
  responses["/admin/communications/sms"] = () => new Promise((resolve) => { accept = resolve; });
  const { field, onSent } = setup();
  expect(screen.queryByPlaceholderText("Search by name or enter phone number…")).not.toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  expect(screen.getByRole("combobox", { name: "Send from" })).toBeDisabled();
  fireEvent.change(field, { target: { value: "Hello" } });
  const send = screen.getByRole("button", { name: "Send" });
  fireEvent.click(send); fireEvent.click(send);
  expect(requests("/admin/communications/sms")).toHaveLength(1);
  expect(bodyOf("/admin/communications/sms")).toMatchObject({ to: customer.phone, customerId: customer.id, fromNumber: line, body: "Hello" });
  expect(field).toHaveValue("Hello");
  await act(async () => { accept({ sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }); });
  expect(field).toHaveValue("");
  expect(onSent).toHaveBeenCalledOnce();
  expect(requests("/admin/drafts/unrelated")).toHaveLength(0);
  expect(requests("/admin/communications/stats")).toHaveLength(0);
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  expect(screen.getByRole("combobox", { name: "Send from" })).toBeDisabled();
});

it.each([{ name: "empty cache", cached: [] }, { name: "stale cache", cached: customerMessages }])("applies refreshed customer sender context without discarding the draft ($name)", async ({ cached }) => {
  const view = render(<SmsTab active customer={customer} customerMessages={cached} />, { wrapper: MemoryRouter });
  const field = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(field, { target: { value: "Keep this draft" } });
  const refreshedLine = "+19415550197";
  view.rerender(<SmsTab active customer={customer} customerMessages={[
    { ...customerMessages[0], ourEndpointId: refreshedLine }, ...customerMessages,
  ]} />);
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(refreshedLine);
  expect(field).toHaveValue("Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(bodyOf("/admin/communications/sms")).toMatchObject({ fromNumber: refreshedLine, body: "Keep this draft" });
  await act(async () => {});
});

it("does not choose another contact's sending line when international numbers share a suffix", () => {
  const intl = { ...customer, phone: "+442025550100" };
  render(<SmsTab active customer={intl} customerMessages={[
    { ...customerMessages[0], contactPhone: "+12025550100", ourEndpointId: "+19415550197" },
    { ...customerMessages[0], contactPhone: intl.phone },
  ]} />, { wrapper: MemoryRouter });
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
});

it("retains a suppressed message and does not report it as sent", async () => {
  responses["/admin/communications/sms"] = { sent: true, providerMessageId: "GATE_BLOCKED", reason: "Sending disabled" };
  const { field, onSent } = setup();
  fireEvent.change(field, { target: { value: "Keep this draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Failed: Sending disabled")).toBeInTheDocument();
  expect(field).toHaveValue("Keep this draft");
  expect(onSent).not.toHaveBeenCalled();
});

it("uses this conversation for AI draft and preserves edits made while the draft is pending", async () => {
  let resolveDraft;
  responses["/admin/communications/ai-draft"] = () => new Promise((resolve) => { resolveDraft = resolve; });
  const { field } = setup();
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(bodyOf("/admin/communications/ai-draft")).toEqual(expect.objectContaining({
    customerPhone: customer.phone,
    customerId: customer.id,
    lastMessage: "Please close the side gate.",
  }));
  fireEvent.change(field, { target: { value: "Staff edit" } });
  await act(async () => { resolveDraft({ draft: "Generated answer" }); });
  expect(field).toHaveValue("Staff edit");
  // Legacy (non-rich) draft keeps 160-char single-segment cap
  fireEvent.change(field, { target: { value: "" } });
  responses["/admin/communications/ai-draft"] = { draft: "A".repeat(220) };
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  await waitFor(() => expect(field).toHaveValue("A".repeat(160)));
  // Rich (gate ON) draft preserves multi-paragraph >160 chars + metadata panel
  fireEvent.change(field, { target: { value: "" } });
  const longMultiPara = "Hi, this is Waves. Congrats on the new place!\n\nOur first general pest visit covers inside and outside perimeter, garage, lanai, and beds around the house.\n\nWhat is the street address so we can put a quote together?";
  responses["/admin/communications/ai-draft"] = {
    rich: true,
    draft: longMultiPara,
    ownerContext: ["Line: GBP — Sarasota", "Draft quote EST-2026-9001 on file"],
    mismatchWarning: "Customer asked about mosquito. Quote EST-2026-9001 covers pest only.",
    segments: 2,
  };
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  await waitFor(() => expect(field).toHaveValue(longMultiPara));
  expect(screen.getByTestId("ai-draft-meta")).toHaveTextContent("EST-2026-9001");
  expect(screen.getByTestId("ai-draft-meta")).toHaveTextContent("mosquito");
  expect(screen.getByTestId("ai-draft-meta")).toHaveTextContent("2 SMS segments");
});

it("shows sensitive-hold notice, clears prior unedited AI draft, and keeps hold notice visible", async () => {
  responses["/admin/communications/ai-draft"] = {
    rich: true,
    draft: "Previous unedited draft",
    ownerContext: ["Line: Main"],
    segments: 1,
  };
  const { field } = setup();
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  await waitFor(() => expect(field).toHaveValue("Previous unedited draft"));
  responses["/admin/communications/ai-draft"] = {
    draft: "",
    sensitiveHold: true,
    holdReason: "Legal or regulatory concern detected — handle personally.",
    ownerContext: ["Open balance: $130.00."],
  };
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(await screen.findByText(/Held for personal reply: Legal or regulatory concern detected/)).toBeInTheDocument();
  await waitFor(() => expect(field).toHaveValue(""));
  expect(screen.getByText(/Held for personal reply: Legal or regulatory concern detected/)).toBeInTheDocument();
});

it("clears aiDrafting and ignores stale AI Draft response when switching customer mid-request", async () => {
  let resolveDraft;
  responses["/admin/communications/ai-draft"] = () => new Promise((resolve) => { resolveDraft = resolve; });
  const view = setup();
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(screen.getByRole("button", { name: /Drafting/i })).toBeDisabled();
  const nextCustomer = { id: "customer-b", phone: "+19415550177" };
  view.rerender(<SmsTab active customer={nextCustomer} customerMessages={[]} onSent={view.onSent} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "AI Draft" })).not.toBeDisabled());
  await act(async () => { resolveDraft({ rich: true, draft: "Stale customer-a draft", ownerContext: ["Stale"] }); });
  expect(view.field).toHaveValue("");
  expect(screen.queryByTestId("ai-draft-meta")).not.toBeInTheDocument();
});

it("clears unedited AI draft on line or recipient switch without erasing edits or another customer's draft", async () => {
  responses["/admin/communications/ai-draft"] = {
    rich: true,
    draft: "Draft on line A",
    ownerContext: ["Line A note"],
    mismatchWarning: "Quote mismatch warning",
    segments: 1,
  };
  const customerB = { id: "customer-b", phone: "+19415550177" };
  const view = render(<SmsTab active customer={customerB} customerMessages={[]} onSent={vi.fn()} />, { wrapper: MemoryRouter });
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Draft on line A" } });
  view.rerender(<SmsTab active customer={customer} customerMessages={[]} onSent={vi.fn()} />);
  const field = screen.getByRole("textbox", { name: "Text message" });
  const sendFrom = screen.getByRole("combobox", { name: "Send from" });
  fireEvent.change(sendFrom, { target: { value: "+19412975749" } });
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(await screen.findByTestId("ai-draft-meta")).toHaveTextContent("Quote mismatch warning");
  expect(field).toHaveValue("Draft on line A");
  // Switching lines clears unedited AI draft + warnings
  fireEvent.change(sendFrom, { target: { value: "+19414910407" } });
  await waitFor(() => expect(screen.queryByTestId("ai-draft-meta")).not.toBeInTheDocument());
  expect(field).toHaveValue("");
  // Switching away to customer B clears customer A's unedited AI draft while keeping customer B's saved text intact
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(await screen.findByTestId("ai-draft-meta")).toBeInTheDocument();
  view.rerender(<SmsTab active customer={customerB} customerMessages={[]} onSent={vi.fn()} />);
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Draft on line A");
  view.rerender(<SmsTab active customer={customer} customerMessages={[]} onSent={vi.fn()} />);
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("");
  // Reloading preserves the mismatch warning for an unedited AI draft when signed-in owner drafts persist
  const withOwner = (el) => (
    <MemoryRouter>
      <Routes>
        <Route element={<Outlet context={{ user: { id: "owner-1", role: "admin" } }} />}>
          <Route path="*" element={el} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  view.unmount();
  const signedIn = render(withOwner(<SmsTab active customer={customer} customerMessages={[]} onSent={vi.fn()} />));
  fireEvent.change(screen.getByRole("combobox", { name: "Send from" }), { target: { value: "+19414910407" } });
  fireEvent.click(screen.getByRole("button", { name: "AI Draft" }));
  expect(await screen.findByTestId("ai-draft-meta")).toHaveTextContent("Quote mismatch warning");
  signedIn.unmount();
  render(withOwner(<SmsTab active customer={customer} customerMessages={[]} onSent={vi.fn()} />));
  expect(await screen.findByTestId("ai-draft-meta")).toHaveTextContent("Quote mismatch warning");
  // Staff edit after AI Draft survives line switch while stale warnings clear
  fireEvent.change(screen.getByRole("textbox", { name: "Text message" }), { target: { value: "Staff custom edit" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Send from" }), { target: { value: "+19412975749" } });
  await waitFor(() => expect(screen.queryByTestId("ai-draft-meta")).not.toBeInTheDocument());
  expect(screen.getByRole("textbox", { name: "Text message" })).toHaveValue("Staff custom edit");
});

it("never leaks outbound or job_* recruiting messages into buildAiDraftPayload even when selected via replyContext", () => {
  const payload = buildAiDraftPayload({
    customer: null,
    customerMessages: [],
    messages: [
      { id: "m-job", direction: "outbound", messageType: "job_interview_invite", from: line, to: customer.phone, body: "Interview link https://secret" },
      { id: "m-ok", direction: "inbound", messageType: "general", from: customer.phone, to: line, body: "Need ant spray" },
    ],
    toNumber: customer.phone,
    fromNumber: line,
    selectedCustomerId: null,
    replyContext: { messageId: "m-job", messageType: "job_interview_invite" },
    phoneKey: (v) => String(v || "").replace(/\D/g, "").slice(-10),
  });
  expect(payload.lastMessage).toBe("Need ant spray");
  expect(payload.messageId).toBe("m-ok");
});

it("rewrites against only the selected phone and business line and accepts dictated text", async () => {
  responses["/admin/communications/rewrite-sms"] = { body: "We will close the gate after service." };
  const { field } = setup();
  act(() => speech.callback("close gate"));
  expect(field).toHaveValue("close gate");
  fireEvent.click(screen.getByRole("button", { name: "Start voice dictation" }));
  expect(speech.toggle).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Rewrite message in Waves tone" }));
  expect(bodyOf("/admin/communications/rewrite-sms")).toMatchObject({ customerId: customer.id, customerPhone: customer.phone, lastInboundMessage: "Please close the side gate.", recentMessages: [{ direction: "inbound", body: "Please close the side gate.", createdAt: "2024-07-02T12:00:00Z" }] });
  await waitFor(() => expect(field).toHaveValue("We will close the gate after service."));
});

it("uploads signed attachment metadata, blocks scheduling MMS, and supports an immediate MMS", async () => {
  const attachment = { url: "https://example.invalid/qa.png", key: "qa/image", fileName: "qa.png", size: 4, mimeType: "image/png", attachmentToken: "synthetic-signed-token" };
  responses["/admin/communications/attach"] = { attachments: [attachment] };
  responses["/admin/communications/sms"] = { sent: true, providerMessageId: "MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
  const { container, onSent } = setup();
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(["test"], "qa.png", { type: "image/png" })] } });
  await screen.findByRole("button", { name: "Remove qa.png" });
  fireEvent.change(screen.getByRole("combobox", { name: "Send timing" }), { target: { value: "tomorrow_8" } });
  fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
  expect(await screen.findByText(/Attachments aren't supported on scheduled sends/)).toBeInTheDocument();
  expect(requests("/admin/communications/schedule-sms")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Remove qa.png" })).toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Send timing" }), { target: { value: "now" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(bodyOf("/admin/communications/sms")).toMatchObject({ mediaUrls: [attachment.url], mediaAttachments: [attachment] });
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(screen.queryByRole("button", { name: "Remove qa.png" })).not.toBeInTheDocument();
});

it("holds an out-of-date tab reload from the photo pick while it is compressed, until its upload lands in the stored draft", async () => {
  let finishCompression;
  compression.wait = new Promise((resolve) => { finishCompression = resolve; });
  const attachment = { url: "https://example.invalid/qa.png", key: "qa/image", fileName: "qa.png", size: 4, mimeType: "image/png", attachmentToken: "synthetic-signed-token" };
  responses["/admin/communications/attach"] = { attachments: [attachment] };
  const { container } = setup();
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(["test"], "qa.png", { type: "image/png" })] } });
  expect(reloadHoldNames()).toContain("text-attachment");
  expect(requests("/admin/communications/attach")).toHaveLength(0);
  await act(async () => finishCompression());
  await screen.findByRole("button", { name: "Remove qa.png" });
  await waitFor(() => expect(reloadHoldNames()).not.toContain("text-attachment"));
  expect(requests("/admin/communications/attach")).toHaveLength(1);
});

it("schedules text for 8 AM Eastern tomorrow through the existing scheduler", async () => {
  responses["/admin/communications/schedule-sms"] = { success: true, id: "scheduled-qa" };
  const { field, onSent } = setup();
  fireEvent.change(field, { target: { value: "Scheduled note" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Send timing" }), { target: { value: "tomorrow_8" } });
  fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
  const payload = bodyOf("/admin/communications/schedule-sms");
  expect(payload).toMatchObject({ to: customer.phone, customerId: customer.id, fromNumber: line, body: "Scheduled note" });
  expect(payload.scheduledFor).toMatch(/^\d{4}-\d{2}-\d{2}T08:00$/);
  expect(payload.scheduledFor.slice(0, 10) > new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })).toBe(true);
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(requests("/admin/communications/sms")).toHaveLength(0);
});

it("reads older customer conversations through the loaded snapshot even when the displayed messages are already read", async () => {
  const readScope = { conversationIds: ["recent-conversation", "older-conversation"], readBefore: "2024-07-02T12:01:00Z" };
  const messages = [{ id: "recent-message", conversationId: "recent-conversation", channel: "sms", direction: "inbound", isRead: true, createdAt: "2024-07-02T12:00:00Z" }];
  const view = render(<SmsTab active={false} customer={customer} customerMessages={messages} customerReadScope={readScope} />, { wrapper: MemoryRouter });
  expect(requests("/admin/communications/messages/read")).toHaveLength(0);
  view.rerender(<SmsTab active customer={customer} customerMessages={messages} customerReadScope={readScope} />);
  await waitFor(() => expect(requests("/admin/communications/messages/read")).toHaveLength(1));
  expect(bodyOf("/admin/communications/messages/read")).toEqual({ messageIds: [], conversationIds: readScope.conversationIds, readBefore: readScope.readBefore });
});

// codex #4213 P2: smsThreadKey keeps the full identity of an international
// number, so the customer-mode history filter must use the same key or an
// international customer's rewrite loses every recent message.
it("keeps an international customer's history in the rewrite request", async () => {
  responses["/admin/communications/rewrite-sms"] = { body: "Tuesday works for us." };
  const intl = { id: "customer-uk", phone: "+442079460958" };
  const intlMessages = [
    { channel: "sms", contactPhone: intl.phone, ourEndpointId: line, ourEndpointLabel: "Test line", direction: "inbound", body: "Can you come Tuesday?", createdAt: "2024-07-02T12:00:00Z" },
    { channel: "sms", contactPhone: "+12079460958", ourEndpointId: line, direction: "inbound", body: "US lookalike", createdAt: "2024-07-01T12:00:00Z" },
  ];
  render(<SmsTab active customer={intl} customerMessages={intlMessages} onSent={vi.fn()} />, { wrapper: MemoryRouter });
  const field = screen.getByRole("textbox", { name: "Text message" });
  fireEvent.change(field, { target: { value: "tuesday works" } });
  fireEvent.click(screen.getByRole("button", { name: "Rewrite message in Waves tone" }));
  expect(bodyOf("/admin/communications/rewrite-sms")).toMatchObject({ customerId: intl.id, customerPhone: intl.phone, lastInboundMessage: "Can you come Tuesday?", recentMessages: [{ direction: "inbound", body: "Can you come Tuesday?" }] });
  await waitFor(() => expect(field).toHaveValue("Tuesday works for us."));
});

it("the IMMEDIATE composer send carries replyToMessageId (the answered inbox row), not only the scheduled one (Codex #4623 r26 P1)", async () => {
  // Source contract: the recruiting rail decision on the server keys on this
  // field, so the payload that Text back actually sends must include it.
  const fs = await import("node:fs");
  const path = await import("node:path");
  // vitest runs from client/ locally and in CI; tolerate a repo-root cwd too
  const candidates = ["src/pages/admin/CommunicationsPageV2.jsx", "client/src/pages/admin/CommunicationsPageV2.jsx"].map((rel) => path.resolve(process.cwd(), rel));
  const src = fs.readFileSync(candidates.find((f) => fs.existsSync(f)), "utf8");
  const immediate = src.slice(src.indexOf('adminFetch("/admin/communications/sms", {'));
  const payload = immediate.slice(0, immediate.indexOf("});") + 3);
  // The field only rides along when the context still matches the live
  // compose target (Codex #4623 r28 P1) — a diverged recipient/customer
  // must send `undefined`, not the stale messageId. ONE guarded value,
  // computed at the top of handleSend...
  const sendFn = src.slice(src.indexOf("const handleSend = async () => {"));
  expect(sendFn).toMatch(
    /const carriedReplyToMessageId =\s*replyContext\s*&&\s*phoneKey\(toNumber\) === replyContext\.phone\s*&&\s*\(selectedCustomerId \|\| null\) === \(replyContext\.customerId \|\| null\)\s*\?\s*replyContext\.messageId\s*:\s*undefined;/,
  );
  // ...carried on the immediate send AND the scheduled send (Codex #4623
  // r30 P1): the server refuses to schedule an applicant reply, so a
  // retained recruiting context cannot become a queued customer text.
  expect(payload).toMatch(/replyToMessageId: carriedReplyToMessageId,/);
  const scheduled = src.slice(src.indexOf('adminFetch("/admin/communications/schedule-sms", {'));
  const scheduledPayload = scheduled.slice(0, scheduled.indexOf("});") + 3);
  expect(scheduledPayload).toMatch(/replyToMessageId: carriedReplyToMessageId,/);
  // both Text back entry points feed that context, now tagged with the
  // recipient (phone) and customer it was minted for.
  expect(src).toMatch(/onReply\(contactPhone, ourNumber, m\.customerId, \{ messageId: m\.id, messageType: m\.messageType \}\)/);
  expect(src).toMatch(/onReply\(contactPhone, thread\.ourNumber, thread\.customerId, latestInboundContext\(thread\.messages\)\)/);
  expect(src).toContain("selectSmsRecipient(contactPhone, ourNumber, customerId, replyTo)");
  expect(src).toContain("selectSmsRecipient(phone, from, customerId, replyTo)");
});

it("clears a stale reply context when the compose target diverges, and always on a completed send (Codex #4623 P1)", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const candidates = ["src/pages/admin/CommunicationsPageV2.jsx", "client/src/pages/admin/CommunicationsPageV2.jsx"].map((rel) => path.resolve(process.cwd(), rel));
  const src = fs.readFileSync(candidates.find((f) => fs.existsSync(f)), "utf8");
  // A useEffect keyed on [toNumber, selectedCustomerId] nulls replyContext
  // the instant either no longer matches the values it was captured with —
  // an edited recipient, a different picked customer, or a new thread —
  // so a later send can't carry a messageId that answers something else.
  const effectStart = src.indexOf("Invalidate a stale \"Text back\" context");
  expect(effectStart).toBeGreaterThan(-1);
  const effectBlock = src.slice(effectStart, src.indexOf("}, [toNumber, selectedCustomerId]);", effectStart) + "}, [toNumber, selectedCustomerId]);".length);
  expect(effectBlock).toMatch(/if \(!replyContext\) return;/);
  expect(effectBlock).toMatch(/phoneKey\(toNumber\) !== replyContext\.phone/);
  expect(effectBlock).toMatch(/\(selectedCustomerId \|\| null\) !== \(replyContext\.customerId \|\| null\)/);
  expect(effectBlock).toMatch(/setReplyContext\(null\);/);
  expect(effectBlock).toMatch(/}, \[toNumber, selectedCustomerId\]\);$/);
  // The post-send reset block (shared by draft-approve, scheduled, and
  // immediate sends) unconditionally forgets the context too, so the next
  // compose session never inherits it from a completed one.
  // The conversation-scoped draft now owns both body and reply context.
  expect(src).toContain("clearDraft(draftRevision)");
});

it("GATE_HOME_LINE: a late /sender answer replaces the automatic history line, then the send uses it (home-line PR 3)", async () => {
  const homeLine = "+19412972817";
  let answer;
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).includes("/admin/communications/sender?")
    ? new Promise((resolve) => { answer = () => resolve(response({ fromNumber: homeLine, label: "Parrish (Pest)", reason: "home_line", replaceableLines: [line, homeLine] })); })
    : base(url, options)));
  const { field } = setup();
  // The automatic effect has already put the customer's last thread line in place…
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  // …and the server's answer lands afterwards: it still applies.
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(homeLine));
  // A home-line default is a preselect, not a thread lock: staff can change it.
  expect(screen.getByRole("combobox", { name: "Send from" })).not.toBeDisabled();
  fireEvent.change(field, { target: { value: "Hi from your local office" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(bodyOf("/admin/communications/sms")).toMatchObject({ fromNumber: homeLine, body: "Hi from your local office" });
  await act(async () => {});
});

it("GATE_HOME_LINE: a /sender answer landing after staff started typing leaves the line alone", async () => {
  let answer;
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).includes("/admin/communications/sender?")
    ? new Promise((resolve) => { answer = () => resolve(response({ fromNumber: "+19412972817", reason: "home_line" })); })
    : base(url, options)));
  const { field } = setup();
  fireEvent.change(field, { target: { value: "Already typing" } });
  await act(async () => { answer(); });
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
});

it("GATE_HOME_LINE: a late /sender answer never replaces a recruiting/tech history line (home-line PR 3)", async () => {
  // The test customer's history line is NOT in replaceableLines (not an office/main line).
  let answer;
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).includes("/admin/communications/sender?")
    ? new Promise((resolve) => { answer = () => resolve(response({ fromNumber: "+19412972817", reason: "home_line", replaceableLines: ["+19412975749", "+19412972817"] })); })
    : base(url, options)));
  setup();
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
  await act(async () => { answer(); });
  expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(line);
});

it("GATE_HOME_LINE: a recent-conversation answer locks the picker to that line (home-line PR 3)", async () => {
  const conversationLine = "+19412973337";
  let answer;
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).includes("/admin/communications/sender?")
    ? new Promise((resolve) => { answer = () => resolve(response({ fromNumber: conversationLine, reason: "conversation", replaceableLines: [line, conversationLine] })); })
    : base(url, options)));
  setup();
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Send from" })).toHaveValue(conversationLine));
  expect(screen.getByRole("combobox", { name: "Send from" })).toBeDisabled();
});

it("notes a greeting name that differs from the record and fixes it on tap without touching Send", async () => {
  responses["/admin/communications/name-check"] = () => ({ fixes: [{ heard: "Sarah", spelled: "Sara" }], text: "Hi Sara, the gate is fixed." });
  const { field } = setup();
  fireEvent.change(field, { target: { value: "Hi Sarah, the gate is fixed." } });

  expect(await screen.findByText("Record says Sara")).toBeInTheDocument();
  expect(bodyOf("/admin/communications/name-check")).toEqual({ customer_id: "customer-a", text: "Hi Sarah, the gate is fixed." });
  expect(field).toHaveValue("Hi Sarah, the gate is fixed.");
  fireEvent.click(screen.getByRole("button", { name: "Change to Sara" }));
  expect(field).toHaveValue("Hi Sara, the gate is fixed.");
});
