// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const { adminFetch, callViaBridge, openMessages } = vi.hoisted(() => ({ adminFetch: vi.fn(), callViaBridge: vi.fn(), openMessages: vi.fn() }));
vi.mock("../../../utils/admin-fetch", async (real) => ({ ...(await real()), adminFetch }));
const staff = vi.hoisted(() => ({ technician: false }));
vi.mock("../../../hooks/useStaffCallAccess", async (real) => ({ ...(await real()), useIsTechnicianLogin: () => staff.technician }));
vi.mock("../../../components/admin/CallBridgeLink", async (real) => ({ ...(await real()), callViaBridge }));
vi.mock("../../../components/admin/customer360/CustomerSmsPanel", async (real) => ({ ...(await real()), useCustomerSms: () => openMessages }));
import NeedsYouTab from "./NeedsYouTab";

const LINE = "+19412975749";
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const text = (id, from, minutes, extra = {}) => ({ id, conversationId: `c-${id}`, from, to: LINE, body: `Body ${id}`, createdAt: ago(minutes), responseNeedsResponse: true, ...extra });
const call = (id, from, minutes, extra = {}) => ({ id, direction: "inbound", from_phone: from, to_phone: LINE, answered_by: "missed", created_at: ago(minutes), ...extra });
let data;
let fail;
let writes;
let doneCalls;
// What the server no longer lists after each kind of Done.
function saved(method, key, body) {
  const callId = key.match(/voicemail\/(.+)\/done$/)?.[1];
  if (callId) doneCalls[method === "POST" ? "add" : "delete"](callId);
  const texts = data["/admin/communications/log"];
  if (key.endsWith("/triage")) texts.messages = texts.messages.filter((m) => !body.messageIds.includes(m.id));
}

beforeEach(() => {
  fail = {};
  staff.technician = false;
  doneCalls = new Set();
  writes = [];
  data = {
    "/admin/communications/log": { messages: [
      text("t1", "+15555550111", 90, { customerName: "Riley Example", customerId: "k1" }), text("t2", "+15555550111", 20, { customerName: "Riley Example", customerId: "k1" }),
      text("old", "+15555550199", 500, { responseNeedsResponse: false }),
    ] },
    "/ai/admin/calls": { calls: [
      call("v1", "+15555550112", 180, { answered_by: "voicemail", first_name: "Dana", last_name: "Sample", customer_id: "k2", customer_phone: "+15555550112", recording_available: true, recording_sid: "RE1", transcription: "Wasps by the door" }),
      call("x1", "+15555550113", 48), call("stale", "+15555550114", 8 * 24 * 60),
    ] },
    "/admin/portal-inbox": { replies: true, older: { chats: 0, requests: 2 }, items: [
      { kind: "request", id: "r1", createdAt: ago(60), subject: "Lanai", description: "Spiders", customer: { id: "k3", firstName: "Mia", lastName: "Placeholder", phone: "+15555550115", profileClosed: true } },
    ] },
    "/admin/leads/followup-queue": { hotClicks: [{ bucket: "hot_click", leadId: "l1", name: "Sam Testcase", phone: "+15555550116", serviceLabel: "Lawn care", sortAt: ago(35) }], quietCallers: [],
      staleDrafts: [{ bucket: "stale_draft", leadId: "l1", name: "Sam Testcase", phone: "+15555550116", sortAt: ago(30) }] },
  };
  adminFetch.mockReset().mockImplementation(async (path, options = {}) => {
    const key = path.split("?")[0];
    if (fail[key]) throw new Error(fail[key]);
    if (key === "/admin/communications/log" && data.textPages) return data.textPages[Number(new URLSearchParams(path.split("?")[1]).get("page")) - 1];
    if (options.method) {
      const body = options.body && JSON.parse(options.body);
      writes.push([options.method, key, body]);
      saved(options.method, key, body);
      return { success: true, request: { status: "resolved" } };
    }
    const calls = data["/ai/admin/calls"].calls.filter((c) => !doneCalls.has(c.id));
    return key === "/ai/admin/calls" ? { calls } : data[key];
  });
  callViaBridge.mockReset();
  openMessages.mockReset();
});
afterEach(cleanup);

