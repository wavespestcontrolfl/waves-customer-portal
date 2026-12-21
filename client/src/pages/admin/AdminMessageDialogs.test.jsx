// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openEstimateMessages } from "../../components/admin/customer360/CustomerSmsPanel";
import CallLogTabV2, { SUMMARY_POLL_MS } from "./CallLogTabV2";
import NotificationEventsTabV2 from "./NotificationEventsTabV2";
import HouseholdLinkStrip from "../../components/admin/HouseholdLinkStrip";
import CallRoutingSettingsV2 from "../../components/admin/CallRoutingSettingsV2";

vi.mock("../../components/admin/StaffCallRingCard", () => ({ default: () => null }));
const reply = (value) => ({ ok: true, json: async () => value });
const writes = () => fetch.mock.calls.filter(([, init]) => ["DELETE", "PUT", "POST"].includes(init?.method));
const question = () => within(screen.getByRole("dialog", { name: "Confirmation" }));
async function cancel() {
  await act(async () => { fireEvent.click(question().getByRole("button", { name: "Cancel" })); });
  expect(writes()).toHaveLength(0);
}
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps a template until deletion is explicitly approved", async () => {
  fetch.mockResolvedValue(reply({ events: [{
    event_key: "__sms_only__", name: "Other texts", sms_templates: [
      { id: "fixture", body: "Sample", name: "Fixture", can_delete: true },
    ],
  }] }));
  render(<NotificationEventsTabV2 isAdminRole />);
  fireEvent.click(await screen.findByText(/Other texts/));
  const remove = screen.getByRole("button", { name: "Delete" });
  fireEvent.click(remove);
  await cancel();
  fireEvent.click(remove);
  fireEvent.click(question().getByRole("button", { name: "Delete template" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0][0]).toMatch(/sms-templates\/fixture$/);
});

it("cancels a callback and distinguishes canceled routing feedback from an empty note", async () => {
  const call = {
    id: "fixture", direction: "inbound", from_phone: "+15555550101", answered_by: "human",
    created_at: new Date().toISOString(), routeDecision: { finalAction: "ring" },
  };
  fetch.mockImplementation(async (url) => reply(String(url).includes("/ai/admin/calls") ? { calls: [call] } : {}));
  render(<MemoryRouter><CallLogTabV2 active /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole("button", { name: "Call back" }))[0]);
  await cancel();
  const wrong = screen.getByRole("button", { name: "Wrong" });
  fireEvent.click(wrong);
  expect(question().getByRole("textbox")).toHaveValue("routing");
  await cancel();
  fireEvent.click(wrong);
  fireEvent.change(question().getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(question().getByRole("button", { name: "Save feedback" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0][0]).toMatch(/fixture\/route-feedback$/);
  expect(JSON.parse(writes()[0][1].body)).toMatchObject({ verdict: "deny", wrongFields: ["routing"] });
});

// Voicemail and Calls are two views of one mounted call log: a history sort chosen on Calls stays when the
// owner opens Voicemail, so "re-sorted voicemail" checks a voicemail approval against the sorted feed.
it.each([["voicemail", "voicemail"], ["history", "calls"], ["re-sorted voicemail", "voicemail"], ["reassigned secondary number", "calls"]])("dismisses a %s approval when the two feeds disagree on the contact", async (source, view) => {
  const now = new Date().toISOString();
  const call = {
    id: "fixture", direction: "inbound", from_phone: "+15555550101", answered_by: "voicemail",
    created_at: now, customer_id: "sample", metadata: { live_transcription: { stopped_at: now } },
  };
  let recent = call;
  let history = call;
  fetch.mockImplementation(async (url) => {
    if (!String(url).includes("/ai/admin/calls?")) return reply({});
    return reply({ calls: [String(url).includes("sort=source") ? history : recent] });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let rerender;
    await act(async () => { ({ rerender } = render(<MemoryRouter><CallLogTabV2 active view="calls" /></MemoryRouter>)); });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Sort call history"), { target: { value: "source_asc" } });
    });
    // The Voicemail tab reads its own list (?voicemail=1) once it opens.
    if (view === "voicemail") await act(async () => { rerender(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>); });
    const filtered = source === "re-sorted voicemail";
    const buttons = screen.getAllByRole("button", { name: "Call back" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(screen.getByRole("dialog")).toHaveTextContent("5555550101");
    const changed = source === "reassigned secondary number" ? { ...call, customer_id: "different" } : { ...call, from_phone: "+15555550102" };
    if (filtered) history = changed;
    else recent = changed;
    await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_POLL_MS); });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("sort=source"))).toHaveLength(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(writes()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("warns that a callback may already be ringing after a server timeout", async () => {
  const call = { id: "fixture", direction: "inbound", from_phone: "+15555550101", answered_by: "human", created_at: new Date().toISOString() };
  fetch.mockImplementation(async (url) => {
    if (String(url).endsWith("/communications/call")) return { ...reply({ error: "Timeout" }), ok: false, status: 500 };
    return reply(String(url).includes("/ai/admin/calls?") ? { calls: [call] } : {});
  });
  render(<MemoryRouter><CallLogTabV2 active /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: "Call back" }));
  await act(async () => fireEvent.click(question().getByRole("button", { name: "Call" })));
  expect(writes()).toHaveLength(1);
  expect(screen.getByText(/Check your phone before trying again/)).toBeVisible();
});

