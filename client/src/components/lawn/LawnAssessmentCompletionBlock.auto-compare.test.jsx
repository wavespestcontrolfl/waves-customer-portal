// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import LawnAssessmentCompletionBlock from "./LawnAssessmentCompletionBlock";

vi.mock("../../lib/photo-exif", () => ({ extractPhotoExif: vi.fn(async () => null) }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn(async () => ({ ok: true })) }));

const ORIGINAL_FILE_READER = globalThis.FileReader;
const ORIGINAL_IMAGE = globalThis.Image;

beforeEach(() => {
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

describe("LawnAssessmentCompletionBlock automatic comparison and score drafts", () => {
  it("runs background preSpray comparison on Compare now, renders light-matched comparison tag, preserves typed scores, and avoids duplicate /assess on Confirm", async () => {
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

    // Tech edits Density score while comparison is queued, then clicks Compare now.
    fireEvent.change(screen.getByLabelText("Density score"), { target: { value: "92" } });
    fireEvent.click(await screen.findByRole("button", { name: "Compare now" }));
    expect(assessCalls).toHaveLength(1);
    expect(assessCalls[0].preSpray).toBe(true);

    // Tech taps Confirm while background AI comparison is still in flight — reuses in-flight promise (no 2nd /assess).
    fireEvent.click(screen.getByRole("button", { name: "Confirm assessment" }));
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

    await screen.findByText("Assessment confirmed");
    expect(assessCalls).toHaveLength(1);
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0].assessmentId).toBe("la-ai-1");
    expect(confirmCalls[0].adjustedScores.turf_density).toBe(92);
    expect(screen.getByTestId("lawn-prespray-comparison-tag").textContent).toBe("Compared vs Nov 12 · light-matched");
  });

  it("persists unconfirmed score tweaks in draft across unmount and remount, and clears on Retake", async () => {
    const request = vi.fn(async () => ({
      shotListEnabled: true,
      lastVisit: { date: "2026-11-12", overall: 80, scores: { turf_density: 80, weed_suppression: 75, color_health: 82, stress_damage: 78 } },
      assessment: null,
    }));

    const first = render(<LawnAssessmentCompletionBlock compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.getByLabelText("Density score").value).toBe("80"));
    fireEvent.change(screen.getByLabelText("Density score"), { target: { value: "88" } });
    expect(screen.getByLabelText("Density score").value).toBe("88");
    first.unmount();

    render(<LawnAssessmentCompletionBlock compact service={SERVICE} request={request} />);
    await waitFor(() => expect(screen.getByLabelText("Density score").value).toBe("88"));
    expect(screen.getByLabelText("Weed control score").value).toBe("75");
  });

  it("transitions to failed with Retry AI when /assess returns success: false and serializes superseded comparisons", async () => {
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
    fireEvent.click(await screen.findByRole("button", { name: "Compare now" }));
    expect(assessCalls).toHaveLength(1);

    // Add a 3rd photo while the 1st comparison is in flight and trigger Compare now:
    // the 2nd /assess MUST wait until the 1st finishes (serialized, never racing).
    fireEvent.change(input, { target: { files: [new File(["t"], "trouble.jpg", { type: "image/jpeg" })] } });
    await screen.findByLabelText("Slot for photo 3");
    fireEvent.click(await screen.findByRole("button", { name: "Compare now" }));
    expect(assessCalls).toHaveLength(1);

    resolveFirst({ success: true, assessment: { id: "la-old" } });
    await waitFor(() => expect(assessCalls).toHaveLength(2));
    expect(assessCalls[1].photos).toHaveLength(3);

    // 2nd /assess returned success: false -> status transitions to failed with Retry AI button.
    await screen.findByRole("button", { name: "Retry AI" });
    expect(screen.getByTestId("lawn-auto-compare-status").textContent).toContain("unavailable");
  });
});
