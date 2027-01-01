// @vitest-environment jsdom
// What the SMS composer and reader must never get wrong: who a reply goes to,
// what a finished send says, and which texts count as read.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SmsTab } from "./CommunicationsPageV2";

vi.mock("../../utils/imageCompression", async (original) => ({ ...await original(), fitImagesToBudget: async (files) => ({ ok: true, files }) }));

const line = "+19413187612";
const recruitingLine = "+19412972606";
const alice = "+19415550100";
const bob = "+19415550101";
const inbound = (id, body, phone, extra = {}) => ({
  id, from: phone, to: line, direction: "inbound", body, isRead: true, createdAt: "2024-07-01T12:00:00Z", ...extra,
});
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const tick = async (ms = 350) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const held = () => { let release; const promise = new Promise((done) => { release = done; }); return { promise, release }; };

let messages, sendAnswer, agentDraft, readLog, owner = 0;
const setup = async (route = "/admin/communications") => {
  window.history.replaceState({}, "", route);
  const view = render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: `reply-safety-${++owner}`, role: "admin" } }} />}>
          <Route path="*" element={<SmsTab active />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  await tick();
  return view;
};
const bodies = (path) => fetch.mock.calls.filter(([url]) => String(url).endsWith(path)).map(([, init]) => JSON.parse(init.body));
const messageBox = () => screen.getByRole("textbox", { name: "Text message" });
const recipientBox = () => screen.getByLabelText("Search by name or enter phone number");
const type = (text) => fireEvent.change(messageBox(), { target: { value: text } });
const send = async () => { fireEvent.click(screen.getByRole("button", { name: "Send", exact: true })); await tick(); };

beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:fixture-preview";
    static revokeObjectURL = vi.fn();
  });
  messages = [inbound("a", "Please check the gate", alice), inbound("b", "Ants in the kitchen", bob, { createdAt: "2024-07-01T13:00:00Z" })];
  sendAnswer = { sent: true, providerMessageId: "SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
  agentDraft = () => response({});
  readLog = () => response({ messages, hasMore: false, page: 1 });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const parsed = new URL(String(url), "http://localhost");
    const path = parsed.pathname;
    if (path.endsWith("/log")) return readLog(parsed);
    if (path.endsWith("/blocked-numbers")) return response({ numbers: [] });
    if (path.endsWith("/agent-draft")) return agentDraft(parsed);
    if (path.endsWith("/sms")) return response(sendAnswer);
    if (path.endsWith("/attach")) return response({ attachments: [] });
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState({}, "", "/"); });

it.each([
  ["deferred", "Applicant text queued. It goes out at the next allowed time."],
  ["sent", "Applicant text sent."],
  ["uncertain", "The applicant may already have this text. Check the thread before you send it again: See you at nine"],
])("an applicant reply that is %s leaves the composer instead of reading as failed", async (outcome, text) => {
  sendAnswer = { success: true, recruiting: true, outcome };
  await setup();
  fireEvent.click(screen.getByText("Please check the gate"));
  type("See you at nine");
  await send();
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(messageBox()).toHaveValue("");
  expect(screen.queryByText(/^Failed:/)).not.toBeInTheDocument();
});

it("a text the provider did not take stays in the composer", async () => {
  sendAnswer = { sent: true, providerMessageId: "suppressed" };
  await setup();
  fireEvent.click(screen.getByText("Please check the gate"));
  type("On our way");
  await send();
  expect(screen.getByText(/^Failed:/)).toBeInTheDocument();
  expect(messageBox()).toHaveValue("On our way");
});

it("keeps writing to the chat on screen after a send, and starts over when no chat is open", async () => {
  await setup();
  fireEvent.click(screen.getByText("Please check the gate"));
  type("First"); await send();
  expect(messageBox()).toBeEnabled();
  type("Second"); await send();
  expect(bodies("/communications/sms").map((b) => [b.to, b.body])).toEqual([[alice, "First"], [alice, "Second"]]);

  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  type("Third"); await send();
  expect(recipientBox()).toHaveValue("");
  expect(messageBox()).toBeDisabled();
});

it("a second text to an applicant in the open chat still names the applicant text it answers", async () => {
  messages = [inbound("applicant-1", "I can start Monday", alice, { to: recruitingLine, messageType: "job_applicant_reply" })];
  sendAnswer = { success: true, recruiting: true, outcome: "sent" };
  await setup();
  fireEvent.click(screen.getByText("I can start Monday"));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByText("I can start Monday"));
  type("Great"); await send();
  type("See you then"); await send();
  expect(bodies("/communications/sms").map((b) => b.replyToMessageId)).toEqual(["applicant-1", "applicant-1"]);
});

