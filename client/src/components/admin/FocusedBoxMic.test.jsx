// @vitest-environment jsdom
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FocusedBoxMic from "./FocusedBoxMic";
import { Dialog } from "../ui/Dialog";
import { SearchInput } from "../ui/SearchInput";
import { InlineSearchInput } from "../InlineSearchInput";
import useDictationPending from "../../hooks/dictationPending";
import { forgetServerDictation } from "../../hooks/serverDictation";
import { IntelligenceBarPageDataProvider, usePublishIntelligenceBarPageData } from "../../hooks/useIntelligenceBarPageData";

// One Waves mic on every staff text box with none of its own (GATE_SERVER_DICTATION).
// The recorder and the server are faked; the box, the focus handling
// and the insertion are real.

class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, opts) { this.mimeType = opts?.mimeType || ""; this.state = "inactive"; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["pcm"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

// The live-words preview comes from the hook (GATE_DICTATION_LIVE_WORDS); a test sets it here.
const live = vi.hoisted(() => ({ text: "" }));
vi.mock("../../hooks/useSpeechDictation", async (importOriginal) => {
  const real = (await importOriginal()).default;
  return { default: (...args) => { const r = real(...args); return live.text ? { ...r, liveText: live.text } : r; } };
});

const CUSTOMER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VISIT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MIC = /Dictate into this box/;
let clipRequests;
let resolveClip;
let rejectClip;

function stubServer(availability) {
  vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
    if (String(url).includes("/availability")) return { ok: true, json: async () => availability };
    clipRequests.push(String(url));
    return new Promise((r, reject) => { resolveClip = r; rejectClip = reject; });
  }));
}

function Page({ children }) {
  usePublishIntelligenceBarPageData({ customer_id: CUSTOMER, appointment_id: VISIT });
  return children;
}

function Controlled({ onChange }) {
  const [value, setValue] = useState("Hello");
  return <textarea aria-label="notes" value={value} onChange={(e) => { onChange(e.target.value); setValue(e.target.value); }} />;
}

function Send() {
  const pending = useDictationPending();
  return <button type="button" disabled={pending}>Send</button>;
}

async function mount(children) {
  render(
    <IntelligenceBarPageDataProvider>
      <Page>{children}</Page>
      <FocusedBoxMic />
      <Send />
    </IntelligenceBarPageDataProvider>,
  );
  await act(async () => {});
}

const focusBox = (label = "notes") => act(() => { screen.getByLabelText(label).focus(); });

beforeEach(() => {
  live.text = "";
  forgetServerDictation();
  clipRequests = [];
  localStorage.setItem("waves_admin_token", "staff-jwt");
  window.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
  });
  vi.stubGlobal("alert", vi.fn());
  // jsdom has no layout: give every textarea and text input a real-looking box.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
    if (this.tagName === "TEXTAREA") {
      return { top: 100, left: 40, right: 440, bottom: 220, width: 400, height: 120, x: 40, y: 100, toJSON() {} };
    }
    if (this.tagName === "INPUT") {
      return { top: 100, left: 40, right: 300, bottom: 138, width: 260, height: 38, x: 40, y: 100, toJSON() {} };
    }
    return { top: 100, left: 40, right: 40, bottom: 100, width: 0, height: 0, x: 40, y: 100, toJSON() {} };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete window.MediaRecorder;
});

