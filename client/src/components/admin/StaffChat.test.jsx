// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { Fragment } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import { StaffChatPhotos, useStaffChatRead } from "./StaffChat";
import { EmptyTextList, InboxListEnd, InboxSectionStart, MessageTechnicianButton, StaffChatRows, StaffInboxPane, useStaffChatInbox } from "./StaffChatInbox";
import { checkServerDictation } from "../../hooks/serverDictation";
import useSpeechDictation from "../../hooks/useSpeechDictation";
import { shrinkServicePhotoFile } from "../../utils/imageCompression";
import { SmsThreadSectionHeader } from "./SmsInboxTriageControls";
import { MessageOfficeButton, MessageOfficeSheet, MessageOfficeStatus, useMessageOffice } from "../tech/MessageOffice";
import TechNavigationLock, { useTechNavigationLock } from "../tech/TechNavigationLock";

vi.mock("../../utils/admin-fetch", async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
vi.mock("../../hooks/serverDictation", async (original) => { const real = await original(); return { ...real, checkServerDictation: vi.fn(real.checkServerDictation) }; });
vi.mock("../../hooks/useSpeechDictation", async (original) => { const real = await original(); return { ...real, default: vi.fn(real.default) }; });
vi.mock("../../utils/imageCompression", async (original) => ({ ...(await original()), shrinkServicePhotoFile: vi.fn(async (file) => file) }));

const question = { id: "q1", sender: "technician", body: "Side gate is locked", photos: [], visitLabel: "Dana Sample", createdAt: new Date(Date.now() - 120000).toISOString(), gotItAt: null };
const answer = { id: "a1", sender: "owner", replyToId: "q1", body: "Ring the bell", photos: [], visitLabel: null, createdAt: new Date(Date.now() - 60000).toISOString(), gotItAt: null };
const posts = () => adminFetch.mock.calls.filter(([, options]) => options?.method === "POST");

function Tech({ active = true }) {
  const chat = useMessageOffice({ active });
  return <>{chat.enabled && <><MessageOfficeStatus chat={chat} /><MessageOfficeButton chat={chat} /></>}<MessageOfficeSheet chat={chat} stopKey="row:v1" /></>;
}
const quietMic = { listening: false, starting: false, toggle: () => {}, cancel: () => {} };
function Inbox({ active = true, dictation = quietMic }) {
  const chat = useStaffChatInbox({ active, isAdmin: true, hash: useLocation().hash });
  return <StaffInboxPane chat={chat} dictation={dictation}><MessageTechnicianButton chat={chat} /><StaffChatRows threads={chat.waiting} onOpen={chat.open} /></StaffInboxPane>;
}

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

test("a login the server refuses sees no button", async () => {
  adminFetch.mockResolvedValue({ enabled: false });
  render(<Tech />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(screen.queryByText("Message office")).toBeNull();
});

test("a failed send keeps the words, and Send again reuses the same id", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Side gate is locked" } });
  adminFetch.mockRejectedValueOnce(new TypeError("Load failed"));
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText(/Not sent/);
  expect(screen.getByLabelText("Message").value).toBe("Side gate is locked");
  adminFetch.mockResolvedValue({ enabled: true, messages: [question], message: question });
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText(/Sent to the office at/);
  const [first, second] = posts().map(([, options]) => options.body);
  expect(second.get("clientId")).toBe(first.get("clientId"));
  expect(second.get("stopKey")).toBe("row:v1");
});

test("a send holds the page until it settles, whatever else the page releases", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  const Page = () => { const lock = useTechNavigationLock(); return <button onClick={() => lock.setNavigationBusy(false)}>{lock.navigationBusy ? "Held" : "Free"}</button>; };
  render(<TechNavigationLock><Page /><Tech /></TechNavigationLock>);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Side gate is locked" } });
  let fail;
  adminFetch.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  fireEvent.click(screen.getByText("Send"));
  fireEvent.click(await screen.findByText("Held"));
  expect(screen.getByText("Held")).toBeTruthy();
  await waitFor(() => expect(fail).toBeTruthy());
  fail(new TypeError("Load failed"));
  await screen.findByText(/Not sent/);
  expect(await screen.findByText("Free")).toBeTruthy();
});