it("takes the read-up-to time only from the person being texted", async () => {
  await setup();
  fireEvent.click(screen.getByText("Ants in the kitchen"));
  fireEvent.change(recipientBox(), { target: { value: alice } });
  fireEvent.change(screen.getByRole("combobox", { name: "Send from" }), { target: { value: line } });
  type("Hello"); await send();
  expect(bodies("/communications/sms")[0]).toMatchObject({ to: alice });
  expect(bodies("/communications/sms")[0]).not.toHaveProperty("replyToCreatedAt");
});

it("drops the previous person's suggested reply as soon as the recipient changes", async () => {
  const late = held();
  agentDraft = (url) => (url.searchParams.get("phone") === alice
    ? response({ draft: { decisionId: "d1", suggestedMessage: "Reply meant for the gate" } }) : late.promise);
  await setup();
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  expect(screen.getByTestId("agent-draft")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByText("Ants in the kitchen"));
  expect(screen.queryByText("Reply meant for the gate")).not.toBeInTheDocument();
  expect(screen.queryByTestId("agent-draft")).not.toBeInTheDocument();
  late.release(response({}));
});

it("shows a suggested reply without repeating the open chat's text or the agent's internal labels", async () => {
  agentDraft = () => response({ draft: {
    decisionId: "d1", workflow: "customer_sms_triage", scenarioLabel: "customer_nudge",
    inboundMessage: "How long do I keep the pups inside?", suggestedMessage: "Until the yard is dry.",
  } });
  await setup();
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  const card = screen.getByTestId("agent-draft");
  expect(card).toHaveTextContent(/^Until the yard is dry\.Send$/);
  // right under the customer's text, above the reply box
  expect(document.getElementById("sms-compose-v2")).not.toContainElement(card);
  expect(card).not.toHaveTextContent("How long do I keep the pups inside?");
  expect(card).not.toHaveTextContent(/triage|nudge|trigger|agent/i);
  fireEvent.click(screen.getByRole("button", { name: "Until the yard is dry." }));
  expect(screen.getByLabelText("Text message")).toHaveValue("Until the yard is dry.");
  expect(screen.getByLabelText("Text message")).toHaveFocus();
});

const openSuggestion = async (draft) => {
  agentDraft = () => response({ draft: { decisionId: "d1", suggestedMessage: "Until the yard is dry.", ...draft } });
  await setup();
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
};
const sendSuggestion = () => screen.queryByRole("button", { name: "Send suggested reply" });

it("sends the suggested reply in one tap, once, to the person in the open chat", async () => {
  await openSuggestion();
  const button = sendSuggestion();
  fireEvent.click(button); fireEvent.click(button); await tick();
  expect(bodies("/communications/sms")).toEqual([expect.objectContaining({
    to: alice, body: "Until the yard is dry.", agentDecisionId: "d1", agentDraft: "Until the yard is dry.",
  })]);
  expect(screen.queryByTestId("agent-draft")).not.toBeInTheDocument();
});

it.each([
  ["it has a warning", { lintFailures: [{ rule: "price", reason: "Price not on file" }] }],
  ["something must be done first", { intendedActions: [{ type: "book_visit" }] }],
])("offers only Edit when %s", async (_, draft) => {
  await openSuggestion(draft);
  expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
  expect(sendSuggestion()).toBeNull();
});

it("never sends the suggestion over words already typed", async () => {
  await openSuggestion();
  type("My own words");
  expect(sendSuggestion()).toBeNull();
  expect(screen.queryByRole("button", { name: "Until the yard is dry." })).toBeNull(); // nor does a stray tap on it
});

it("says under the suggestion why it did not send", async () => {
  await openSuggestion();
  sendAnswer = { sent: true, providerMessageId: "suppressed" };
  fireEvent.click(sendSuggestion()); await tick();
  expect(screen.getByTestId("agent-draft")).toHaveTextContent(/Failed:/);
});

it("leaves the open chat when the To field names someone else", async () => {
  await openSuggestion();
  fireEvent.change(recipientBox(), { target: { value: "+19415550177" } }); await tick();
  expect(document.getElementById("sms-compose-v2")).toContainElement(screen.getByTestId("agent-draft"));
});

const searchFor = async (text) => {
  fireEvent.change(screen.getByLabelText("Search texts by name, phone, or message"), { target: { value: text } });
  await tick();
};
const whole = () => [
  inbound("a2", "Dog is friendly, side door is open", alice, { isRead: false, createdAt: "2024-07-02T12:00:00Z" }),
  inbound("a", "Please check the gate", alice, { isRead: false }),
];

it("opens the whole chat from a search, marks the found text, and reads only then", async () => {
  readLog = (url) => response({
    messages: url.searchParams.get("phone") ? whole() : url.searchParams.get("search") ? [whole()[1]] : messages, hasMore: false, page: 1,
  });
  await setup(); await searchFor("gate");
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  expect(document.getElementById("sms-message-a2")).toHaveTextContent("Dog is friendly");
  expect(document.getElementById("sms-message-a")).toHaveTextContent("Please check the gate");
  expect(bodies("/messages/read")).toEqual([expect.objectContaining({ messageIds: ["a2", "a"], readBefore: "2024-07-02T12:00:00Z" })]);
});

