// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../utils/admin-fetch";
import FieldCommands from "./FieldCommands";
import { WAVES_VOICE_EVENT } from "./wavesVoiceCommands";

vi.mock("../../utils/admin-fetch", async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
const heard = vi.hoisted(() => ({ say: null }));
vi.mock("../../native/wavesAdminGlasses", async (original) => ({ ...(await original()), isGlassesBridgeAvailable: () => true,
  consumePendingGlassesVoiceCommand: async () => null, subscribeGlassesEvents: (listener) => { heard.say = (command) => listener({ event: "voiceCommand", command }); return () => {}; } }));
const Here = () => <output aria-label="page">{useLocation().pathname}{useLocation().search}</output>;
const page = (pathname, role = "technician") => <MemoryRouter initialEntries={[pathname]}><FieldCommands user={{ id: "t1", role }} pathname={pathname.split("?")[0]} /><Here /></MemoryRouter>;
const say = (command) => act(async () => { heard.say(command); });
const at = new Date().toISOString();
beforeEach(() => { adminFetch.mockReset().mockResolvedValue({ enabled: true, messages: [
  { id: "m1", sender: "technician", body: "Which gate is it?", photos: [], createdAt: at },
  { id: "m2", sender: "owner", replyToId: "m1", body: "The left one", photos: [], createdAt: at, gotItAt: null }] }); });
afterEach(cleanup);

it.each(["/admin/dispatch", "/admin/customers"])("counts the answers on the button on %s, and opens them in the sheet", async (pathname) => {
  render(page(pathname));
  fireEvent.click(await screen.findByRole("button", { name: "Office, 1 new" }));
  expect(await screen.findByRole("dialog", { name: "Office" })).toHaveTextContent("You asked: Which gate is it?The left one");
});

it("opens the message a tapped alert is about, once", async () => {
  render(page("/admin/dispatch?tab=schedule&notices=1&office=1"));
  expect(await screen.findByRole("dialog", { name: "Office" })).toHaveTextContent("The left one");
  await waitFor(() => expect(screen.getByLabelText("page")).toHaveTextContent("/admin/dispatch?tab=schedule&notices=1"));
  expect(screen.getByLabelText("page")).not.toHaveTextContent("office=1");
});

it("stays off Messages, where it would cover Send, and asks for nothing there", async () => {
  const { rerender } = render(page("/admin/communications"));
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.queryByRole("button", { name: /Office/ })).toBeNull();
  expect(adminFetch).not.toHaveBeenCalled();
  rerender(page("/admin/customers"));
  expect(await screen.findByRole("button", { name: "Office, 1 new" })).toBeInTheDocument();
});

it("keeps an open sheet and its words when the page changes to Messages", async () => {
  const { rerender } = render(page("/admin/customers"));
  fireEvent.click(await screen.findByRole("button", { name: "Office, 1 new" }));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "On my way" } });
  rerender(page("/admin/communications"));
  expect(screen.getByLabelText("Message")).toHaveValue("On my way");
  expect(screen.getByRole("dialog", { name: "Office" })).toHaveTextContent("The left one");
});

it.each([
  ["what_remains", "/tech/answers/departure_check"], ["next_stop", "/tech/answers/next_stop"], ["what_did_we_promise", "/tech/answers/promises"],
])("answers %s on the page the person is on", async (command, path) => {
  render(page("/admin/customers", "admin"));
  adminFetch.mockImplementation(async (asked) => { if (asked !== path) throw new Error(asked); return { title: "Answer", lines: ["Two photos are left"] }; });
  await say(command);
  expect(await screen.findByRole("dialog", { name: "Answer" })).toHaveTextContent("Two photos are left");
  expect(screen.getByLabelText("page")).toHaveTextContent("/admin/customers");
});

it("says when the answer could not be read", async () => {
  render(page("/admin/customers", "admin"));
  adminFetch.mockRejectedValue(new Error("offline"));
  await say("next_stop");
  expect(await screen.findByRole("dialog", { name: "Next stop" })).toHaveTextContent("Could not check. Try again.");
});

it("opens SOS for an admin who asks for help", async () => {
  render(page("/admin/customers", "admin"));
  await say("need_office_help");
  expect(await screen.findByRole("dialog", { name: "Emergency" })).toBeInTheDocument();
});

it.each([
  ["the chat, once it is known to be on", (read) => read.resolve({ enabled: true, messages: [] }), "Office"],
  ["SOS, once it is known to be off", (read) => read.resolve({ enabled: false }), "Emergency"],
  ["SOS when that cannot be read", (read) => read.reject(new TypeError("Load failed")), "Emergency"],
  ["SOS when no answer comes in time", () => vi.advanceTimersByTime(4000), "Emergency"],
])("a technician's call for help as the app starts opens %s", async (_name, settle, opened) => {
  vi.useFakeTimers();
  const read = {};
  adminFetch.mockImplementation(() => new Promise((resolve, reject) => { Object.assign(read, { resolve, reject }); }));
  render(page("/admin/customers"));
  await say("need_office_help");
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => { settle(read); });
  expect(screen.getAllByRole("dialog").map((sheet) => sheet.getAttribute("aria-label"))).toEqual([opened]);
  vi.useRealTimers();
});

it("goes to Schedule to close a stop", async () => {
  render(page("/admin/customers", "admin"));
  await say("close_stop");
  expect(screen.getByLabelText("page")).toHaveTextContent("/admin/dispatch");
});

it("does nothing with a command that is not on the list", async () => {
  const sent = vi.fn();
  window.addEventListener(WAVES_VOICE_EVENT, sent);
  render(page("/admin/customers", "admin"));
  adminFetch.mockClear();
  await say("en_route");
  expect(sent).not.toHaveBeenCalled();
  expect(adminFetch).not.toHaveBeenCalled();
  expect(screen.getByLabelText("page")).toHaveTextContent("/admin/customers");
  window.removeEventListener(WAVES_VOICE_EVENT, sent);
});
