// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EmailPage from "./EmailPage";
import { clearEmailDrafts } from "../../lib/emailDrafts";
import { setDictationPending } from "../../hooks/dictationPending";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

// Leaving the page sends a held email at once, as at the end of the undo wait.
const skipUndo = () => fireEvent(window, new Event("pagehide"));

const desktopWidth = window.innerWidth;
const turnTo = (width) => act(() => { window.innerWidth = width; window.dispatchEvent(new Event("resize")); });
// The mic itself has its own tests; here it hands over words when told to.
let speak;
vi.mock("../../components/tech/DictationButton", () => ({
  default: ({ onAppend, title, disabled }) => {
    if (!disabled) speak = onAppend;
    return <button type="button" disabled={disabled}>{title}</button>;
  },
}));

const mail = (n, extra = {}) => ({ id: `mail-${n}`, gmail_thread_id: "thread-a", from_address: "a@example.invalid", from_name: "Avery Sample", subject: "First fixture", body_text: `Fixture body ${n}`, is_read: true, received_at: new Date(2026, 0, n).toISOString(), ...extra });
const a = mail(3);
let thread, signature, sends, signatureReads;
const response = (body, status = 200) => Promise.resolve({ ok: status < 300, status, json: async () => body });
beforeEach(() => {
  clearEmailDrafts(); sessionStorage.clear(); localStorage.setItem("waves_admin_token", "fixture-token");
  window.history.replaceState({}, "", "/admin/communications#tab=email");
  thread = [a]; signature = "<div>Synthetic signature</div>"; sends = []; signatureReads = []; speak = null;
  vi.stubGlobal("fetch", vi.fn((input, options = {}) => {
    const { pathname, search } = new URL(input, "https://fixture.invalid");
    if (pathname.endsWith("/signature")) { signatureReads.push(search); return response({ signature }); }
    if (pathname.endsWith("/oauth/status")) return response({ connected: true });
    if (pathname.endsWith("/inbox")) return response({ emails: [a], total: 1 });
    if (pathname.includes("/thread/")) return response({ thread });
    if (pathname.endsWith("/send")) { sends.push(JSON.parse(options.body)); return response({ success: true, messageId: "fixture-sent" }); }
    if (pathname.includes("/message/")) return response(a);
    return response({});
  }));
});
afterEach(() => { act(() => setDictationPending("fixture", false)); cleanup(); clearEmailDrafts(); vi.unstubAllGlobals(); window.innerWidth = desktopWidth; });

async function openEmail(width) {
  window.innerWidth = width;
  render(<BrowserRouter><Routes><Route path="/admin" element={<Outlet context={{ user: { id: "fixture-phone-owner", role: "admin" } }} />}>
    <Route path="communications" element={<EmailPage active navigation={{ title: "Communications", sections: [] }} />} />
  </Route></Routes></BrowserRouter>);
  fireEvent.click(await screen.findByRole("button", { name: /^Open email:/ }));
  await screen.findByText(a.body_text);
}