it("pages a chat opened from a search back through its own texts, not through the search", async () => {
  const reads = [];
  readLog = (url) => {
    const [phone, search, page] = ["phone", "search", "page"].map((key) => url.searchParams.get(key));
    reads.push({ phone, search, page });
    if (!phone) return response({ messages: search ? [whole()[1]] : messages, hasMore: false, page: 1 });
    if (page === "1") return response({ messages: whole(), hasMore: true, page: 1 });
    return response({ messages: [inbound("a0", "The first text of all", alice, { createdAt: "2024-01-02T12:00:00Z" })], hasMore: false, page: 2 });
  };
  await setup(); await searchFor("gate");
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  expect(document.getElementById("sms-message-a0")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Load older SMS history" })); await tick();
  expect(reads.filter((read) => read.page === "2")).toEqual([{ phone: alice, search: null, page: "2" }]);
  expect(document.getElementById("sms-message-a0")).toHaveTextContent("The first text of all");
  expect(document.getElementById("sms-message-a2")).toHaveTextContent("Dog is friendly");
  expect(screen.queryByRole("button", { name: "Load older SMS history" })).not.toBeInTheDocument();
});

it("drops older texts of a chat that arrive after staff moved on to another search", async () => {
  const late = held();
  readLog = (url) => {
    const [phone, search, page] = ["phone", "search", "page"].map((key) => url.searchParams.get(key));
    if (phone) return page === "2" ? late.promise : response({ messages: whole(), hasMore: true, page: 1 });
    return response({ messages: search === "ants" ? messages.filter((m) => /Ants/.test(m.body)) : search ? [whole()[1]] : messages, hasMore: false, page: 1 });
  };
  await setup(); await searchFor("gate");
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  fireEvent.click(screen.getByRole("button", { name: "Load older SMS history" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await searchFor("ants");
  late.release(response({ messages: [inbound("a0", "The first text of all", alice, { createdAt: "2024-01-02T12:00:00Z" })], hasMore: false, page: 2 }));
  await tick();
  expect(screen.getByText("Ants in the kitchen")).toBeInTheDocument();
  expect(screen.queryByText("The first text of all")).not.toBeInTheDocument();
});

it.each(["fails", "is left with Back"])("reads nothing when the whole chat from a search %s", async (how) => {
  const late = held();
  readLog = (url) => (url.searchParams.get("phone") ? late.promise
    : response({ messages: url.searchParams.get("search") ? [whole()[1]] : messages, hasMore: false, page: 1 }));
  await setup(); await searchFor("gate");
  fireEvent.click(screen.getByText("Please check the gate")); await tick();
  if (how === "fails") late.release(response({ error: "Unavailable" }, 503));
  else {
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    late.release(response({ messages: whole(), hasMore: false, page: 1 }));
  }
  await tick();
  expect(document.querySelector(".staff-conversation-header")).toBeNull();
  expect(bodies("/messages/read")).toEqual([]);
  if (how === "fails") expect(screen.getByRole("alert")).toHaveTextContent("This conversation could not be loaded. Try again.");
  // Polling goes on: the abandoned read holds nothing back.
  const before = fetch.mock.calls.length;
  await tick(30000);
  expect(fetch.mock.calls.length).toBeGreaterThan(before);
});

it("a late alert link does not replace the chat staff opened meanwhile", async () => {
  const late = held();
  readLog = (url) => (url.searchParams.get("twilioSid") ? late.promise : response({ messages, hasMore: false, page: 1 }));
  await setup("/admin/communications?message=SMalert");
  fireEvent.click(screen.getByText("Ants in the kitchen"));
  type("We will come by");
  late.release(response({ messages: [inbound("c", "Alerted text", "+19415550109", { twilioSid: "SMalert" })], hasMore: false, page: 1 }));
  await tick();
  expect(messageBox()).toHaveValue("We will come by");
  await send();
  expect(bodies("/communications/sms")[0]).toMatchObject({ to: bob, body: "We will come by" });
});

it("says how many photos did not fit instead of dropping them", async () => {
  const { container } = await setup();
  fireEvent.click(screen.getByText("Please check the gate"));
  const files = Array.from({ length: 12 }, (_, i) => new File(["x"], `photo-${i}.png`, { type: "image/png" }));
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files } }); await tick();
  expect(screen.getByText("A text holds up to 10 photos. Not added: 2.")).toBeInTheDocument();
});

it.each([["Copied", () => Promise.resolve()], ["Copy failed", () => Promise.reject(new Error("denied"))]])("Log Copy answers %s", async (label, writeText) => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(writeText) } });
  await setup();
  fireEvent.click(screen.getByRole("tab", { name: "Log" }));
  fireEvent.click(screen.getByText("Please check the gate"));
  fireEvent.click(screen.getByRole("button", { name: "Copy" })); await tick();
  expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
});
