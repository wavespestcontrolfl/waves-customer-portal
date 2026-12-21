// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LawnAssessmentPanel from "./LawnAssessmentPanel";

const customer = {
  id: "customer-1",
  serviceId: "service-1",
  firstName: "Test",
  lastName: "Customer",
  address: "123 Main St",
  phone: "941-555-0100",
  serviceType: "Lawn care",
};

const response = (data) => ({ ok: true, json: async () => data });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("lawn_guide_seen", "1");
  localStorage.setItem("waves_admin_token", "fixture-token");
  vi.stubGlobal("alert", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("keeps the photo analysis, score adjustment, and confirmation payload intact", async () => {
  class FixtureFileReader {
    readAsDataURL() {
      this.onload({ target: { result: "data:image/jpeg;base64,cGhvdG8=" } });
    }
  }
  class FixtureImage {
    set src(_value) {
      this.width = 800;
      this.height = 600;
      this.onload();
    }
  }
  vi.stubGlobal("FileReader", FixtureFileReader);
  vi.stubGlobal("Image", FixtureImage);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, options = {}) => {
      if (url.endsWith("/admin/lawn-assessment/customers")) {
        return response({ customers: [customer] });
      }
      if (url.endsWith("/admin/lawn-assessment/assess")) {
        return response({
          assessment: { id: "assessment-1" },
          adjustedScores: {
            turf_density: 80,
            weed_suppression: 70,
            color_health: 60,
            fungus_control: 50,
            thatch_level: 40,
            stress_damage: 45,
          },
          observations: "Synthetic lawn observations",
          season: "wet",
          isBaseline: true,
          divergenceFlags: [],
        });
      }
      if (url.endsWith("/admin/lawn-assessment/confirm")) {
        return response({
          assessment: { id: "assessment-1", confirmed: true },
        });
      }
      throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
    }),
  );

  const view = render(<LawnAssessmentPanel embedded />);
  fireEvent.click(await screen.findByText("Test Customer"));
  const fileInput = view.container.querySelector('input[type="file"]');
  const file = new File(["photo"], "lawn.jpg", { type: "image/jpeg" });
  fireEvent.change(fileInput, { target: { files: [file] } });

  const analyze = await screen.findByRole("button", {
    name: "Analyze 1 Photo with AI",
  });
  fireEvent.click(analyze);
  expect(await screen.findByText(/AI Scorecard/)).toBeInTheDocument();
  // Owner ruling 2026-09-24: every score here is AI-known, so there is no
  // +/- control left to adjust — Turf Density posts back unchanged.
  expect(
    screen.queryByRole("button", { name: "Decrease Turf Density" }),
  ).toBeNull();
  fireEvent.change(screen.getByLabelText("Inches per week"), {
    target: { value: "1.25" },
  });
  fireEvent.change(screen.getByLabelText("Irrigation notes"), {
    target: { value: "Dry front corner" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm Scores" }));

  await waitFor(() => {
    const confirmCall = fetch.mock.calls.find(([url]) =>
      String(url).endsWith("/admin/lawn-assessment/confirm"),
    );
    expect(confirmCall).toBeTruthy();
    expect(JSON.parse(confirmCall[1].body)).toEqual({
      assessmentId: "assessment-1",
      adjustedScores: {
        turf_density: 80,
        weed_suppression: 70,
        color_health: 60,
        fungus_control: 50,
        thatch_level: 40,
      },
      protocol_field_checks: {
        irrigation_inches_per_week: "1.25",
        protocol_field_notes: "Dry front corner",
      },
    });
  });
  const assessCall = fetch.mock.calls.find(([url]) =>
    String(url).endsWith("/admin/lawn-assessment/assess"),
  );
  expect(JSON.parse(assessCall[1].body)).toEqual({
    customerId: "customer-1",
    serviceId: "service-1",
    photos: [{ data: "cGhvdG8=", mimeType: "image/jpeg" }],
  });
});

it("score scale 2: a Condition the AI left blank is filled here and posted; an AI-rated one is not", async () => {
  class FixtureFileReader {
    readAsDataURL() {
      this.onload({ target: { result: "data:image/jpeg;base64,cGhvdG8=" } });
    }
  }
  class FixtureImage {
    set src(_value) {
      this.width = 800;
      this.height = 600;
      this.onload();
    }
  }
  vi.stubGlobal("FileReader", FixtureFileReader);
  vi.stubGlobal("Image", FixtureImage);
  const run = async (aiCondition) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options = {}) => {
        if (url.endsWith("/admin/lawn-assessment/customers")) return response({ customers: [customer] });
        if (url.endsWith("/admin/lawn-assessment/assess")) {
          return response({
            assessment: { id: "assessment-2", score_scale: 2 },
            adjustedScores: {
              turf_density: 82, weed_suppression: 78, color_health: 85,
              fungus_control: 95, thatch_level: 60, stress_damage: aiCondition,
            },
            observations: "Synthetic lawn observations",
            season: "wet",
            isBaseline: false,
            divergenceFlags: [],
          });
        }
        if (url.endsWith("/admin/lawn-assessment/confirm")) return response({ assessment: { id: "assessment-2", confirmed: true } });
        throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
      }),
    );
    const view = render(<LawnAssessmentPanel embedded />);
    fireEvent.click(await screen.findByText("Test Customer"));
    fireEvent.change(view.container.querySelector('input[type="file"]'), {
      target: { files: [new File(["photo"], "lawn.jpg", { type: "image/jpeg" })] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Analyze 1 Photo with AI" }));
    expect(await screen.findByText(/AI Scorecard/)).toBeInTheDocument();
    expect(screen.getByText("Condition")).toBeInTheDocument();
    if (aiCondition == null) fireEvent.change(screen.getByLabelText("Enter Condition"), { target: { value: "82" } });
    else expect(screen.queryByLabelText("Enter Condition")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm Scores" }));
    let body;
    await waitFor(() => {
      const confirmCall = fetch.mock.calls.find(([url]) => String(url).endsWith("/admin/lawn-assessment/confirm"));
      expect(confirmCall).toBeTruthy();
      body = JSON.parse(confirmCall[1].body);
    });
    cleanup();
    return body.adjustedScores;
  };
  expect(await run(null)).toMatchObject({ stress_damage: 82, thatch_level: 60 });
  expect(await run(85)).not.toHaveProperty("stress_damage");
});

it("uses comfortable shared controls for turf profile editing and preserves save data", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, options = {}) => {
      if (url.endsWith("/admin/lawn-assessment/customers")) {
        return response({ customers: [customer] });
      }
      if (url.endsWith("/admin/customers/customer-1/turf-profile")) {
        return response({
          irrigation_home_changed_at: "2026-09-01T12:00:00Z",
          profile: {
            grass_type: "bahia",
            county: "Manatee",
            known_chinch_history: false,
          },
        });
      }
      throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
    }),
  );

  const view = render(<LawnAssessmentPanel embedded />);
  fireEvent.click(await screen.findByRole("button", { name: "Profile" }));
  expect(
    await screen.findByRole("heading", { name: /Turf Profile/ }),
  ).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("County (e.g. Sarasota)"), {
    target: { value: "Sarasota" },
  });
  fireEvent.click(screen.getByLabelText("Chinch bug history"));
  fireEvent.click(screen.getByRole("button", { name: "Save Turf Profile" }));

  await waitFor(() => {
    const saveCall = fetch.mock.calls.find(
      ([url, options]) =>
        String(url).endsWith("/admin/customers/customer-1/turf-profile") &&
        options?.method === "PUT",
    );
    expect(saveCall).toBeTruthy();
    expect(JSON.parse(saveCall[1].body)).toEqual(
      expect.objectContaining({
        grass_type: "bahia",
        county: "Sarasota",
        known_chinch_history: true,
        county_confirmed: true,
        confirmed_as_of: "2026-09-01T12:00:00Z",
      }),
    );
  });
  expect(
    view.container.querySelector('[data-ui-density="comfortable"]'),
  ).toBeInTheDocument();
  expect(
    [...view.container.querySelectorAll("button")].every((button) =>
      button.classList.contains("ui-control"),
    ),
  ).toBe(true);
  expect(
    [
      ...view.container.querySelectorAll(
        "input:not([type='file']):not([type='checkbox']), select",
      ),
    ].every((control) => control.classList.contains("ui-control")),
  ).toBe(true);
});