test("an answer stays on Today until Got it", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer] });
  render(<Tech />);
  await screen.findByText("Ring the bell");
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, { ...answer, gotItAt: new Date().toISOString() }] });
  fireEvent.click(screen.getByText("Got it"));
  await waitFor(() => expect(screen.queryByText("Ring the bell")).toBeNull());
  expect(posts()[0][0]).toBe("/tech/office-chat/a1/got-it");
});

test("an old question no longer shows as sent", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [{ ...question, createdAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString() }] });
  render(<Tech />);
  await screen.findByText("Message office");
  expect(screen.queryByText(/Sent to the office at/)).toBeNull();
});

test("the owner opens a thread from the list, reads it and answers with a photo", async () => {
  URL.createObjectURL = vi.fn(() => "blob:photo");
  URL.revokeObjectURL = vi.fn();
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads")
    ? { enabled: true, threads: [{ technicianId: "t1", name: "Matt Tester", snippet: "Side gate is locked", lastMessageAt: question.createdAt, unread: 1, needsReply: true }] }
    : { technician: { id: "t1", name: "Matt Tester" }, messages: [question], message: answer }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms"]}><Inbox /></MemoryRouter>);
  fireEvent.click(await screen.findByText("Matt Tester"));
  await screen.findByText("At Dana Sample");
  await waitFor(() => expect(posts()[0][0]).toBe("/admin/staff-chat/threads/t1/read"));
  fireEvent.click(screen.getByLabelText("Add attachment"));
  expect(screen.getByText("Take photo")).toBeTruthy();
  fireEvent.change(screen.getByTestId("staff-chat-library"), { target: { files: [new File(["x"], "gate.png", { type: "image/png" })] } });
  await screen.findByText(/1 attached/);
  fireEvent.click(screen.getByText("Send answer"));
  await waitFor(() => expect(posts().at(-1)[0]).toBe("/admin/staff-chat/threads/t1/reply"));
  expect(posts().at(-1)[1].body.getAll("photos")).toHaveLength(1);
});

test.each([
  [{ waiting: 2, index: 0 }, "Needs reply (2)"],
  [{ waiting: 2, index: 2 }, "Earlier and handled"],
  [{ waiting: 2, index: 0, staffWaiting: 1 }, ""],
  [{ waiting: 0, index: 0, staffWaiting: 1 }, "Earlier and handled"],
  [{ waiting: 0, index: 0 }, ""],
])("list heading for %o", (props, text) => {
  expect(render(<SmsThreadSectionHeader {...props} />).container.textContent).toBe(text);
});

test.each([
  ["texts waiting and handled", ["w", "h"], 1, "Needs reply (2)|Waiting Tech|w|Earlier and handled|Answered Tech|h"],
  ["every text waiting", ["w"], 1, "Needs reply (2)|Waiting Tech|w|Earlier and handled|Answered Tech"],
  ["no texts", [], 0, "Needs reply (1)|Waiting Tech|Earlier and handled|Answered Tech"],
  ["nobody waiting", [], 0, "Answered Tech", []],
])("technicians sit in the text list: %s", (_name, texts, waiting, expected, waitingTechs = ["Waiting Tech"]) => {
  const row = (technicianId, name) => ({ technicianId, name, snippet: "", unread: 0, lastMessageAt: question.createdAt });
  const chat = { waiting: waitingTechs.map((name) => row("1", name)), handled: [row("2", "Answered Tech")], open: vi.fn() };
  const { container } = render(<div>
    {texts.length ? texts.map((text, i) => <Fragment key={text}><InboxSectionStart chat={chat} waiting={waiting} index={i} /><p>{text}</p></Fragment>) : <EmptyTextList chat={chat} />}
    <InboxListEnd chat={chat} waiting={waiting} count={texts.length} />
  </div>);
  const seen = [...container.querySelectorAll(".staff-inbox-heading, .truncate.text-16, p")].map((node) => node.textContent);
  expect(seen.join("|")).toBe(expected);
});

