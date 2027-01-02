// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import LawnAssessmentCompletionBlock, { uploadOriginalPhotosInBackground } from "./LawnAssessmentCompletionBlock";
import { AUTO_COMPARE_DELAY_MS } from "./useAutoLawnComparison";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../lib/photo-exif", () => ({ extractPhotoExif: vi.fn(async () => null) }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn(async () => ({ ok: true })) }));

const ORIGINAL_FILE_READER = globalThis.FileReader;
const ORIGINAL_IMAGE = globalThis.Image;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = "data:image/jpeg;base64,cGhvdG8=";
      setTimeout(() => this.onload?.(), 0);
    }
  };
  globalThis.Image = class {
    set src(_) {
      this.naturalWidth = 800;
      this.naturalHeight = 600;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn() }));
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => "data:image/jpeg;base64,cGhvdG8=");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  globalThis.FileReader = ORIGINAL_FILE_READER;
  globalThis.Image = ORIGINAL_IMAGE;
  vi.useRealTimers();
});

const SERVICE = { id: "svc-auto-1", customerId: "cust-1" };
// Past the settle window the background read waits for.
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(AUTO_COMPARE_DELAY_MS + 50); });

describe("LawnAssessmentCompletionBlock automatic comparison", () => {
  it("starts the background read 2 seconds after the last photo", async () => {
    const reads = [];
    const request = vi.fn((path, opts) => {
      if (path.endsWith("/assess")) { reads.push(JSON.parse(opts.body)); return new Promise(() => {}); }
      return Promise.resolve({ shotListEnabled: true, lastVisit: null, assessment: null });
    });
    render(<LawnAssessmentCompletionBlock compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.queryByTestId("lawn-photo-mode-pending")).toBeNull());
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const wait = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const add = async (...names) => {
      fireEvent.change(screen.getByLabelText("Add turf photos"), {
        target: { files: names.map((name) => new File(["x"], name, { type: "image/jpeg" })) },
      });
      await wait(20);
    };

    await add("front.jpg", "close.jpg");
    await wait(1500);
    await add("late.jpg");
    await wait(1500);
    expect(reads).toHaveLength(0);
    await wait(600);
    expect(reads).toHaveLength(1);
    expect(reads[0].photos).toHaveLength(3);
  });

  it("reads the photos in the background once they settle, says nothing about it, and Confirm reuses that read", async () => {
    let resolveAssess;
    const assessCalls = [];
    const confirmCalls = [];
    const request = vi.fn((path, opts) => {
      if (path.endsWith("/assess")) {
        assessCalls.push(JSON.parse(opts.body));
        return new Promise((resolve) => { resolveAssess = resolve; });
      }
      if (path.endsWith("/confirm")) {
        confirmCalls.push(JSON.parse(opts.body));
        return Promise.resolve({
          confirmed: true,
          assessment: { id: "la-ai-1", confirmed_by_tech: true, turf_density: 92, weed_suppression: 78, color_health: 85, stress_damage: 80 },
        });
      }
      return Promise.resolve({
        shotListEnabled: true,
        lastVisit: { date: "2026-11-12", overall: 80, scores: { turf_density: 80, weed_suppression: 78, color_health: 85, stress_damage: 80 } },
        assessment: null,
      });
    });

    const ref = React.createRef();
    render(<LawnAssessmentCompletionBlock ref={ref} compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.queryByTestId("lawn-photo-mode-pending")).toBeNull());

    const input = screen.getByLabelText("Add turf photos");
    fireEvent.change(input, {
      target: {
        files: [
          new File(["f"], "front.jpg", { type: "image/jpeg" }),
          new File(["c"], "close.jpg", { type: "image/jpeg" }),
        ],
      },
    });
    await screen.findByLabelText("Slot for photo 2");

    await settle();
    expect(assessCalls).toHaveLength(1);
    expect(assessCalls[0].preSpray).toBe(true);
    expect(document.body.textContent).not.toMatch(/Comparing|Compare now|comparison/i);

    // Tech taps Confirm while background AI comparison is still in flight — reuses in-flight promise (no 2nd /assess).
    act(() => ref.current.confirm());
    resolveAssess({
      success: true,
      assessment: { id: "la-ai-1", turf_density: 81, weed_suppression: 78, color_health: 85, stress_damage: 80, observations: "Compared to 2026-11-12: Better — denser turf." },
      visitAssessment: {
        status: "complete",
        model: "gemini-4-neon",
        comparedToPriorDate: "2026-11-12",
        priorPhotosLightMatched: true,
        observations: "Compared to 2026-11-12: Better — denser turf.",
        aiScores: { turf_density: 81, weed_suppression: 78, color_health: 85, stress_damage: 80 },
        findings: [],
        severities: {},
      },
      preSprayPhotoBrief: {
        assessmentId: "la-ai-1",
        status: "complete",
        model: "gemini-4-neon",
        comparedToPriorDate: "2026-11-12",
        priorPhotosLightMatched: true,
        summary: "Compared to 2026-11-12: Better — denser turf.",
        findings: [],
        signals: [],
        handChecks: [],
      },
    });

    await screen.findByText("Photos confirmed");
    expect(assessCalls).toHaveLength(1);
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].assessmentId).toBe("la-ai-1");
    expect(confirmCalls[0]).not.toHaveProperty("adjustedScores");
    expect(document.body.textContent).not.toMatch(/Compared|AI brief|gemini/);
  });

  it("a newer photo set waits for the read before it, and a read that fails says nothing (Confirm reads the photos itself)", async () => {
    let resolveFirst;
    const assessCalls = [];
    const request = vi.fn((path, opts) => {
      if (path.endsWith("/assess")) {
        const body = JSON.parse(opts.body);
        assessCalls.push(body);
        if (assessCalls.length === 1) return new Promise((resolve) => { resolveFirst = resolve; });
        return Promise.resolve({ success: false, message: "Photos too blurry" });
      }
      return Promise.resolve({ shotListEnabled: true, assessment: null });
    });

    render(<LawnAssessmentCompletionBlock compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.queryByTestId("lawn-photo-mode-pending")).toBeNull());
    const input = screen.getByLabelText("Add turf photos");
    fireEvent.change(input, {
      target: {
        files: [
          new File(["f"], "front.jpg", { type: "image/jpeg" }),
          new File(["c"], "close.jpg", { type: "image/jpeg" }),
        ],
      },
    });
    await screen.findByLabelText("Slot for photo 2");
    await settle();
    expect(assessCalls).toHaveLength(1);

    // Add a 3rd photo while the 1st comparison is in flight and let the photos settle:
    // the 2nd /assess MUST wait until the 1st finishes (serialized, never racing).
    fireEvent.change(input, { target: { files: [new File(["t"], "trouble.jpg", { type: "image/jpeg" })] } });
    await screen.findByLabelText("Slot for photo 3");
    await settle();
    expect(assessCalls).toHaveLength(1);

    resolveFirst({ success: true, assessment: { id: "la-old" } });
    await waitFor(() => expect(assessCalls).toHaveLength(2));
    expect(assessCalls[1].photos).toHaveLength(3);

    expect(document.body.textContent).not.toMatch(/Retry AI|unavailable/);
  });

  it("Confirm tapped during the background read sends each full-size photo once, not twice", async () => {
    adminFetch.mockClear();
    let resolveAssess;
    const request = vi.fn((path) => {
      if (path.endsWith("/assess")) return new Promise((resolve) => { resolveAssess = resolve; });
      if (path.endsWith("/confirm")) return Promise.resolve({ confirmed: true, assessment: { id: "la-ai-2", confirmed_by_tech: true, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 } });
      return Promise.resolve({ shotListEnabled: true, assessment: null });
    });
    const ref = React.createRef();
    render(<LawnAssessmentCompletionBlock ref={ref} compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.queryByTestId("lawn-photo-mode-pending")).toBeNull());
    fireEvent.change(screen.getByLabelText("Add turf photos"), {
      target: { files: [new File(["f"], "front.jpg", { type: "image/jpeg" }), new File(["c"], "close.jpg", { type: "image/jpeg" })] },
    });
    await screen.findByLabelText("Slot for photo 2");
    await settle();

    // The background read and Confirm both hold the same reply.
    act(() => ref.current.confirm());
    resolveAssess({
      success: true,
      assessment: { id: "la-ai-2", turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 },
      photoIds: [{ id: "ph-1", index: 0 }, { id: "ph-2", index: 1 }],
    });
    await screen.findByText("Photos confirmed");
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    const originals = adminFetch.mock.calls.map(([url]) => url).filter((url) => url.endsWith("/original")).sort();
    expect(originals).toEqual(["/admin/lawn-assessment/photos/ph-1/original", "/admin/lawn-assessment/photos/ph-2/original"]);
  });

  it("a full-size photo whose send was refused is tried the next time, and one that went through is not sent again", async () => {
    adminFetch.mockClear();
    adminFetch.mockRejectedValueOnce(Object.assign(new Error("too large"), { status: 413 }));
    const photos = [{ rawFile: new File(["f"], "front.jpg", { type: "image/jpeg" }) }];
    const ids = [{ id: "ph-retry", index: 0 }];
    await uploadOriginalPhotosInBackground(ids, photos);
    await uploadOriginalPhotosInBackground(ids, photos);
    await uploadOriginalPhotosInBackground(ids, photos);
    expect(adminFetch).toHaveBeenCalledTimes(2);
  });
});