// GATE_LAWN_BERMUDA_REMOVAL: the staff switch sits in the turf profile editor
// for St. Augustine and Zoysia, only while the server reports it available, and
// saves on its own (never inside the general profile save).
const bermudaProfileFetch = ({ available, grass, bermuda = false }) =>
  vi.fn(async (url, options = {}) => {
    if (url.endsWith("/admin/lawn-assessment/customers")) {
      return response({ customers: [customer] });
    }
    if (url.endsWith("/admin/customers/customer-1/turf-profile/bermuda-removal")) {
      return response({ profile: { id: "profile-1", grass_type: grass, bermuda_removal: JSON.parse(options.body).enabled } });
    }
    if (url.endsWith("/admin/customers/customer-1/turf-profile")) {
      return response({
        irrigation_home_changed_at: null,
        ...(available ? { bermudaRemovalAvailable: true } : {}),
        profile: { id: "profile-1", grass_type: grass, bermuda_removal: bermuda },
      });
    }
    throw new Error(`Unexpected request: ${options.method || "GET"} ${url}`);
  });

it.each(["st_augustine", "zoysia"])("shows the bermuda removal switch for %s and saves it on its own", async (grass) => {
  vi.stubGlobal("fetch", bermudaProfileFetch({ available: true, grass }));
  render(<LawnAssessmentPanel embedded />);
  fireEvent.click(await screen.findByRole("button", { name: "Profile" }));
  const box = await screen.findByLabelText(/Bermuda removal add-on/);
  expect(box.checked).toBe(false);
  fireEvent.click(box);
  await waitFor(() => {
    const call = fetch.mock.calls.find(([url]) => String(url).endsWith("/turf-profile/bermuda-removal"));
    expect(call).toBeTruthy();
    expect(call[1].method).toBe("PUT");
    expect(JSON.parse(call[1].body)).toEqual({ enabled: true });
  });
  await waitFor(() => expect(screen.getByLabelText(/Bermuda removal add-on/).checked).toBe(true));
});