test("Send waits until every chosen photo is ready", async () => {
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`);
  URL.revokeObjectURL = vi.fn();
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  let finish;
  shrinkServicePhotoFile.mockImplementationOnce(async (file) => file).mockImplementationOnce((file) => new Promise((resolve) => { finish = () => resolve(file); }));
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  const files = ["a.jpg", "b.jpg"].map((name) => new File(["x"], name, { type: "image/jpeg" }));
  fireEvent.change(screen.getByTestId("staff-chat-library"), { target: { files } });
  await screen.findByText(/1 attached/);
  expect(screen.getByText("Adding photos…").disabled).toBe(true);
  finish();
  await screen.findByText(/2 attached/);
  await waitFor(() => expect(screen.getByText("Send").disabled).toBe(false));
});

test("a half-written reply is still there after a visit to another Messages tab", async () => {
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  const page = (active) => <MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox active={active} /></MemoryRouter>;
  const view = render(page(true));
  fireEvent.change(await screen.findByLabelText("Message"), { target: { value: "Ring the" } });
  view.rerender(page(false));
  view.rerender(page(true));
  expect(screen.getByLabelText("Message").value).toBe("Ring the");
});

test("a long thread opens at its newest message", async () => {
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  const page = (active) => <MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox active={active} /></MemoryRouter>;
  const view = render(page(true));
  await screen.findByText("At Dana Sample");
  const list = document.getElementById("sms-message-q1").parentElement;
  expect(list.scrollTop).toBe(900);
  view.rerender(page(false));
  list.scrollTop = 0;
  view.rerender(page(true));
  expect(list.scrollTop).toBe(900);
  height.mockRestore();
});

test("leaving the Messages tab stops the mic", async () => {
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  const real = useSpeechDictation.getMockImplementation();
  const toggle = vi.fn();
  useSpeechDictation.mockImplementation((...args) => ({ ...real(...args), listening: true, toggle }));
  const page = (active) => <MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox active={active} /></MemoryRouter>;
  const view = render(page(true));
  await screen.findByText("At Dana Sample");
  expect(toggle).not.toHaveBeenCalled();
  view.rerender(page(false));
  expect(toggle).toHaveBeenCalled();
  useSpeechDictation.mockImplementation(real);
});

test.each([["listening", "toggle"], ["starting", "cancel"]])("opening a technician thread ends a customer mic that is %s", async (state, ends) => {
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [{ technicianId: "t1", name: "Matt Tester", snippet: question.body, lastMessageAt: question.createdAt, unread: 1, needsReply: true }] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  const dictation = { listening: false, starting: false, toggle: vi.fn(), cancel: vi.fn(), [state]: true };
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms"]}><Inbox dictation={dictation} /></MemoryRouter>);
  const row = await screen.findByText("Matt Tester");
  expect(dictation[ends]).not.toHaveBeenCalled();
  fireEvent.click(row);
  await waitFor(() => expect(dictation[ends]).toHaveBeenCalledTimes(1));
});

test("an old answer stays under its own question when a newer one is waiting", async () => {
  const later = { ...question, id: "q2", body: "Dog in the yard", createdAt: new Date(Date.now() - 1000).toISOString() };
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer, later] });
  render(<Tech />);
  await screen.findByText("Ring the bell");
  expect(screen.getByText("You asked: Side gate is locked")).toBeTruthy();
  expect(screen.queryByText("You asked: Dog in the yard")).toBeNull();
  expect(screen.getByText(/Sent to the office at .*Dog in the yard/)).toBeTruthy();
});

test("each answer shows its own question once", async () => {
  const second = { ...question, id: "q2", body: "Dog in the yard" };
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer, { ...answer, id: "a2", body: "Or call them" }, second, { ...answer, id: "a3", replyToId: "q2", body: "Skip the yard" }] });
  render(<Tech />);
  await screen.findByText("Skip the yard");
  expect(screen.getAllByText(/^You asked:/).map((line) => line.textContent)).toEqual(["You asked: Side gate is locked", "You asked: Dog in the yard"]);
});

test("the sheet cannot be closed during a send, and a failed send still has the words", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Side gate is locked" } });
  let fail;
  adminFetch.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(screen.getByText("Cancel").disabled).toBe(true));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fail(new TypeError("Load failed"));
  await screen.findByText(/Not sent/);
  expect(screen.getByText("Cancel").disabled).toBe(false);
  expect(screen.getByLabelText("Message").value).toBe("Side gate is locked");
});

test("the owner cannot leave a thread during a send", async () => {
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Message"), { target: { value: "Ring the bell" } });
  adminFetch.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(screen.getByText("Send answer"));
  await waitFor(() => expect(screen.getByText("Back").disabled).toBe(true));
});

test("photos cannot be added or removed during a send", async () => {
  URL.createObjectURL = vi.fn(() => "blob:photo");
  URL.revokeObjectURL = vi.fn();
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByTestId("staff-chat-library"), { target: { files: [new File(["x"], "gate.png", { type: "image/png" })] } });
  await waitFor(() => expect(screen.getByText("Send").disabled).toBe(false));
  fireEvent.click(screen.getByLabelText("Add attachment"));
  expect(screen.getByText("Photo library")).toBeTruthy();
  let fail;
  adminFetch.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(screen.getByLabelText("Remove gate.png").disabled).toBe(true));
  expect(screen.queryByText("Photo library")).toBeNull();
  fail(new TypeError("Load failed"));
  await waitFor(() => expect(screen.getByLabelText("Remove gate.png").disabled).toBe(false));
});

test("the sheet holds keyboard focus, closes on Escape and gives focus back to its button", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  const button = await screen.findByText("Message office");
  fireEvent.click(button);
  const sheet = screen.getByRole("dialog", { name: "Message office" });
  expect(sheet.contains(document.activeElement)).toBe(true);
  const first = screen.getByText("Cancel");
  first.focus();
  fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
  expect(document.activeElement).not.toBe(first);
  expect(sheet.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(button);
});

test("Send stays above the bottom 140px of an upright phone", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  expect(document.querySelector(".tf-ask-drawer > .tf-drawer-body").contains(screen.getByText("Send"))).toBe(true);
  expect(readFileSync("src/components/tech/tech-field.css", "utf8")).toContain("(orientation: portrait) { .tf-ask-drawer .tf-drawer-body { padding-bottom: 128px; } }");
});

test("Escape closes the photo menu first, and the words stay", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Side gate is locked" } });
  const add = screen.getByLabelText("Add attachment");
  fireEvent.click(add);
  fireEvent.keyDown(add, { key: "Escape" });
  expect(screen.queryByText("Take photo")).toBeNull();
  expect(screen.getByLabelText("Message").value).toBe("Side gate is locked");
  fireEvent.keyDown(add, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test.each(["another Messages tab", "another app"])("a question that arrives behind %s is read once the owner is back", async (place) => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const later = { ...question, id: "q2", body: "Dog in the yard" };
  const thread = (...messages) => ({ technician: { id: "t1", name: "Matt Tester" }, messages });
  let answerPoll = async () => thread(question);
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : path.endsWith("/read") ? { ok: true } : answerPoll()));
  const read = () => posts().map(([, options]) => JSON.parse(options.body).messageIds.join());
  const page = (active) => <MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox active={active} /></MemoryRouter>;
  const view = render(page(true));
  const show = (front) => {
    if (place === "another Messages tab") return view.rerender(page(front));
    visibility.mockReturnValue(front ? "visible" : "hidden");
    return fireEvent(document, new Event("visibilitychange"));
  };
  await waitFor(() => expect(read()).toEqual(["q1"]));
  let finish;
  answerPoll = () => new Promise((resolve) => { finish = resolve; });
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(finish).toBeTruthy());
  show(false);
  finish(thread(question, later));
  await screen.findByText("Dog in the yard");
  expect(read()).not.toContain("q1,q2");
  show(true);
  await waitFor(() => expect(read()).toContain("q1,q2"));
  visibility.mockRestore();
});

test("reads slower than the poll still show, and an older one never replaces a newer one", async () => {
  vi.useFakeTimers();
  const reads = [];
  adminFetch.mockImplementation((path) => (path.endsWith("/t1") ? new Promise((resolve, reject) => { reads.push({ resolve, reject }); }) : Promise.resolve({ enabled: true, threads: [] })));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(reads).toHaveLength(4);
  const settle = (index, body) => act(async () => reads[index].resolve({ technician: { id: "t1", name: "Matt Tester" }, messages: [{ ...question, body }] }));
  await settle(0, "First answer");
  expect(screen.getByText("First answer")).toBeTruthy();
  await settle(2, "Third answer");
  await settle(1, "Second answer");
  expect(screen.getByText("Third answer")).toBeTruthy();
  vi.useRealTimers();
});

test("an answer for the path before this one is dropped", async () => {
  const answers = {};
  adminFetch.mockImplementation((path) => new Promise((resolve) => { answers[path] = resolve; }));
  const { result, rerender } = renderHook(({ path }) => useStaffChatRead(path), { initialProps: { path: "/one" } });
  act(() => { result.current.load(); });
  rerender({ path: "/two" });
  act(() => { result.current.load(); });
  await act(async () => answers["/one"]("one"));
  expect(result.current.data).toBeNull();
  await act(async () => answers["/two"]("two"));
  expect(result.current.data).toBe("two");
});

test("an edit after a failed send goes as a new message, so the server cannot answer with the first copy", async () => {
  URL.createObjectURL = vi.fn(() => "blob:photo");
  URL.revokeObjectURL = vi.fn();
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  const type = (value) => fireEvent.change(screen.getByLabelText("Message"), { target: { value } });
  const failSend = async () => {
    const before = posts().length;
    adminFetch.mockRejectedValueOnce(new TypeError("Load failed"));
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(posts()).toHaveLength(before + 1));
    await waitFor(() => expect(screen.getByText("Send").disabled).toBe(false));
  };
  type("Side gate is locked");
  await failSend();
  await failSend();
  type("Side gate is locked, dog inside");
  await failSend();
  fireEvent.change(screen.getByTestId("staff-chat-library"), { target: { files: [new File(["x"], "gate.png", { type: "image/png" })] } });
  await screen.findByText(/1 attached/);
  await failSend();
  const ids = posts().map(([, options]) => options.body.get("clientId"));
  expect(ids[1]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(3);
});

test("a picture keeps the link it loaded, and one that failed tries the next", () => {
  const { rerender } = render(<StaffChatPhotos photos={[{ url: "https://files.test/gate.jpg?signed=1" }]} />);
  const read = (n) => rerender(<StaffChatPhotos photos={[{ url: `https://files.test/gate.jpg?signed=${n}` }]} />);
  const link = () => screen.getByAltText("Photo 1").src.split("=")[1];
  fireEvent.load(screen.getByAltText("Photo 1"));
  read(2);
  expect(link()).toBe("1");
  expect(screen.getByAltText("Photo 1").parentElement.href).toContain("signed=2");
  fireEvent.error(screen.getByAltText("Photo 1"));
  read(3);
  expect(link()).toBe("3");
  fireEvent.load(screen.getByAltText("Photo 1"));
  read(4);
  expect(link()).toBe("3");
});