function Where() { const at = useLocation(); return <output>{at.pathname + at.search}</output>; }
const show = async (props) => {
  render(<MemoryRouter initialEntries={["/admin/communications"]}><NeedsYouTab {...props} /><Where /></MemoryRouter>);
  await screen.findByRole("group", { name: "Actions for Dana Sample" });
  await screen.findByRole("group", { name: "Actions for Sam Testcase" });
};
const row = (name) => screen.getByRole("group", { name: `Actions for ${name}` });
const press = (name, label) => fireEvent.click(within(row(name)).getByRole("button", { name: label }));

test("one list, longest wait first, each row starting with its own answer and then Done", async () => {
  await show();
  const rows = screen.getAllByRole("group").map((group) => [group.getAttribute("aria-label").slice(12), ...within(group).getAllByRole("button").map((b) => b.textContent)].join(" | "));
  expect(rows).toEqual([
    "Dana Sample | Call | Done | Text | Listen | Book",
    "Riley Example | Text | Done | Call | Book",
    "Mia Placeholder | Reply | Done | Text | Call", // no Book: this login cannot open the profile
    "(555) 555-0113 | Call | Done | Text | Book",
    "Sam Testcase | Text | Done | Call | Book",
  ]);
  // Two texts from one person are one row: the newest words, the oldest wait.
  expect(screen.getByText("Body t2")).toBeTruthy();
  expect(screen.queryByText("Body t1")).toBeNull();
  expect(screen.getByText("Voicemail")).toBeTruthy();
});

test("Done tells each source in its own way, and a call can be undone", async () => {
  await show();
  const newest = data["/admin/communications/log"].messages[1].createdAt;
  press("Riley Example", "Done");
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toEqual(["POST", "/admin/communications/conversations/triage",
    expect.objectContaining({ action: "done", contactPhone: "+15555550111", messageIds: ["t2", "t1"], conversationIds: ["c-t2", "c-t1"], readBefore: newest })]);
  await waitFor(() => expect(screen.queryByRole("group", { name: "Actions for Riley Example" })).toBeNull());
  press("Sam Testcase", "Done");
  await waitFor(() => expect(writes.slice(1).map((w) => w[2].bucket)).toEqual(["hot_click", "stale_draft"]));
  press("Mia Placeholder", "Done");
  await waitFor(() => expect(writes.at(-1)).toEqual(["PATCH", "/admin/requests/r1", { status: "resolved", quiet: true }]));
  press("Dana Sample", "Done");
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(writes.at(-1)[0]).toBe("DELETE"));
  expect(writes.slice(-2).map((w) => w.slice(0, 2))).toEqual([["POST", "/admin/voicemail/v1/done"], ["DELETE", "/admin/voicemail/v1/done"]]);
  await screen.findByRole("group", { name: "Actions for Dana Sample" });
});

test("a Done that fails keeps the row and says why; someone who writes again after Done is back", async () => {
  await show();
  fail["/admin/voicemail/x1/done"] = "This voicemail is gone.";
  press("(555) 555-0113", "Done");
  await screen.findByText(/This voicemail is gone/);
  expect(row("(555) 555-0113")).toBeTruthy();
  data["/admin/communications/log"].messages.push(text("t3", "+15555550111", 0, { customerName: "Riley Example", customerId: "k1" }));
  press("Riley Example", "Done");
  await screen.findByText("Body t3");
});

