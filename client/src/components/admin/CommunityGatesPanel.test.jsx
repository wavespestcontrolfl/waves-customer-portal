// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { mockAdminFetch } = vi.hoisted(() => ({ mockAdminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch: mockAdminFetch }));
vi.mock("@react-google-maps/api", () => ({
  useJsApiLoader: () => ({ isLoaded: false, loadError: null }),
  GoogleMap: ({ children }) => <div data-testid="mock-google-map">{children}</div>,
  Marker: () => <div data-testid="mock-marker" />,
}));

import CommunityGatesPanel from "./CommunityGatesPanel";
import GateCoverageBanner from "../dispatch/GateCoverageBanner";

const okJson = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });

const SAMPLE_LIST = {
  coverage: {
    gatedVisits: 12, verifiedVisits: 8,
    unverifiedCommunities: [{ id: "nb-1", name: "Synthetic Lakes", visitCount: 4 }],
  },
  slowestGuardhouses: [{ id: "nb-1", name: "Synthetic Lakes", county: "Manatee", medianDwellSec: 110 }],
  communities: [
    {
      id: "nb-1", name: "Synthetic Lakes", county: "Manatee", slowestDwellSec: 110,
      gates: [
        {
          id: "g-1", neighborhoodId: "nb-1", label: "Observed guardhouse", entryOk: true, exitOk: true,
          status: "observed", accessKind: "guardhouse", lat: 27.451, lng: -82.411,
          observedDays: 6, medianDwellSec: 110, laneNote: null, hoursRule: null,
        },
        {
          id: "g-2", neighborhoodId: "nb-1", label: "North resident arm", entryOk: false, exitOk: false,
          status: "restricted", accessKind: "resident_only", lat: 27.456, lng: -82.415,
          observedDays: 0, medianDwellSec: null, laneNote: "Fob only", hoursRule: null,
        },
      ],
    },
  ],
};

beforeEach(() => {
  mockAdminFetch.mockReset();
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("renders 14-day coverage, slowest guardhouses, and supports 1-click Verify and GPS scan", async () => {
  mockAdminFetch.mockImplementation((path, opts) => {
    if (path.startsWith("/admin/community-gates/mine") && opts?.method === "POST") {
      return okJson({ tripsScanned: 42, gatesInserted: 2, gatesUpdated: 1, tracksSaved: 5 });
    }
    if (path === "/admin/community-gates/gates/g-1" && opts?.method === "PATCH") {
      return okJson({ gate: { ...SAMPLE_LIST.communities[0].gates[0], status: "verified" } });
    }
    return okJson(SAMPLE_LIST);
  });

  render(<CommunityGatesPanel />);
  expect(await screen.findByText(/8 of 12 upcoming gated stops/i)).toBeInTheDocument();
  expect(screen.getByText(/Synthetic Lakes \(1m 50s\)/)).toBeInTheDocument();
  expect(screen.getByText("Observed guardhouse")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  await waitFor(() => {
    expect(mockAdminFetch).toHaveBeenCalledWith(
      "/admin/community-gates/gates/g-1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ status: "verified" }) }),
    );
  });

  fireEvent.click(screen.getByRole("button", { name: "Scan van GPS tracks" }));
  expect(await screen.findByText(/Scanned 42 van trips: 2 new candidate gates/i)).toBeInTheDocument();
});

it("marks a gate resident-only, exit-only, and supports editing a resident-only gate back to guardhouse", async () => {
  mockAdminFetch.mockImplementation(() => okJson(SAMPLE_LIST));
  render(<CommunityGatesPanel />);
  await screen.findByText("Observed guardhouse");

  fireEvent.click(screen.getByRole("button", { name: "Resident only" }));
  await waitFor(() => {
    expect(mockAdminFetch).toHaveBeenCalledWith(
      "/admin/community-gates/gates/g-1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ accessKind: "resident_only", status: "restricted", entryOk: false, exitOk: false }),
      }),
    );
  });

  const editBtns = screen.getAllByRole("button", { name: "Edit pin" });
  fireEvent.click(editBtns[1]);
  fireEvent.change(screen.getByLabelText("Gate type"), { target: { value: "guardhouse" } });
  fireEvent.click(screen.getByRole("button", { name: "Save gate" }));
  await waitFor(() => {
    const patchCall = mockAdminFetch.mock.calls.find(([p, o]) => p === "/admin/community-gates/gates/g-2" && o?.method === "PATCH");
    expect(patchCall).toBeTruthy();
    const sent = JSON.parse(patchCall[1].body);
    expect(sent).toMatchObject({ accessKind: "guardhouse", status: "verified", entryOk: true, exitOk: true, lat: 27.456, lng: -82.415 });
  });
});

it("validates coordinates before adding a gate and POSTs numeric coordinates with hours rule", async () => {
  mockAdminFetch.mockImplementation(() => okJson(SAMPLE_LIST));
  render(<CommunityGatesPanel />);
  await screen.findByText("Observed guardhouse");

  fireEvent.click(screen.getByRole("button", { name: "Add gate" }));
  fireEvent.change(screen.getByLabelText("Latitude"), { target: { value: "0" } });
  fireEvent.change(screen.getByLabelText("Longitude"), { target: { value: "0" } });
  fireEvent.click(screen.getByRole("button", { name: "Save gate" }));
  expect(await screen.findByText(/valid non-zero latitude and longitude/i)).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Gate name"), { target: { value: "Vendor South" } });
  fireEvent.change(screen.getByLabelText("Vendor / open hours"), { target: { value: "wk_7_17" } });
  fireEvent.change(screen.getByLabelText("Latitude"), { target: { value: "27.4525" } });
  fireEvent.change(screen.getByLabelText("Longitude"), { target: { value: "-82.4125" } });
  fireEvent.click(screen.getByRole("button", { name: "Save gate" }));

  await waitFor(() => {
    const postCall = mockAdminFetch.mock.calls.find(([p, o]) => p === "/admin/community-gates/neighborhoods/nb-1/gates" && o?.method === "POST");
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall[1].body)).toMatchObject({
      label: "Vendor South", lat: 27.4525, lng: -82.4125, status: "verified", entryOk: true, exitOk: true,
      hoursRule: { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 },
    });
  });
});

