// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import AdminMicTestPage from "./AdminMicTestPage";

const mockHookState = {
  lastOptions: null,
  listening: false,
  starting: false,
  uploading: false,
  supported: true,
  elapsedSeconds: 0,
  audioLevel: 0,
  failedClip: null,
  toggle: vi.fn(),
};

vi.mock("../../hooks/useSpeechDictation", () => ({
  default: (_cb, options) => {
    mockHookState.lastOptions = options;
    return mockHookState;
  },
}));

vi.mock("../../lib/adminAuth", () => ({
  getAdminAuthToken: () => "admin-jwt-test",
}));

const SAMPLE_LINES = Array.from({ length: 25 }, (_, i) => ({
  n: i + 1,
  set: i < 15 ? "core" : "owner",
  channel: i % 2 === 0 ? "note" : "text",
  say: `Test script line ${i + 1} with Taurus SC.`,
}));

function renderAtMicTest(role = "admin") {
  function Shell() {
    return <Outlet context={{ user: { role } }} />;
  }
  return render(
    <MemoryRouter initialEntries={["/admin/mic-test"]}>
      <Routes>
        <Route path="/admin" element={<Shell />}>
          <Route path="mic-test" element={<AdminMicTestPage />} />
          <Route path="today" element={<div>Tech Today Redirect</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("AdminMicTestPage", () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    localStorage.clear();
    mockHookState.lastOptions = null;
    mockHookState.toggle.mockReset();
    global.fetch = vi.fn(async (url, opts = {}) => {
      if (String(url).endsWith("/admin/mic-test/lines")) {
        return { ok: true, json: async () => ({ lines: SAMPLE_LINES, storageConfigured: true }) };
      }
      if (String(url).endsWith("/admin/mic-test/sessions") && opts.method === "POST") {
        return { ok: true, json: async () => ({ sessionId: "11111111-2222-3333-4444-555555555555" }) };
      }
      if (String(url).includes("/clips") && opts.method === "POST") {
        return {
          ok: true,
          json: async () => ({
            clip: {
              sessionId: "11111111-2222-3333-4444-555555555555",
              speaker: "owner",
              pass: "filters_off",
              lineNumber: 1,
              captureMeta: { sampleRate: 48000, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ clips: [], deleted: 1 }) };
    });
  });

  it("redirects technicians away from /admin/mic-test", () => {
    renderAtMicTest("technician");
    expect(screen.getByText("Tech Today Redirect")).toBeTruthy();
  });

  it("loads 25 lines for Adam, switches to Matt (15) and Pass 2 (filters off), and saves clips with telemetry headers", async () => {
    renderAtMicTest("admin");
    await waitFor(() => expect(screen.getByTestId("mic-test-prompt").textContent).toContain("Test script line 1"));
    expect(screen.getByText("Line 1 of 25")).toBeTruthy();
    // Filters on is explicit: omitting constraints would record browser defaults, not the filtered pass
    expect(mockHookState.lastOptions.audioConstraints).toEqual({
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });

    // Switch speaker to Matt (15 core lines)
    fireEvent.click(screen.getByText("Matt (15)"));
    expect(screen.getByText("Line 1 of 15")).toBeTruthy();
    fireEvent.click(screen.getByText("Adam (25)"));

    // Switch pass to Filters off -> passes explicit false constraints to useSpeechDictation
    fireEvent.click(screen.getByText("Filters off"));
    expect(mockHookState.lastOptions.audioConstraints).toEqual({
      channelCount: 1,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });

    // Simulate clipHandler completion -> POSTs clip + telemetry headers
    const blob = new Blob(["audio"], { type: "audio/mp4" });
    await mockHookState.lastOptions.clipHandler(blob, 7.2, {
      sampleRate: 48000,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      audioRoute: "builtin",
    });

    await waitFor(() => expect(screen.getByTestId("mic-test-capture-meta").textContent).toContain("48 kHz"));
    const postCall = global.fetch.mock.calls.find(([u, o]) => String(u).includes("/clips") && o?.method === "POST");
    expect(postCall).toBeTruthy();
    expect(postCall[1].headers["X-Dictation-Audio-Ec"]).toBe("0");
    expect(postCall[1].headers["X-Dictation-Audio-Ns"]).toBe("0");
    expect(postCall[1].headers["X-Dictation-Audio-Agc"]).toBe("0");
  });

  it("preserves failed clip uploads for 1-tap retry and keeps session ID when delete fails", async () => {
    let failUpload = true;
    global.fetch = vi.fn(async (url, opts = {}) => {
      if (String(url).endsWith("/admin/mic-test/lines")) {
        return { ok: true, json: async () => ({ lines: SAMPLE_LINES, storageConfigured: true }) };
      }
      if (String(url).endsWith("/admin/mic-test/sessions") && opts.method === "POST") {
        return { ok: true, json: async () => ({ sessionId: "11111111-2222-3333-4444-555555555555" }) };
      }
      if (String(url).includes("/clips") && opts.method === "POST") {
        if (failUpload) throw new Error("offline");
        return { ok: true, json: async () => ({ clip: { sessionId: "11111111-2222-3333-4444-555555555555", speaker: "owner", pass: "filters_on", lineNumber: 1 } }) };
      }
      if (String(url).includes("/sessions/11111111") && opts.method === "DELETE") {
        return { ok: false, status: 502, json: async () => ({ error: "Storage unavailable" }) };
      }
      return { ok: true, json: async () => ({ clips: [] }) };
    });

    renderAtMicTest("admin");
    await waitFor(() => expect(screen.getByTestId("mic-test-prompt")).toBeTruthy());

    await mockHookState.lastOptions.clipHandler(new Blob(["audio"], { type: "audio/webm" }), 5.1, null);
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());

    failUpload = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());

    // Clear saved clip prompts for confirmation before deleting.
    fireEvent.click(screen.getByRole("button", { name: /Clear saved clip/i }));
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/i });
    fireEvent.click(cancelBtn);
    expect(global.fetch.mock.calls.filter(([u, o]) => String(u).includes("/clips/") && o?.method === "DELETE")).toHaveLength(0);

    // Delete session fails -> old session ID stays, no second POST /sessions call.
    fireEvent.click(screen.getByRole("button", { name: /Delete session/i }));
    const confirmBtns = await screen.findAllByRole("button", { name: /^Delete session$/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);
    await waitFor(() => expect(screen.getByText(/Storage unavailable/)).toBeTruthy());
    expect(screen.getByTestId("mic-test-session-id").textContent).toBe("11111111-2222-3333-4444-555555555555");
    const sessionPosts = global.fetch.mock.calls.filter(([u, o]) => String(u).endsWith("/admin/mic-test/sessions") && o?.method === "POST");
    expect(sessionPosts).toHaveLength(1);
  });

  it("locks record, navigation, line selection, and session controls while a retry upload is in flight", async () => {
    let attempts = 0;
    let resolveRetry;
    global.fetch = vi.fn((url, opts = {}) => {
      if (String(url).endsWith("/admin/mic-test/lines")) {
        return Promise.resolve({ ok: true, json: async () => ({ lines: SAMPLE_LINES, storageConfigured: true }) });
      }
      if (String(url).endsWith("/admin/mic-test/sessions") && opts.method === "POST") {
        return Promise.resolve({ ok: true, json: async () => ({ sessionId: "11111111-2222-3333-4444-555555555555" }) });
      }
      if (String(url).includes("/clips") && opts.method === "POST") {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("offline"));
        return new Promise((resolve) => { resolveRetry = resolve; });
      }
      return Promise.resolve({ ok: true, json: async () => ({ clips: [] }) });
    });

    renderAtMicTest("admin");
    await waitFor(() => expect(screen.getByTestId("mic-test-prompt")).toBeTruthy());

    await mockHookState.lastOptions.clipHandler(new Blob(["audio"], { type: "audio/webm" }), 5.1, null);
    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(screen.getByTestId("mic-test-record-btn").disabled).toBe(true));
    expect(screen.getByRole("button", { name: /Next line/i }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: /New session/i }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: /Delete session/i }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Line 2" }).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    resolveRetry({
      ok: true,
      json: async () => ({ clip: { sessionId: "11111111-2222-3333-4444-555555555555", speaker: "owner", pass: "filters_on", lineNumber: 1 } }),
    });
    await waitFor(() => expect(screen.getByTestId("mic-test-record-btn").disabled).toBe(false));
    expect(screen.getByRole("button", { name: /Next line/i }).disabled).toBe(false);
    expect(screen.getByRole("button", { name: /New session/i }).disabled).toBe(false);
  });

  it("renders session actions in a single mobile swipe row, keeps failed uploads visible across line switches and new recordings, and clears deleted clips if replacement session creation fails", async () => {
    let sessionPosts = 0;
    let clipCalls = 0;
    global.fetch = vi.fn(async (url, opts = {}) => {
      if (String(url).endsWith("/admin/mic-test/lines")) {
        return { ok: true, json: async () => ({ lines: SAMPLE_LINES, storageConfigured: true }) };
      }
      if (String(url).endsWith("/admin/mic-test/sessions") && opts.method === "POST") {
        sessionPosts += 1;
        if (sessionPosts === 1) return { ok: true, json: async () => ({ sessionId: "11111111-2222-3333-4444-555555555555" }) };
        return { ok: false, status: 503, json: async () => ({ error: "Try later" }) };
      }
      if (String(url).includes("/clips") && opts.method === "POST") {
        clipCalls += 1;
        if (clipCalls === 1) throw new Error("offline");
        const lineNum = Number(opts.body.get("line_number"));
        return { ok: true, json: async () => ({ clip: { sessionId: "11111111-2222-3333-4444-555555555555", speaker: "owner", pass: "filters_on", lineNumber: lineNum } }) };
      }
      if (String(url).includes("/sessions/11111111") && opts.method === "DELETE") {
        return { ok: true, json: async () => ({ deleted: 1 }) };
      }
      return { ok: true, json: async () => ({ clips: [] }) };
    });

    renderAtMicTest("admin");
    await waitFor(() => expect(screen.getByTestId("mic-test-prompt")).toBeTruthy());

    // Session actions stay in one ActionSlider mobile swipe row.
    const actionGroup = screen.getByRole("group", { name: "Session actions" });
    expect(actionGroup.className).toContain("u-mobile-slider");

    // Line 1 fails to upload; switching to Line 2 and recording Line 2 keeps Line 1 retry visible.
    await mockHookState.lastOptions.clipHandler(new Blob(["a1"], { type: "audio/webm" }), 5.0, null);
    await waitFor(() => expect(screen.getByText(/Line 1 \(Filters on\)/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Line 2" }));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    await mockHookState.lastOptions.clipHandler(new Blob(["a2"], { type: "audio/webm" }), 5.0, null);
    await waitFor(() => expect(screen.getByText("1 / 25 saved")).toBeTruthy());
    expect(screen.getByText(/Line 1 \(Filters on\)/)).toBeTruthy();

    // Delete session succeeds, replacement POST fails -> saved clips and session ID are cleared immediately.
    fireEvent.click(screen.getByRole("button", { name: "Delete session" }));
    const confirmBtns = await screen.findAllByRole("button", { name: /^Delete session$/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);
    await waitFor(() => expect(screen.getByText(/Deleted old session, but could not start a new session/)).toBeTruthy());
    expect(screen.getByText("0 / 25 saved")).toBeTruthy();
    expect(screen.getByTestId("mic-test-record-btn").disabled).toBe(true);
  });

  it("blocks recording and avoids showing 0 saved when reopening a stored session fails to load clips, then recovers on retry", async () => {
    localStorage.setItem("waves_mic_test_session_id", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    let failLoad = true;
    global.fetch = vi.fn(async (url) => {
      if (String(url).endsWith("/admin/mic-test/lines")) {
        return { ok: true, json: async () => ({ lines: SAMPLE_LINES, storageConfigured: true }) };
      }
      if (String(url).includes("/admin/mic-test/sessions/aaaaaaaa")) {
        if (failLoad) return { ok: false, status: 503, json: async () => ({ error: "S3 unavailable" }) };
        return {
          ok: true,
          json: async () => ({
            clips: [{ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", speaker: "owner", pass: "filters_on", lineNumber: 1 }],
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    });

    renderAtMicTest("admin");
    await waitFor(() => expect(screen.getByText(/S3 unavailable/)).toBeTruthy());
    expect(screen.queryByText("0 / 25 saved")).toBeNull();
    expect(screen.getByText("Saved status unavailable")).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(screen.getByTestId("mic-test-record-btn").disabled).toBe(true);

    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("1 / 25 saved")).toBeTruthy());
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.getByTestId("mic-test-record-btn").disabled).toBe(false);
  });
});