test("a source that cannot load is named and the others still show", async () => {
  fail["/admin/portal-inbox"] = "down";
  await show();
  expect(screen.getByText("Could not load portal requests.")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Actions for Mia Placeholder" })).toBeNull();
});

test("Call returns the call it came from, Text and the name open their texts, Book opens Schedule", async () => {
  await show();
  press("Dana Sample", "Call");
  expect(callViaBridge).toHaveBeenCalledWith("+15555550112", "Dana Sample", LINE, "k2", undefined, undefined, "v1");
  press("Dana Sample", "Text");
  fireEvent.click(screen.getByRole("button", { name: "Dana Sample" }));
  expect(openMessages.mock.calls).toEqual(Array(2).fill([{ id: "k2", firstName: "Dana", lastName: "Sample", phone: "+15555550112" }, { layout: "sheet", fromNumber: LINE }]));
  press("Dana Sample", "Book");
  expect(screen.getByRole("status").textContent).toBe("/admin/dispatch?tab=schedule&customer=k2&chooseTime=1");
});

test("a quote nobody sent opens from its lead, for the office only", async () => {
  data["/admin/leads/followup-queue"].staleDrafts[0].estimateId = "quote-1";
  await show();
  press("Sam Testcase", "Quote");
  expect(screen.getByRole("status").textContent).toBe("/admin/pipeline?tab=estimates&selectedQuote=quote-1");
  expect(within(row("Riley Example")).queryByRole("button", { name: "Quote" })).toBeNull();
  cleanup();
  staff.technician = true;
  await show();
  expect(within(row("Sam Testcase")).queryByRole("button", { name: "Quote" })).toBeNull();
});

test("older portal requests open on their own screen", async () => {
  const onOpenTab = vi.fn();
  await show({ onOpenTab });
  fireEvent.click(screen.getByRole("button", { name: "Older portal requests" }));
  expect(onOpenTab).toHaveBeenCalledWith("portal");
  for (const more of ["More texts", "More calls", "More portal requests"]) expect(screen.queryByRole("button", { name: more })).toBeNull();
});

test("a second text does not start the wait again, and answered history is not read", async () => {
  data["/admin/communications/log"] = { hasMore: true, messages: [text("t2", "+15555550111", 20, { customerName: "Riley Example", waitingSince: ago(400) }), text("old", "+15555550199", 500, { responseNeedsResponse: false })] };
  await show();
  expect(screen.getAllByRole("group")[0].getAttribute("aria-label")).toBe("Actions for Riley Example");
  expect(screen.getByText("Body t2")).toBeTruthy();
  expect(adminFetch.mock.calls.filter(([path]) => path.startsWith("/admin/communications/log")).map(([path]) => path)).toEqual([expect.stringMatching(/waits=true.*page=1$/)]);
  expect(screen.queryByRole("button", { name: "More texts" })).toBeNull();
});

test("the oldest text is read past the first page, and what still does not fit is named and opens", async () => {
  const page = (id, minutes, hasMore) => ({ messages: [text(id, `+1555555020${id.slice(1)}`, minutes, { customerName: `Person ${id}` })], hasMore });
  data.textPages = [page("p1", 10, true), page("p2", 9000, false)];
  await show();
  expect(screen.getAllByRole("group")[0].getAttribute("aria-label")).toBe("Actions for Person p2");
  expect(screen.queryByRole("button", { name: "More texts" })).toBeNull();
  cleanup();
  data.textPages = [1, 2, 3, 4, 5, 6].map((n) => page(`p${n}`, n, true));
  data["/ai/admin/calls"].calls.push(...Array.from({ length: 497 }, (_, n) => call(`n${n}`, "+15555550130", 8 * 24 * 60)));
  data["/admin/portal-inbox"].total = 9;
  const onOpenTab = vi.fn();
  await show({ onOpenTab });
  expect(screen.queryByText("Person p6")).toBeNull();
  for (const more of ["More texts", "More calls", "More portal requests"]) fireEvent.click(screen.getByRole("button", { name: more }));
  expect(onOpenTab.mock.calls).toEqual([["sms"], ["calls"], ["portal"]]);
});

test("a lead waits from its oldest reason, and an admin's text goes out as that lead's", async () => {
  data["/admin/leads/followup-queue"].staleDrafts[0].sortAt = ago(5 * 24 * 60);
  await show();
  expect(screen.getAllByRole("group")[0].getAttribute("aria-label")).toBe("Actions for Sam Testcase");
  press("Sam Testcase", "Text");
  expect(openMessages.mock.calls[0]).toEqual([expect.objectContaining({ phone: "+15555550116" }), { layout: "sheet", leadId: "l1" }]);
  cleanup();
  staff.technician = true;
  await show();
  press("Sam Testcase", "Text");
  expect(openMessages.mock.calls[1][1]).toEqual({ layout: "sheet" });
});

test("a call Done here and opened again elsewhere comes back on the next load", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    await show();
    press("(555) 555-0113", "Done");
    await waitFor(() => expect(screen.queryByRole("group", { name: "Actions for (555) 555-0113" })).toBeNull());
    doneCalls.clear();
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await screen.findByRole("group", { name: "Actions for (555) 555-0113" });
  } finally { vi.useRealTimers(); }
});

