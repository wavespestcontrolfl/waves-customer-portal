// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EmailPage from "./EmailPage";
import { clearEmailDrafts } from "../../lib/emailDrafts";
import { setDictationPending } from "../../hooks/dictationPending";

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
  return screen.findByRole("dialog", { name: "Reply to Avery Sample" });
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
  fireEvent.click(dialog.getByRole("button", { name: "Send reply" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(await screen.findByText("Reply sent.")).toBeInTheDocument();
  expect(sends.map((sent) => sent.body)).toEqual(["Hi Avery, yes. See you tomorrow."]);
});

it("holds Send, Close, Discard and AI draft while spoken words are on their way", async () => {
  const dialog = within(await openReply());
  fireEvent.change(dialog.getByRole("textbox", { name: "Reply" }), { target: { value: "Typed first" } });
  act(() => setDictationPending("fixture", true));
  for (const name of ["Send reply", "Close reply", "Discard reply", "AI draft"]) expect(dialog.getByRole("button", { name })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  act(() => setDictationPending("fixture", false));
  expect(dialog.getByRole("button", { name: "Send reply" })).toBeEnabled();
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
  fireEvent.click(dialog.getByRole("button", { name: "Send reply" }));
  expect(await dialog.findByText(/Fixture refused/)).toBeInTheDocument();
  expect(dialog.getByRole("textbox", { name: "Reply" })).toHaveValue("Keep me");
});

it("shows the signature in a frame that cannot run scripts, and refresh reads Gmail again", async () => {
  const dialog = within(await openReply());
  const frame = await dialog.findByTitle("Signature preview");
  expect(frame.getAttribute("srcdoc")).toContain("Synthetic signature");
  expect(frame.getAttribute("sandbox")).toBe("allow-popups allow-popups-to-escape-sandbox");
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
  const mic = screen.getByRole("button", { name: "Talk to text" });
  act(() => setDictationPending("fixture", true));
  turnTo(390);
  expect(mic).toBeInTheDocument();
  act(() => { speak("Said while turning."); setDictationPending("fixture", false); });
  expect(mic).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Resume reply" }));
  expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("Said while turning.");
});

it("stays open after a send that left newer words behind", async () => {
  const dialog = within(await openReply());
  const box = dialog.getByRole("textbox", { name: "Reply" });
  fireEvent.change(box, { target: { value: "First" } });
  let accept;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { accept = () => resolve({ ok: true, status: 200, json: async () => ({ success: true, messageId: "fixture-sent" }) }); }));
  fireEvent.click(dialog.getByRole("button", { name: "Send reply" }));
  await waitFor(() => expect(accept).toBeTruthy());
  fireEvent.change(box, { target: { value: "First and more" } });
  await act(async () => accept());
  expect(await dialog.findByText(/Your newer edits are still here/)).toBeInTheDocument();
  expect(box).toHaveValue("First and more");
});