describe("FocusedBoxMic", () => {
  it("draws nothing when server dictation is off", async () => {
    stubServer({ available: false });
    await mount(<textarea aria-label="notes" />);
    await focusBox();
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it("shows the mic on the focused eligible box and hides it when focus leaves", async () => {
    stubServer({ available: true });
    await mount(<><textarea aria-label="notes" /><button type="button">Other</button></>);
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
    await focusBox();
    const mic = await screen.findByRole("button", { name: MIC });
    expect(mic).toBeInTheDocument();
    expect(mic).toHaveClass("ui-mic");
    expect(mic.style.getPropertyValue("--mic-size")).toBe("40px");
    expect(mic).toHaveAttribute("aria-pressed", "false");
    expect(mic.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    await act(async () => { screen.getByLabelText("notes").blur(); });
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it.each([
    ["disabled", { disabled: true }],
    ["read-only", { readOnly: true }],
    ["own mic", { "data-own-mic": "true" }],
    ["no dictation", { "data-no-dictation": "true" }],
  ])("never shows on a %s box", async (_name, props) => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" {...props} />);
    await focusBox();
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it("shows on a wide single-line text input, never on password/email/number inputs", async () => {
    stubServer({ available: true });
    await mount(
      <>
        <input type="text" aria-label="subject" />
        <input type="password" aria-label="secret" />
        <input type="email" aria-label="email" />
      </>,
    );
    await act(async () => { screen.getByLabelText("subject").focus(); });
    expect(await screen.findByRole("button", { name: MIC })).toBeInTheDocument();
    await act(async () => { screen.getByLabelText("secret").focus(); });
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
    await act(async () => { screen.getByLabelText("email").focus(); });
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it("sits inside a search bar even with room beside it, and beside other one-line boxes", async () => {
    stubServer({ available: true });
    await mount(
      <>
        <SearchInput aria-label="shared search" value="" onChange={() => {}} />
        <InlineSearchInput aria-label="legacy search" defaultValue="" />
        <input type="text" aria-label="subject" />
      </>,
    );
    // The mic draws where its style says: report that back, so no dialog shift is applied.
    const faked = Element.prototype.getBoundingClientRect.getMockImplementation();
    Element.prototype.getBoundingClientRect.mockImplementation(function rect() {
      if (this.tagName !== "BUTTON") return faked.call(this);
      const [left, top] = [parseFloat(this.style.left), parseFloat(this.style.top)];
      return { top, left, right: left + 28, bottom: top + 28, width: 28, height: 28, x: left, y: top, toJSON() {} };
    });
    const right = async (label) => {
      await focusBox(label);
      const mic = await screen.findByRole("button", { name: MIC });
      return parseFloat(mic.style.left) + 28;
    };
    // The mic is placed inside the box's own area, where the faked input spans 0 to 260.
    expect(await right("shared search")).toBeLessThan(260);
    expect(await right("legacy search")).toBeLessThan(260);
    expect(await right("subject")).toBeGreaterThan(260);
  });

  // Owner 2026-12-22: "I see the microphone, it kind of jumps." A mic pinned to the window hops while a phone scrolls.
  it("scrolls with its box: placed in the box's own area, not pinned to the window", async () => {
    stubServer({ available: true });
    await mount(<div data-testid="area"><textarea aria-label="notes" /><button type="button">Other</button></div>);
    await focusBox();
    const mic = await screen.findByRole("button", { name: MIC });
    expect(mic).toHaveClass("absolute");
    expect(mic).not.toHaveClass("fixed");
    const area = screen.getByTestId("area");
    expect(area).toHaveAttribute("data-box-area", "true");
    expect(area).toContainElement(mic);
    await act(async () => { fireEvent.click(mic); });
    const bar = (await screen.findByRole("button", { name: "Finish dictation" })).closest(".absolute, .fixed");
    expect(bar).toHaveClass("absolute");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" })); });
    await act(async () => { screen.getByLabelText("notes").blur(); });
    expect(area).not.toHaveAttribute("data-box-area");
  });

  it("sits inside a search bar even with free space beside it, unlike a plain input", async () => {
    stubServer({ available: true });
    await mount(<><input type="search" aria-label="find" /><input type="text" aria-label="subject" /></>);
    // Both boxes have the same mocked rectangle, so only the box type moves the mic.
    const micLeft = async (label) => {
      await act(async () => { screen.getByLabelText(label).focus(); });
      const left = parseFloat((await screen.findByRole("button", { name: MIC })).style.left);
      await act(async () => { screen.getByLabelText(label).blur(); });
      return left;
    };
    const inside = await micLeft("find");
    expect(await micLeft("subject")).toBeGreaterThan(inside + 28);
  });

  it("keeps focus in the box on press, and puts the words at the caret of a controlled box", async () => {
    stubServer({ available: true });
    const onChange = vi.fn();
    await mount(<Controlled onChange={onChange} />);
    const box = screen.getByLabelText("notes");
    const onDictated = vi.fn((event) => event.target.value);
    box.parentElement.addEventListener("waves:dictated", onDictated);
    await focusBox();
    box.setSelectionRange(5, 5);
    const mic = await screen.findByRole("button", { name: MIC });
    expect(fireEvent.mouseDown(mic)).toBe(false); // default prevented: the box keeps focus
    expect(document.activeElement).toBe(box);

    await act(async () => { fireEvent.click(mic); });
    const stop = await screen.findByRole("button", { name: "Finish dictation" });
    expect(screen.getByText("Send")).toBeDisabled();
    // Focus moves away mid-recording: the mic stays pinned for the stop tap.
    await act(async () => { box.blur(); });
    expect(screen.getByRole("button", { name: "Finish dictation" })).toBeInTheDocument();
    await act(async () => { fireEvent.click(stop); });
    await waitFor(() => expect(screen.getByTestId("dictation-uploading-status")).toHaveTextContent("Writing your words…"));
    expect(clipRequests[0]).toContain(`customer_id=${CUSTOMER}`);
    expect(clipRequests[0]).toContain(`service_id=${VISIT}`);

    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "world" }) }); });
    await waitFor(() => expect(box).toHaveValue("Hello world"));
    expect(onChange).toHaveBeenCalledWith("Hello world");
    expect(onDictated).toHaveBeenCalledOnce();
    expect(onDictated).toHaveReturnedWith("Hello world");
    await waitFor(() => expect(screen.getByText("Send")).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Finish dictation/ })).toBeNull();
    expect(screen.queryByTestId("dictation-uploading-status")).toBeNull();
  });

  it("drops the words and says so when the box left the page", async () => {
    stubServer({ available: true });
    function Host() {
      const [open, setOpen] = useState(true);
      return <>{open && <textarea aria-label="notes" defaultValue="Hello" />}<button type="button" onClick={() => setOpen(false)}>Close</button></>;
    }
    await mount(<Host />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    const stop = await screen.findByRole("button", { name: "Finish dictation" });
    await act(async () => { fireEvent.click(stop); });
    await waitFor(() => expect(screen.getByTestId("dictation-uploading-status")).toHaveTextContent("Writing your words…"));
    await act(async () => { fireEvent.click(screen.getByText("Close")); });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "lost words" }) }); });
    expect(await screen.findByRole("status")).toHaveTextContent(/closed before the words came back/);
    expect(screen.queryByLabelText("notes")).toBeNull();
    expect(document.body.textContent).not.toContain("lost words");
  });

  it("shows an inline Not transcribed retry bar on dropped clips without blocking confirm/alert and resends on Try again", async () => {
    stubServer({ available: true });
    const confirm = vi.fn(() => true);
    const alertSpy = vi.fn();
    vi.stubGlobal("confirm", confirm);
    vi.stubGlobal("alert", alertSpy);
    await mount(<textarea aria-label="notes" defaultValue="" />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    const stop = await screen.findByRole("button", { name: "Finish dictation" });
    await act(async () => { fireEvent.click(stop); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    await act(async () => { rejectClip(new TypeError("Load failed")); });
    const retryBar = await screen.findByTestId("focused-mic-retry-bar");
    expect(retryBar).toHaveTextContent(/Not transcribed/);
    expect(confirm).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(2));
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "Resent note" }) }); });
    await waitFor(() => expect(screen.getByLabelText("notes")).toHaveValue("Resent note"));
  });

  it("holds transcription behind an Insert recording bar when the box was edited during upload, and supports 1-tap Tidy + Use raw", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/availability")) return { ok: true, json: async () => ({ available: true, tidyAvailable: true }) };
      if (String(url).includes("/tidy")) return { ok: true, json: async () => ({ text: "Dictated tail.", cleaned: true }) };
      clipRequests.push(String(url));
      return new Promise((r, reject) => { resolveClip = r; rejectClip = reject; });
    }));
    await mount(<textarea aria-label="notes" defaultValue="Start" />);
    const box = screen.getByLabelText("notes");
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    fireEvent.change(box, { target: { value: "Start plus newer edit" } });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "um dictated tail" }) }); });
    expect(await screen.findByTestId("focused-mic-pending-insert-bar")).toHaveTextContent(/Box edited while transcribing/);
    expect(box).toHaveValue("Start plus newer edit");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Insert recording" })); });
    expect(box).toHaveValue("Start plus newer edit um dictated tail");
    await act(async () => { fireEvent.click(await screen.findByTestId("focused-mic-tidy")); });
    await waitFor(() => expect(box).toHaveValue("Start plus newer edit Dictated tail."));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Use raw" })); });
    expect(box).toHaveValue("Start plus newer edit um dictated tail");
  });

  it("never replaces a search edited during upload with a spoken request", async () => {
    stubServer({ available: true });
    await mount(<input type="search" aria-label="find" defaultValue="Smith" />);
    const box = screen.getByLabelText("find");
    await focusBox("find");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    fireEvent.change(box, { target: { value: "Smith Venice" } });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "Show me all the Bronze customers" }) }); });
    expect(await screen.findByTestId("focused-mic-pending-insert-bar")).toBeInTheDocument();
    expect(box).toHaveValue("Smith Venice");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Insert recording" })); });
    expect(box).toHaveValue("Smith Venice Bronze");
  });

  it("passes channel=sms, data-dictation-customer-id, and data-dictation-phone for quick SMS inputs", async () => {
    const headersSeen = [];
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      if (String(url).includes("/availability")) return { ok: true, json: async () => ({ available: true }) };
      clipRequests.push(String(url));
      headersSeen.push(opts?.headers || {});
      return new Promise((r, reject) => { resolveClip = r; rejectClip = reject; });
    }));
    await mount(<textarea aria-label="quick sms" data-dictation-channel="sms" data-dictation-customer-id="11111111-1111-4111-8111-111111111111" data-dictation-phone="+19415550123" defaultValue="" />);
    await focusBox("quick sms");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    expect(clipRequests[0]).toContain("customer_id=11111111-1111-4111-8111-111111111111");
    expect(clipRequests[0]).toContain("channel=sms");
    expect(headersSeen[0]["X-Dictation-Phone"]).toBe("+19415550123");
  });

  it("targets a newly focused field after a failed clip, keeps 404 failure visible, and preserves original field context for Tidy", async () => {
    const tidyUrls = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/availability")) return { ok: true, json: async () => ({ available: true, tidyAvailable: true }) };
      if (String(url).includes("/tidy")) {
        tidyUrls.push(String(url));
        return { ok: true, json: async () => ({ text: "Clean field two.", cleaned: true }) };
      }
      clipRequests.push(String(url));
      return new Promise((r, reject) => { resolveClip = r; rejectClip = reject; });
    }));
    await mount(
      <div>
        <textarea aria-label="field one" data-dictation-customer-id="11111111-1111-4111-8111-111111111111" defaultValue="" />
        <textarea aria-label="field two" data-dictation-customer-id="22222222-2222-4222-8222-222222222222" defaultValue="" />
      </div>,
    );
    await focusBox("field one");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    await act(async () => { rejectClip(new TypeError("Load failed")); });
    expect(await screen.findByTestId("focused-mic-retry-bar")).toBeInTheDocument();

    // Switching to field two and starting a new recording targets field two (not field one).
    await focusBox("field two");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(2));
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "um clean field two" }) }); });
    await waitFor(() => expect(screen.getByLabelText("field two")).toHaveValue("um clean field two"));
    expect(screen.getByLabelText("field one")).toHaveValue("");

    // Focus back to field one before tapping Tidy: Tidy must still use field two's customer context.
    await focusBox("field one");
    await act(async () => { fireEvent.click(await screen.findByTestId("focused-mic-tidy")); });
    await waitFor(() => expect(screen.getByLabelText("field two")).toHaveValue("Clean field two."));
    expect(tidyUrls[0]).toContain("customer_id=22222222-2222-4222-8222-222222222222");
  });

  it("preserves channel=search for the SMS inbox search input", async () => {
    stubServer({ available: true });
    await mount(<input aria-label="sms search" placeholder="Search all SMS by name, phone, or message text…" defaultValue="" />);
    await focusBox("sms search");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests).toHaveLength(1));
    expect(clipRequests[0]).toContain("channel=search");
  });

  it("sends a legacy search box as a search whatever its label says, so the closing period is dropped", async () => {
    stubServer({ available: true });
    await mount(<InlineSearchInput aria-label="Neighborhoods" defaultValue="" />);
    await focusBox("Neighborhoods");
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(clipRequests[0]).toContain("channel=search"));
  });

  it("shows timer, level meter, and Cancel button while recording; Cancel and Escape discard without uploading", async () => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" defaultValue="Keep me" />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    expect(await screen.findByTestId("dictation-recording-status")).toHaveTextContent("0:00");
    const meter = screen.getByTestId("dictation-mic-level");
    expect(meter).toBeInTheDocument();
    expect(meter.querySelectorAll(".ui-talk-bar__bar").length).toBeGreaterThan(10);
    expect(meter.innerHTML).not.toContain("bg-zinc-900");
    expect(meter.innerHTML).not.toContain("bg-red-500");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" })); });
    expect(clipRequests).toHaveLength(0);
    expect(screen.getByLabelText("notes")).toHaveValue("Keep me");
    expect(screen.queryByRole("button", { name: "Finish dictation" })).toBeNull();

    // Option+Shift+D toggles recording on; Escape cancels without uploading.
    await act(async () => { fireEvent.keyDown(document, { altKey: true, shiftKey: true, code: "KeyD", key: "Î" }); });
    expect(await screen.findByRole("button", { name: "Finish dictation" })).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(window, { key: "Escape" }); });
    expect(clipRequests).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Finish dictation" })).toBeNull();
  });

  it("Escape cancels an active recording inside a real Dialog without closing the dialog", async () => {
    stubServer({ available: true });
    const onClose = vi.fn();
    await mount(
      <Dialog open onClose={onClose} title="Edit note">
        <textarea aria-label="notes" defaultValue="Draft" />
      </Dialog>,
    );
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    expect(await screen.findByRole("button", { name: "Finish dictation" })).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(screen.getByLabelText("notes"), { key: "Escape" }); });
    expect(onClose).not.toHaveBeenCalled();
    expect(clipRequests).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Finish dictation" })).toBeNull();
  });

  it("holds a Send button in the box's own dialog until the words land, but not Cancel", async () => {
    stubServer({ available: true });
    const send = vi.fn();
    const cancel = vi.fn();
    await mount(
      <div role="dialog" aria-label="Follow up">
        <textarea aria-label="notes" defaultValue="Hello" onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); }} />
        <button type="button" onClick={send}>Send follow-up</button>
        <button type="button" onClick={cancel}>Cancel</button>
        <button type="button" onClick={send}>Save and close</button>
      </div>,
    );
    await focusBox();
    screen.getByLabelText("notes").setSelectionRange(5, 5);
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(screen.getByTestId("dictation-uploading-status")).toHaveTextContent("Writing your words…"));

    await act(async () => { fireEvent.click(screen.getByText("Send follow-up")); });
    await act(async () => { fireEvent.click(screen.getByText("Save and close")); });
    expect(send).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(screen.getByLabelText("notes"), { key: "Enter", metaKey: true }); });
    expect(send).not.toHaveBeenCalled();
    expect(await screen.findByRole("status")).toHaveTextContent(/wait for the words/);
    // Enter on a focused Cancel button is a click for the browser; the key guard leaves it alone.
    expect(fireEvent.keyDown(screen.getByText("Cancel"), { key: "Enter" })).toBe(true);
    await act(async () => { fireEvent.click(screen.getByText("Cancel")); });
    expect(cancel).toHaveBeenCalledTimes(1);

    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "world" }) }); });
    await waitFor(() => expect(screen.getByLabelText("notes")).toHaveValue("Hello world"));
    await act(async () => { fireEvent.click(screen.getByText("Send follow-up")); });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("draws the mic inside the box's own dialog, so a focus trap and aria-hidden background include it", async () => {
    stubServer({ available: true });
    await mount(<div role="dialog" aria-label="Edit"><textarea aria-label="notes" /></div>);
    await focusBox();
    const mic = await screen.findByRole("button", { name: MIC });
    expect(screen.getByRole("dialog")).toContainElement(mic);
  });

  it("turning server dictation off reaches an open session when the page comes back to the front", async () => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" />);
    await focusBox();
    expect(await screen.findByRole("button", { name: MIC })).toBeInTheDocument();
    await act(async () => { screen.getByLabelText("notes").blur(); });

    stubServer({ available: false });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 1000);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await focusBox();
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it("holds Save in an editor portaled straight to body (no dialog role, no form)", async () => {
    stubServer({ available: true });
    const save = vi.fn();
    // #admin-main exists but does not contain the editor, like the Dispatch visit editor.
    document.body.insertAdjacentHTML("beforeend", '<main id="admin-main"></main>');
    await mount(
      <>
        <textarea aria-label="notes" defaultValue="Hello" />
        <button type="button" onClick={save}>Save</button>
      </>,
    );
    await focusBox();
    screen.getByLabelText("notes").setSelectionRange(5, 5);
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await waitFor(() => expect(screen.getByTestId("dictation-uploading-status")).toHaveTextContent("Writing your words…"));
    await act(async () => { fireEvent.click(screen.getByText("Save")); });
    expect(save).not.toHaveBeenCalled();
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "world" }) }); });
    await waitFor(() => expect(screen.getByLabelText("notes")).toHaveValue("Hello world"));
    await act(async () => { fireEvent.click(screen.getByText("Save")); });
    expect(save).toHaveBeenCalledTimes(1);
    document.getElementById("admin-main")?.remove();
  });

  it("draws the mic inside the panel a modal traps (ui/Dialog), not its outer wrapper", async () => {
    stubServer({ available: true });
    await mount(
      <div role="dialog" aria-modal="true">
        <div className="backdrop" />
        <div data-modal-panel="true" tabIndex={-1}><textarea aria-label="notes" /></div>
      </div>,
    );
    await focusBox();
    const mic = await screen.findByRole("button", { name: MIC });
    expect(mic.closest("[data-modal-panel]")).toBe(document.querySelector("[data-modal-panel]"));
  });

  it("box removed while RECORDING: the clip is abandoned (nothing uploaded), the hold is released and the notice shows", async () => {
    stubServer({ available: true });
    const send = vi.fn();
    let closeBox;
    function Host() {
      const [open, setOpen] = useState(true);
      closeBox = () => setOpen(false);
      return (
        <div role="dialog" aria-label="Edit">
          {open && <textarea aria-label="notes" defaultValue="Hello" />}
          <button type="button" onClick={send}>Send message</button>
        </div>
      );
    }
    await mount(<Host />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await screen.findByRole("button", { name: "Finish dictation" });
    await act(async () => { closeBox(); });
    expect(await screen.findByRole("status")).toHaveTextContent(/closed before the words came back/);
    expect(screen.queryByRole("button", { name: /Finish dictation/ })).toBeNull();
    expect(screen.queryByTestId("dictation-uploading-status")).toBeNull();
    expect(clipRequests).toHaveLength(0);
    // The hold is gone: Send in the same dialog works at once.
    await act(async () => { fireEvent.click(screen.getByText("Send message")); });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows the live-words bubble beside the mic while recording, and none without liveText", async () => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await screen.findByRole("button", { name: "Finish dictation" });
    expect(screen.queryByTestId("dictation-live-words")).toBeNull();
    live.text = "gate is on the left";
    await act(async () => { screen.getByLabelText("notes").dispatchEvent(new Event("input", { bubbles: true })); });
    // Re-render with the preview: any state change in the component does it.
    await act(async () => { screen.getByLabelText("notes").blur(); });
    expect(await screen.findByTestId("dictation-live-words")).toHaveTextContent("gate is on the left");
  });

  const anchorCount = () => document.querySelectorAll("[data-focused-box-mic-anchor]").length;

  it("keyboard: in a ui/Dialog the mic is the next Tab stop after its box, Shift+Tab returns, Tab goes on", async () => {
    stubServer({ available: true });
    await mount(
      <Dialog open onClose={() => {}} aria-label="Cancel plan">
        <button type="button">First</button>
        <textarea aria-label="notes" />
        <button type="button">Last</button>
      </Dialog>,
    );
    const box = screen.getByLabelText("notes");
    await focusBox();
    const mic = await screen.findByRole("button", { name: MIC });
    expect(box.nextElementSibling).toBe(mic.parentElement); // right after the box, in DOM order
    expect(mic.parentElement.style.display).toBe("contents");

    await act(async () => { fireEvent.keyDown(box, { key: "Tab" }); });
    expect(document.activeElement).toBe(mic);
    // Focus moving from the box to the mic keeps the box (and the mic).
    expect(screen.getByRole("button", { name: MIC })).toBe(mic);

    await act(async () => { fireEvent.keyDown(mic, { key: "Tab", shiftKey: true }); });
    expect(document.activeElement).toBe(box);

    await act(async () => { fireEvent.keyDown(box, { key: "Tab" }); });
    expect(document.activeElement).toBe(mic);
    await act(async () => { fireEvent.keyDown(mic, { key: "Tab" }); });
    expect(document.activeElement).toBe(screen.getByText("Last"));
    // Focus left the box and the mic: both are gone, no stray stop is left.
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
    expect(anchorCount()).toBe(0);
  });

  it("leaves no container behind after focus moves to a non-box element, or after the box is removed", async () => {
    stubServer({ available: true });
    let closeBox;
    function Host() {
      const [open, setOpen] = useState(true);
      closeBox = () => setOpen(false);
      return <>{open && <textarea aria-label="notes" />}<button type="button">Elsewhere</button></>;
    }
    await mount(<Host />);
    await focusBox();
    await screen.findByRole("button", { name: MIC });
    expect(anchorCount()).toBe(1);
    await act(async () => { screen.getByText("Elsewhere").focus(); });
    expect(anchorCount()).toBe(0);
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();

    await focusBox();
    await screen.findByRole("button", { name: MIC });
    expect(anchorCount()).toBe(1);
    await act(async () => { closeBox(); });
    await waitFor(() => expect(anchorCount()).toBe(0));
    expect(screen.queryByRole("button", { name: MIC })).toBeNull();
  });

  it("clears Undo once the user edits the field manually so Undo never erases manual changes", async () => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" defaultValue="Hello" />);
    const box = screen.getByLabelText("notes");
    await focusBox();
    box.setSelectionRange(5, 5);
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    const stop = await screen.findByRole("button", { name: "Finish dictation" });
    await act(async () => { fireEvent.click(stop); });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "world" }) }); });
    await waitFor(() => expect(box).toHaveValue("Hello world"));
    const undoToast = await screen.findByTestId("focused-mic-undo");
    expect(undoToast.style.bottom).toBe("var(--admin-float-bottom, 16px)");

    // Subsequent manual edit dismisses Undo instead of leaving a destructive full-value restore.
    await act(async () => {
      box.value = "Hello world — manually edited";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitFor(() => expect(screen.queryByTestId("focused-mic-undo")).toBeNull());
    expect(box).toHaveValue("Hello world — manually edited");
  });

  it("sits the Undo card just above the box, clear of the dictated words, when there is room", async () => {
    stubServer({ available: true });
    Element.prototype.getBoundingClientRect.mockImplementation(function rect() {
      return this.tagName === "TEXTAREA"
        ? { top: 400, left: 12, right: 378, bottom: 500, width: 366, height: 100, x: 12, y: 400, toJSON() {} }
        : { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} };
    });
    await mount(<textarea aria-label="notes" defaultValue="" />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "running late" }) }); });
    const card = await screen.findByTestId("focused-mic-undo");
    expect(card.style.top).toBe("394px");
    expect(card.style.left).toBe("12px");
    expect(card.style.width).toBe("366px");
    expect(card.style.transform).toBe("translateY(-100%)");
    expect(card.style.bottom).toBe("");
  });

  it("floats the Undo card at the bottom when the iOS keyboard panned the page and left no visible room above the box", async () => {
    stubServer({ available: true });
    vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), { offsetTop: 340, height: 400 }));
    Element.prototype.getBoundingClientRect.mockImplementation(function rect() {
      return this.tagName === "TEXTAREA"
        ? { top: 400, left: 12, right: 378, bottom: 500, width: 366, height: 100, x: 12, y: 400, toJSON() {} }
        : { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} };
    });
    await mount(<textarea aria-label="notes" defaultValue="" />);
    await focusBox();
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Finish dictation" })); });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "running late" }) }); });
    const card = await screen.findByTestId("focused-mic-undo");
    expect(card.style.top).toBe("");
    expect(card.style.bottom).toBe("var(--admin-float-bottom, 16px)");
  });

  it("restores pre-dictation text when Undo is tapped before any manual edit", async () => {
    stubServer({ available: true });
    await mount(<textarea aria-label="notes" defaultValue="Hello" />);
    const box = screen.getByLabelText("notes");
    await focusBox();
    box.setSelectionRange(5, 5);
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: MIC })); });
    const stop = await screen.findByRole("button", { name: "Finish dictation" });
    await act(async () => { fireEvent.click(stop); });
    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "world" }) }); });
    await waitFor(() => expect(box).toHaveValue("Hello world"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Undo" })); });
    expect(box).toHaveValue("Hello");
    expect(screen.queryByTestId("focused-mic-undo")).toBeNull();
  });
});