async function openReply() {
  await openEmail(390);
  fireEvent.click(screen.getByRole("button", { name: "Reply", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "Reply to Avery Sample" });
  // The box shows its buttons once it is tapped.
  fireEvent.focus(within(dialog).getByRole("textbox", { name: "Reply" }));
  return dialog;
}

it("adds spoken words to the text as it is when they arrive, and sends them", async () => {
  const dialog = within(await openReply());
  const box = dialog.getByRole("textbox", { name: "Reply" });
  act(() => speak("Hi Avery,"));
  expect(box).toHaveValue("Hi Avery,");
  const spokenBeforeTyping = speak;
  fireEvent.change(box, { target: { value: "Hi Avery, yes." } });
  act(() => spokenBeforeTyping("See you tomorrow."));
  expect(box).toHaveValue("Hi Avery, yes. See you tomorrow.");
  fireEvent.click(dialog.getByRole("button", { name: "Send" }));
  skipUndo();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(await screen.findByText("Reply sent.")).toBeInTheDocument();
  expect(sends.map((sent) => sent.body)).toEqual(["Hi Avery, yes. See you tomorrow."]);
});

it("holds Send, Close, Discard and AI draft while spoken words are on their way", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Typed first" } });
  act(() => setDictationPending("fixture", true));
  for (const name of ["Send", "Close reply", "Discard", "AI draft"]) expect(dialog.getByRole("button", { name })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  act(() => setDictationPending("fixture", false));
  expect(dialog.getByRole("button", { name: "Send" })).toBeEnabled();
});

it("keeps the reply when the screen is closed, and offers to resume it", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Half a reply" } });
  fireEvent.click(dialog.getByRole("button", { name: "Close reply" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Resume reply" }));
  expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Half a reply");
  expect(sends).toEqual([]);
});

it("keeps the reply open with its text when the send is refused", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Keep me" } });
  fetch.mockImplementationOnce(() => response({ status: "failed", error: "Fixture refused" }, 502));
  fireEvent.click(dialog.getByRole("button", { name: "Send" }));
  skipUndo();
  const back = within(await screen.findByRole("dialog"));
  expect(back.getByText(/Fixture refused/)).toBeInTheDocument();
  expect(back.getByRole("textbox", { name: "Reply" })).toHaveValue("Keep me");
});

it("shows the signature in a frame cut off from the portal, and refresh reads Gmail again", async () => {
  const dialog = within(await openReply());
  const frame = await dialog.findByTitle("Signature preview");
  expect(frame.getAttribute("srcdoc")).toContain("Synthetic signature");
  expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  signature = "";
  fireEvent.click(dialog.getByRole("button", { name: "Refresh signature", hidden: true }));
  expect(await dialog.findByText(/Gmail has no saved signature, so emails cannot be sent/)).toBeInTheDocument();
  expect(signatureReads).toEqual(["", "?fresh=1"]);
});

it("says on the reply screen that an AI draft failed, and keeps the text", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Keep me" } });
  fetch.mockImplementationOnce(() => response({ error: "Fixture refused" }, 500));
  fireEvent.click(dialog.getByRole("button", { name: "AI draft" }));
  expect(await dialog.findByText("Could not create an AI draft. Your text is still here.")).toBeInTheDocument();
  expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue("Keep me");
});

it("warns on the reply screen when this device cannot save the draft", async () => {
  const dialog = within(await openReply());
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  try {
    fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Unsaved" } });
    expect(await dialog.findByRole("alert")).toHaveTextContent(/draft/i);
  } finally { full.mockRestore(); }
});

// Unmounting the mic loses the words it is still writing down.
it("keeps the mic when the phone turns sideways, until the reply is closed", async () => {
  const dialog = within(await openReply());
  const mic = dialog.getByRole("button", { name: "Talk to text" });
  act(() => setDictationPending("fixture", true));
  turnTo(844);
  expect(mic).toBeInTheDocument();
  act(() => { speak("Said while turning."); setDictationPending("fixture", false); });
  expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue("Said while turning.");
  fireEvent.click(dialog.getByRole("button", { name: "Close reply" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Said while turning.");
});

it("keeps the mic when the phone turns upright, until the words land", async () => {
  await openEmail(844);
  fireEvent.focus(screen.getByRole("textbox", { name: "Reply" }));
  const mic = screen.getByRole("button", { name: "Talk to text" });
  act(() => setDictationPending("fixture", true));
  turnTo(390);
  expect(mic).toBeInTheDocument();
  act(() => { speak("Said while turning."); setDictationPending("fixture", false); });
  expect(mic).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Resume reply" }));
  expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Said while turning.");
});

it("puts the reply away for ten seconds, and Undo brings it back unsent", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Wrong person" } });
  vi.useFakeTimers();
  try {
    fireEvent.click(dialog.getByRole("button", { name: "Send" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume reply" })).not.toBeInTheDocument();
    expect(screen.getByText("Sending to Avery Sample")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(9900));
    expect(sends).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Wrong person");
    expect(screen.getByText("Not sent. Your draft is still here.")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60000));
    expect(sends).toEqual([]);
    // The second tap goes out by itself.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(() => vi.advanceTimersByTimeAsync(10100));
    expect(sends.map((sent) => sent.body)).toEqual(["Wrong person"]);
    expect(screen.getByText("Reply sent.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  } finally { vi.useRealTimers(); }
});

it("shows the box's buttons only once it is tapped, even over words already in it", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Half a reply" } });
  fireEvent.click(dialog.getByRole("button", { name: "Close reply" }));
  fireEvent.click(screen.getByRole("button", { name: "Resume reply" }));
  const back = within(screen.getByRole("dialog")), names = ["AI draft", "Quick Links", "Attach", "Talk to text"];
  expect(back.getByRole("textbox", { name: "Reply" })).toHaveValue("Half a reply");
  for (const name of names) expect(back.queryByRole("button", { name })).not.toBeInTheDocument();
  fireEvent.focus(back.getByRole("textbox", { name: "Reply" }));
  for (const name of names) expect(back.getByRole("button", { name })).toBeInTheDocument();
});

it("names the address an email goes to while it waits, not the service that relayed it", async () => {
  a.reply_to = "customer@example.invalid";
  try {
    await openEmail(390);
    fireEvent.click(screen.getByRole("button", { name: "Reply", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByText("Sending to customer@example.invalid")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  } finally { delete a.reply_to; }
});