test("a tap opens the whole words, and a portal message with its thread, before and while it is answered", async () => {
  data["/ai/admin/calls"].calls[0].transcription = "Wasps by the door. ".repeat(40).trim();
  data["/admin/portal-inbox"].items.push({ kind: "message", id: "m1", createdAt: ago(70), customerMessage: "Can you skip the side yard?", lastAnswer: "See you Friday", customer: { id: "k4", firstName: "Lee", lastName: "Stand-in", phone: "+15555550117" } });
  data["/admin/portal-inbox/messages/m1"] = { messages: [{ id: "p1", direction: "inbound", body: "The dog is out back", createdAt: ago(80) }], hasMore: false };
  await show();
  const voicemail = screen.getByRole("button", { name: /^Wasps by the door/ });
  expect(voicemail.getAttribute("aria-expanded")).toBe("false");
  expect(voicemail.firstChild.className).toContain("line-clamp-3");
  fireEvent.click(voicemail);
  expect(voicemail.getAttribute("aria-expanded")).toBe("true");
  expect(voicemail.firstChild.className).not.toContain("line-clamp-3");
  fireEvent.click(screen.getByRole("button", { name: "Can you skip the side yard?" }));
  expect(screen.getByText("See you Friday")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show whole thread" }));
  await screen.findByText("The dog is out back");
  fireEvent.click(screen.getByRole("button", { name: "Less" }));
  expect(screen.queryByText("See you Friday")).toBeNull();
  press("Lee Stand-in", "Reply");
  expect(screen.getByText("See you Friday")).toBeTruthy();
  expect(screen.getByTestId("portal-reply-message-m1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Less" })).toBeNull(); // it would drop the answer being typed
});

test("a lead whose profile this login cannot open has no Book", async () => {
  data["/admin/leads/followup-queue"].hotClicks[0].profileClosed = true;
  await show();
  expect(within(row("Sam Testcase")).queryByRole("button", { name: "Book" })).toBeNull();
});

test("an answer on its way keeps its box, so it cannot go twice", async () => {
  await show();
  press("Mia Placeholder", "Reply");
  let answer;
  const answered = adminFetch.getMockImplementation();
  adminFetch.mockImplementation((path, options) => (path === "/admin/portal-inbox/reply" ? new Promise((_resolve, reject) => { answer = reject; }) : answered(path, options)));
  fireEvent.change(screen.getByRole("textbox", { name: "Answer in the portal" }), { target: { value: "On our way" } });
  fireEvent.click(screen.getByRole("button", { name: "Send in portal" }));
  for (const name of ["Reply", "Done"]) expect(within(row("Mia Placeholder")).getByRole("button", { name }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Wasps by the door" }));
  expect(screen.getByRole("textbox", { name: "Answer in the portal" }).value).toBe("On our way");
  await act(async () => { answer(new Error("offline")); });
  expect(screen.getByText("Could not send. Try again.")).toBeTruthy();
  expect(within(row("Mia Placeholder")).getByRole("button", { name: "Reply" }).disabled).toBe(false);
});

test("a lead with no phone number opens its own page, for an admin", async () => {
  Object.values(data["/admin/leads/followup-queue"]).flat().forEach((lead) => { lead.phone = ""; });
  await show();
  press("Sam Testcase", "Open");
  expect(screen.getByText("/admin/pipeline?tab=leads&lead=l1")).toBeTruthy();
});