it("GateCoverageBanner stays silent for technicians and links admins to ?view=gates when unverified stops exist", async () => {
  const { rerender } = render(<MemoryRouter><GateCoverageBanner enabled={false} /></MemoryRouter>);
  expect(mockAdminFetch).not.toHaveBeenCalled();
  expect(screen.queryByTestId("gate-coverage-banner")).toBeNull();

  mockAdminFetch.mockResolvedValueOnce(okJson({
    gatedVisits: 10, verifiedVisits: 6,
    unverifiedCommunities: [{ id: "nb-1", name: "Synthetic Lakes", visitCount: 4 }],
  }));
  rerender(<MemoryRouter><GateCoverageBanner enabled /></MemoryRouter>);
  expect(await screen.findByTestId("gate-coverage-banner")).toHaveTextContent("6 of 10 gated stops verified");
  expect(screen.getByRole("link", { name: "Review gates" })).toHaveAttribute("href", "/admin/customers/gate-codes?view=gates");

  rerender(<MemoryRouter><GateCoverageBanner enabled={false} /></MemoryRouter>);
  expect(screen.queryByTestId("gate-coverage-banner")).toBeNull();
});

it("reloads the latest filters when the user changes filters during a pending mutation", async () => {
  let resolveMine;
  mockAdminFetch.mockImplementation((path, opts) => {
    if (path.startsWith("/admin/community-gates/mine") && opts?.method === "POST") {
      return new Promise((resolve) => {
        resolveMine = () => resolve({ ok: true, status: 200, json: async () => ({ tripsScanned: 5, gatesInserted: 1, gatesUpdated: 0, tracksSaved: 0 }) });
      });
    }
    return okJson(SAMPLE_LIST);
  });

  render(<CommunityGatesPanel />);
  await screen.findByText("Observed guardhouse");

  fireEvent.click(screen.getByRole("button", { name: "Scan van GPS tracks" }));
  fireEvent.change(screen.getByLabelText("Gate status"), { target: { value: "verified" } });
  await waitFor(() => {
    expect(mockAdminFetch).toHaveBeenCalledWith("/admin/community-gates?status=verified", {});
  });

  resolveMine();
  await screen.findByText(/Scanned 5 van trips/i);
  const getCalls = mockAdminFetch.mock.calls.filter(([p, o]) => p.startsWith("/admin/community-gates?") && !o?.method);
  expect(getCalls[getCalls.length - 1][0]).toBe("/admin/community-gates?status=verified");
});