test.each([["untouched", false, 1], ["used and stopped", true, 0]])("the sheet opens the mic by itself only when it is %s", async (_name, used, times) => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  let known;
  checkServerDictation.mockImplementationOnce(() => new Promise((resolve) => { known = resolve; }));
  const real = useSpeechDictation.getMockImplementation();
  const toggle = vi.fn();
  let listening = false;
  useSpeechDictation.mockImplementation((...args) => ({ ...real(...args), supported: true, listening, toggle }));
  const view = render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  listening = used;
  view.rerender(<Tech />);
  listening = false;
  view.rerender(<Tech />);
  await act(async () => known());
  expect(toggle).toHaveBeenCalledTimes(times);
  useSpeechDictation.mockImplementation(real);
});

test("an answer goes to the question it was begun for, unless the owner moves it to the new one", async () => {
  const later = { ...question, id: "q2", body: "Dog in the yard", createdAt: new Date().toISOString() };
  let messages = [question];
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  const box = await screen.findByLabelText("Message");
  const send = async () => {
    const before = posts().length;
    adminFetch.mockRejectedValueOnce(new TypeError("Load failed"));
    fireEvent.click(screen.getByText("Send answer"));
    await waitFor(() => expect(posts().length).toBe(before + 1));
    await waitFor(() => expect(screen.getByText("Send answer").disabled).toBe(false));
    return posts().at(-1)[1].body;
  };
  fireEvent.change(box, { target: { value: "Ring the bell" } });
  expect(screen.queryByText("Answer the new one")).toBeNull();
  messages = [question, later];
  fireEvent(document, new Event("visibilitychange"));
  expect(await screen.findByText("Answering: Side gate is locked")).toBeTruthy();
  await waitFor(() => expect(posts().at(-1)[1].body).toContain("q2"));
  const first = await send();
  expect(first.get("replyToId")).toBe("q1");
  fireEvent.click(screen.getByText("Answer the new one"));
  expect(screen.getByText("Answering: Dog in the yard")).toBeTruthy();
  const moved = await send();
  expect(moved.get("replyToId")).toBe("q2");
  expect(moved.get("clientId")).not.toBe(first.get("clientId"));
});