it.each([
  ["gate off (no availability flag)", { available: false, grass: "zoysia" }],
  ["Bermuda grass, switch off", { available: true, grass: "bermuda" }],
  ["Bahia grass, switch off", { available: true, grass: "bahia" }],
  ["gate off with the switch already on", { available: false, grass: "zoysia", bermuda: true }],
])("hides the bermuda removal switch: %s", async (_label, options) => {
  vi.stubGlobal("fetch", bermudaProfileFetch(options));
  render(<LawnAssessmentPanel embedded />);
  fireEvent.click(await screen.findByRole("button", { name: "Profile" }));
  await screen.findByRole("heading", { name: /Turf Profile/ });
  expect(screen.queryByLabelText(/Bermuda removal add-on/)).toBeNull();
});

it.each(["bermuda", "bahia"])("an already-enabled bermuda removal switch stays visible on %s so an admin can turn it off; it cannot be turned on there", async (grass) => {
  vi.stubGlobal("fetch", bermudaProfileFetch({ available: true, grass, bermuda: true }));
  render(<LawnAssessmentPanel embedded />);
  fireEvent.click(await screen.findByRole("button", { name: "Profile" }));
  const box = await screen.findByLabelText(/Bermuda removal add-on/);
  expect(box.checked).toBe(true);
  expect(screen.getByText(/does not cover/)).toBeTruthy();
  fireEvent.click(box);
  await waitFor(() => {
    const call = fetch.mock.calls.find(([url]) => String(url).endsWith("/turf-profile/bermuda-removal"));
    expect(call).toBeTruthy();
    expect(JSON.parse(call[1].body)).toEqual({ enabled: false });
  });
  await waitFor(() => expect(screen.queryByLabelText(/Bermuda removal add-on/)).toBeNull());
});

it("opens directly to customer selection on a fresh device and keeps photo tips non-blocking on capture", async () => {
  localStorage.clear();
  localStorage.setItem("waves_admin_token", "fixture-token");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      if (url.endsWith("/admin/lawn-assessment/customers")) {
        return response({ customers: [customer] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  render(<LawnAssessmentPanel embedded />);
  expect(screen.queryByText("Lawn Assessment Guide")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Got It/i })).not.toBeInTheDocument();

  fireEvent.click(await screen.findByText("Test Customer"));
  expect(screen.getByText(/45° angle, 6–8 ft of turf/)).toBeInTheDocument();
  const tipsBtn = screen.getByRole("button", { name: "Photo tips" });
  expect(tipsBtn).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/front yard, side yard, trouble spots/i)).not.toBeInTheDocument();

  fireEvent.click(tipsBtn);
  expect(screen.getByRole("button", { name: "Hide tips" })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText(/front yard, side yard, trouble spots/i)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /Back/i }));
  fireEvent.click(await screen.findByText("Test Customer"));
  expect(screen.getByRole("button", { name: "Photo tips" })).toHaveAttribute("aria-expanded", "false");
});

it("renders native keyboard-accessible visit buttons without nested Profile/History buttons and keeps multi-visit serviceIds distinct", async () => {
  const morningVisit = { ...customer, serviceId: "service-am", windowStart: "8:00 AM" };
  const afternoonVisit = { ...customer, serviceId: "service-pm", windowStart: "1:00 PM" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      if (url.endsWith("/admin/lawn-assessment/customers")) {
        return response({ customers: [morningVisit, afternoonVisit] });
      }
      if (url.includes("/turf-profile")) return response({ profile: { grass_type: "st_augustine" } });
      if (url.includes("/history")) return response({ history: [] });
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  render(<LawnAssessmentPanel embedded />);
  const amBtn = await screen.findByRole("button", { name: /8:00 AM\s+Test Customer/ });
  const pmBtn = screen.getByRole("button", { name: /1:00 PM\s+Test Customer/ });
  expect(amBtn.querySelector("button")).toBeNull();
  expect(pmBtn.querySelector("button")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Profile" })).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "History" })).toHaveLength(2);

  fireEvent.click(screen.getAllByRole("button", { name: "History" })[0]);
  expect(await screen.findByText(/Assessment History/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Back/i }));

  fireEvent.click(await screen.findByRole("button", { name: /1:00 PM\s+Test Customer/ }));
  expect(await screen.findByText(/45° angle, 6–8 ft of turf/)).toBeInTheDocument();
});