it.each([{ autoLinked: false }, { contactName: "Updated" }, { slotRole: "spouse" }])(
  "dismisses unlink when the household details change to %o", (change) => {
    const adminFetch = vi.fn();
    const link = { customerId: "sample", customerName: "Fixture", contactName: "Sample", slotKind: "auto_linked_sms", slotRole: "family_member", autoLinked: true };
    const view = (householdContact) => <HouseholdLinkStrip thread={{ contactPhone: "+15555550101", householdContact }} isAdmin adminFetch={adminFetch} />;
    const { rerender } = render(view(link));
    fireEvent.click(screen.getByRole("button", { name: "Unlink" }));
    const dialog = screen.getByRole("dialog", { name: "Confirmation" });
    rerender(view({ ...link }));
    expect(dialog).toBeVisible();
    rerender(view({ ...link, ...change }));
    expect(dialog).not.toBeInTheDocument();
    expect(adminFetch).not.toHaveBeenCalled();
  },
);

it("leaves the household contact linked on cancel", async () => {
  const adminFetch = vi.fn();
  const thread = { contactPhone: "+15555550101", householdContact: { customerId: "sample", customerName: "Fixture" } };
  render(<HouseholdLinkStrip thread={thread} isAdmin adminFetch={adminFetch} />);
  fireEvent.click(screen.getByRole("button", { name: "Unlink" }));
  await cancel();
  expect(adminFetch).not.toHaveBeenCalled();
});

it("leaves routing unchanged on cancel and reports a failed reset", async () => {
  fetch.mockResolvedValue(reply({ config: {} }));
  render(<CallRoutingSettingsV2 />);
  const reset = await screen.findByRole("button", { name: "Reset" });
  fireEvent.click(reset);
  await cancel();
  fetch.mockRejectedValueOnce(new Error("Unavailable"));
  fireEvent.click(reset);
  fireEvent.click(question().getByRole("button", { name: "Reset routing" }));
  expect(await screen.findByText("Reset failed: Unavailable")).toBeVisible();
});

it("shows a missing account phone without opening a conversation on the estimate's old number", async () => {
  fetch.mockResolvedValue(reply({ customer: { id: "sample", phone: null } }));
  const open = vi.fn();
  let pending;
  await act(async () => {
    pending = openEstimateMessages({ customerId: "sample", customerPhone: "+15555550101" }, open);
  });
  expect(await screen.findByRole("dialog", { name: "Confirmation" })).toHaveTextContent("This customer has no current phone number.");
  await act(async () => {
    fireEvent.click(question().getByRole("button", { name: "OK" }));
    await pending;
  });
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog", { name: "Confirmation" })).toBeNull();
});

it("keeps the deletion question actionable when a different notification finishes saving", async () => {
  let finish;
  fetch.mockResolvedValueOnce(reply({ events: [{
    event_key: "__sms_only__", name: "Other texts", sms_templates: [
      { id: "first", body: "Original", name: "First", can_delete: true },
      { id: "second", body: "Other", name: "Second", can_delete: false },
    ],
  }] })).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(reply({})); }))
    .mockResolvedValue(reply({}));
  render(<NotificationEventsTabV2 isAdminRole />);
  fireEvent.click(await screen.findByText(/Other texts/));
  fireEvent.click(screen.getAllByRole("button", { name: "Save" })[1]);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await act(async () => finish());
  fireEvent.click(question().getByRole("button", { name: "Delete template" }));
  await waitFor(() => expect(writes().map(([url]) => url.split("/").pop())).toEqual(["second", "first"]));
});