test("an answer that lands after a newer question shows under its own, and the newer one still shows as sent", async () => {
  const later = { ...question, id: "q2", body: "Dog in the yard", createdAt: new Date(Date.now() - 90000).toISOString() };
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, later, answer] });
  render(<Tech />);
  expect(await screen.findByText("You asked: Side gate is locked")).toBeTruthy();
  expect(screen.getByText(/Sent to the office at .*Dog in the yard/)).toBeTruthy();
});

test("the owner's thread names the question when a newer one sits above the answer", async () => {
  const later = { ...question, id: "q2", body: "Dog in the yard" };
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question, answer, later, { ...answer, id: "a2", body: "Use the front" }] }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  await screen.findByText("Use the front");
  expect(screen.getAllByText("Answer to: Side gate is locked")).toHaveLength(1);
});

test("Got it is sent for each answer on screen", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer, { ...answer, id: "a2", body: "Or call them" }] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Got it"));
  await waitFor(() => expect(posts().map(([path]) => path)).toEqual(["/tech/office-chat/a1/got-it", "/tech/office-chat/a2/got-it"]));
});

test("a sent question shows at once, even when the refresh after it fails", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [] });
  render(<Tech />);
  fireEvent.click(await screen.findByText("Message office"));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Side gate is locked" } });
  adminFetch.mockImplementation(async (_path, options) => { if (options?.method === "POST") return { message: question }; throw new TypeError("Load failed"); });
  fireEvent.click(screen.getByText("Send"));
  expect(await screen.findByText(/Sent to the office at .*Side gate is locked/)).toBeTruthy();
});

