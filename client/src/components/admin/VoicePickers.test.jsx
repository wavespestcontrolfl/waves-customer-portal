// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import useSpokenWhen from "../../hooks/useSpokenWhen";

let say;
const toggle = vi.fn();
const readSpokenWhen = vi.fn();
vi.mock("../../hooks/useSpeechDictation", () => ({
  default: (onTranscript) => {
    say = onTranscript;
    return { supported: true, mode: "upload", toggle, abandon: vi.fn(), starting: false, recording: false, uploading: false };
  },
}));
vi.mock("../../hooks/serverDictation", async (original) => ({ ...(await original()), readSpokenWhen: (...args) => readSpokenWhen(...args) }));

const { default: VoicePickers } = await import("./VoicePickers");

function Screen({ send }) {
  const [timing, setTiming] = useState("now");
  const [at, setAt] = useState("");
  const [day, setDay] = useState("");
  const [tier, setTier] = useState("");
  const voiceRef = useSpokenWhen((value) => { setTiming("custom"); setAt(value); return () => { setTiming(timing); setAt(at); }; });
  return (
    <div>
      <select aria-label="Send timing" data-voice-pick="when" ref={voiceRef} value={timing} onChange={(e) => setTiming(e.target.value)}>
        <option value="now" data-voice-words="now|right now">Immediately</option>
        <option value="tomorrow_8">Tomorrow at 8 AM</option>
        <option value="custom">Custom time…</option>
      </select>
      <input type="date" aria-label="Paid on" value={day} onChange={(e) => setDay(e.target.value)} />
      <input type="time" aria-label="Arrival" />
      <input type="datetime-local" aria-label="Send at" />
      <select aria-label="Plan" value={tier} onChange={(e) => setTier(e.target.value)}>
        {["", "Bronze", "Silver", "Gold", "Platinum", "One-Time"].map((name) => <option key={name} value={name}>{name || "Any"}</option>)}
      </select>
      <select aria-label="Short"><option>A</option><option>B</option></select>
      <button type="button" onClick={send}>Send</button>
      <output>{`${timing}|${at}|${day}|${tier}`}</output>
      <VoicePickers />
    </div>
  );
}

const state = () => document.querySelector("output").textContent;
const speak = async (box, words) => {
  fireEvent.click(await screen.findByRole("button", { name: `Say ${box}` }));
  await act(async () => { await say(words); });
};

beforeEach(() => {
  toggle.mockClear();
  readSpokenWhen.mockReset().mockResolvedValue({ values: [], missing: "time" });
  localStorage.setItem("waves_admin_token", "t");
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ top: 10, left: 10, right: 310, bottom: 54, width: 300, height: 44 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("puts a mic on long dropdowns and the marked one, not on date and time boxes or a short dropdown", async () => {
  render(<Screen />);
  await screen.findByRole("button", { name: "Say Send timing" });
  expect(screen.getAllByRole("button", { name: /^Say / }).map((mic) => mic.getAttribute("aria-label"))).toEqual(["Say Send timing", "Say Plan"]);
});

it("sets a spoken send time, never sends, and undoes it", async () => {
  const send = vi.fn();
  readSpokenWhen.mockResolvedValue({ values: ["2026-12-28T08:00"], missing: null });
  render(<Screen send={send} />);
  await speak("Send timing", "Send it Monday at 8 a.m.");
  expect(readSpokenWhen.mock.calls[0][1]).toMatchObject({ kind: "datetime", future: true });
  expect(state()).toBe("custom|2026-12-28T08:00||");
  expect(screen.getByText("Send timing: Mon, Dec 28, 2026, 8:00 AM")).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(state()).toBe("now|||");
});

it("send it immediately picks Immediately without sending", async () => {
  const send = vi.fn();
  render(<Screen send={send} />);
  fireEvent.change(screen.getByLabelText("Send timing"), { target: { value: "tomorrow_8" } });
  await speak("Send timing", "Hey, can you send this immediately?");
  expect(state()).toBe("now|||");
  expect(send).not.toHaveBeenCalled();
});

it("does not take a negated or vague send time", async () => {
  render(<Screen />);
  fireEvent.change(screen.getByLabelText("Send timing"), { target: { value: "tomorrow_8" } });
  await speak("Send timing", "don't send it immediately");
  expect(state()).toBe("tomorrow_8|||");
  expect(screen.getByText(/Say a clock time too/)).toBeTruthy();
});

it("offers two days as buttons and changes nothing until one is tapped", async () => {
  readSpokenWhen.mockResolvedValue({ values: ["2026-12-20T08:00", "2027-01-20T08:00"], missing: null });
  render(<Screen />);
  await speak("Send timing", "the 20th at 8 AM");
  expect(state()).toBe("now|||");
  fireEvent.click(screen.getByRole("button", { name: "Sun, Dec 20, 2026, 8:00 AM" }));
  expect(state()).toBe("custom|2026-12-20T08:00||");
});

it("asks before it changes an ordinary dropdown, which may save by itself", async () => {
  render(<Screen />);
  await speak("Plan", "show me the bronze ones");
  expect(state()).toBe("now|||");
  fireEvent.click(screen.getByRole("button", { name: "Bronze" }));
  await waitFor(() => expect(state()).toBe("now|||Bronze"));
});