test("a sent answer shows at once, even when the refresh after it fails", async () => {
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: [question] }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Message"), { target: { value: "Ring the bell" } });
  adminFetch.mockImplementation(async (_path, options) => { if (options?.method === "POST") return { message: answer }; throw new TypeError("Load failed"); });
  fireEvent.click(screen.getByText("Send answer"));
  await waitFor(() => expect(document.getElementById("sms-message-a1")).toBeTruthy());
  expect(screen.getByLabelText("Message").value).toBe("");
});

test("a long thread shows earlier messages on request, and marks them read", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ ...question, id: `m${i}`, body: `n${i}` }));
  adminFetch.mockImplementation(async (path) => (path.endsWith("/threads") ? { enabled: true, threads: [] } : { technician: { id: "t1", name: "Matt Tester" }, messages: path.endsWith("?limit=400") ? many : many.slice(5) }));
  render(<MemoryRouter initialEntries={["/admin/communications#tab=sms&staff=t1"]}><Inbox /></MemoryRouter>);
  fireEvent.click(await screen.findByText("Show earlier"));
  await screen.findByText("n0");
  expect(screen.queryByText("Show earlier")).toBeNull();
  await waitFor(() => expect(JSON.parse(posts().at(-1)[1].body).messageIds).toHaveLength(205));
});

const hello = { id: "n1", sender: "owner", replyToId: null, body: "Truck wash at 4", photos: [], visitLabel: null, createdAt: new Date(Date.now() - 30000).toISOString(), gotItAt: null };
// The owner's Messages with one thread, whose messages a test can change. A send adds its message, as the server does.
function officeWith(messages, technician = {}) {
  const thread = { technician: { id: "t1", name: "Matt Tester", canMessage: true, ...technician }, messages };
  adminFetch.mockImplementation(async (path, options) => {
    if (path.endsWith("/threads")) return { enabled: true, threads: [], technicians: [{ id: "t1", name: "Matt Tester" }, { id: "t2", name: "Sam Tester" }] };
    if (path.endsWith("/read")) return { ok: true };
    if (!options) return { ...thread };
    const message = { ...hello, id: `s${thread.messages.length}`, body: options.body.get("body"), replyToId: options.body.get("replyToId") };
    thread.messages = [...thread.messages, message];
    return { message };
  });
  return thread;
}
const openOffice = (hash = "#tab=sms") => render(<MemoryRouter initialEntries={[`/admin/communications${hash}`]}><Inbox /></MemoryRouter>);
const type = (value) => fireEvent.change(screen.getByLabelText("Message"), { target: { value } });
const sends = () => posts().filter(([path]) => !path.endsWith("/read")).map(([path, { body }]) => [path.split("/").at(-1), body.get("body"), body.get("replyToId")]);
const poll = () => fireEvent(document, new Event("visibilitychange"));

test("the office picks a technician who never wrote and sends the first message", async () => {
  officeWith([]);
  openOffice();
  fireEvent.click(await screen.findByText("Message tech"));
  expect(screen.getByText("Sam Tester")).toBeTruthy();
  fireEvent.click(screen.getByText("Matt Tester"));
  await screen.findByText("No messages yet.");
  expect(screen.queryByRole("dialog")).toBeNull();
  type("Truck wash at 4");
  fireEvent.click(screen.getByText("Send"));
  await screen.findByText(/· Sent/);
  expect(sends()).toEqual([["message", "Truck wash at 4", null]]);
  expect(screen.queryByText("No messages yet.")).toBeNull();
});

test("no technician to write to: no button", async () => {
  adminFetch.mockResolvedValue({ enabled: true, threads: [], technicians: [] });
  openOffice();
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(screen.queryByText("Message tech")).toBeNull();
});

test("with every question answered, the thread sends a new message", async () => {
  officeWith([question, answer]);
  openOffice("#tab=sms&staff=t1");
  await screen.findByText("Ring the bell");
  expect(screen.queryByText(/^Answering:/)).toBeNull();
  type("Thanks");
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(sends()).toEqual([["message", "Thanks", null]]));
});

test("picked from the button, an open question stays open until the owner answers it", async () => {
  officeWith([question]);
  openOffice("#tab=sms&staff=t1&new=1");
  await screen.findByText("Not an answer to: Side gate is locked");
  type("Truck wash at 4");
  fireEvent.click(screen.getByText("Send new message"));
  // The message sent under the waiting question says it is not its answer, and the next words are for the question.
  await screen.findByText("Answering: Side gate is locked");
  expect(screen.getAllByText("New message").some((node) => node.closest("#sms-message-s1"))).toBe(true);
  type("Ring the bell");
  fireEvent.click(screen.getByText("Send answer"));
  await waitFor(() => expect(sends()).toEqual([["message", "Truck wash at 4", null], ["reply", "Ring the bell", "q1"]]));
});

test("the owner can switch words already typed between the question and a new message", async () => {
  officeWith([question]);
  openOffice("#tab=sms&staff=t1");
  await screen.findByText("Answering: Side gate is locked");
  type("Truck wash at 4");
  fireEvent.click(screen.getByText("Write new"));
  fireEvent.click(await screen.findByText("Answer"));
  fireEvent.click(await screen.findByText("Write new"));
  expect(screen.getByLabelText("Message").value).toBe("Truck wash at 4");
  fireEvent.click(screen.getByText("Send new message"));
  await waitFor(() => expect(sends()).toEqual([["message", "Truck wash at 4", null]]));
});

test("a question that lands during a new message does not turn it into the answer", async () => {
  const thread = officeWith([]);
  openOffice("#tab=sms&staff=t1");
  await screen.findByText("No messages yet.");
  type("Truck wash at 4");
  thread.messages = [question];
  poll();
  await screen.findByText("Not an answer to: Side gate is locked");
  fireEvent.click(screen.getByText("Send new message"));
  await waitFor(() => expect(sends()).toEqual([["message", "Truck wash at 4", null]]));
});

test("a technician who left: a waiting question can be answered, and no new message is offered", async () => {
  const thread = officeWith([question], { name: "Matt Tester", canMessage: false });
  openOffice("#tab=sms&staff=t1");
  await screen.findByText("Answering: Side gate is locked");
  expect(screen.queryByText("Write new")).toBeNull();
  thread.messages = [question, answer];
  poll();
  await screen.findByText("Matt Tester is not an active technician, so a new message cannot be sent.");
  expect(screen.queryByText("Send")).toBeNull();
});

test("a message the office started has its own card, and its Got it leaves the answer", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer, hello] });
  render(<Tech />);
  const card = await screen.findByRole("region", { name: "Message from the office" });
  expect(card.textContent).toContain("Truck wash at 4");
  expect(card.textContent).not.toContain("You asked");
  expect(screen.getByRole("region", { name: "Office answered" }).textContent).toContain("You asked: Side gate is locked");
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, answer, { ...hello, gotItAt: new Date().toISOString() }] });
  fireEvent.click(card.querySelector(".tf-primary"));
  await waitFor(() => expect(screen.queryByText("Truck wash at 4")).toBeNull());
  expect(posts().map(([path]) => path)).toEqual(["/tech/office-chat/n1/got-it"]);
  expect(screen.getByText("Ring the bell")).toBeTruthy();
});

test("a message the office started does not hide the question still waiting, and Talk back opens the sheet", async () => {
  adminFetch.mockResolvedValue({ enabled: true, messages: [question, hello] });
  render(<Tech />);
  await screen.findByText("Truck wash at 4");
  expect(screen.getByText(/Sent to the office at .*Side gate is locked/)).toBeTruthy();
  expect(screen.queryByText("Office answered")).toBeNull();
  fireEvent.click(screen.getByText("Talk back"));
  expect(screen.getByRole("dialog", { name: "Message office" })).toBeTruthy();
});

test.each([[390, true], [1280, false]])("at %ipx wide there is one Message tech button, beside New text only on a phone", (width, phone) => {
  const was = window.innerWidth;
  window.innerWidth = width;
  const chat = { technicians: [{ id: "t1", name: "Matt Tester" }], openNew: vi.fn() };
  render(<><div data-testid="phone"><MessageTechnicianButton chat={chat} phone /></div><div data-testid="list"><MessageTechnicianButton chat={chat} /></div></>);
  expect(screen.getByTestId(phone ? "phone" : "list").textContent).toBe("Message tech");
  expect(screen.getByTestId(phone ? "list" : "phone").textContent).toBe("");
  window.innerWidth = was;
});
