// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import FillOpenHoursPanel from "./FillOpenHoursPanel";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
}));

describe("FillOpenHoursPanel", () => {
  afterEach(cleanup);
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("stays collapsed without fetching on mount, then loads open blocks and actions on expand", async () => {
    adminFetch.mockResolvedValue({
      totalOpenHours: 5,
      slots: 4,
      blocks: [
        {
          day: "2026-11-30",
          dayLabel: "Mon Nov 30",
          techId: "t1",
          techName: "Adam",
          startMin: 600,
          startLabel: "10:00 AM",
          endLabel: "1:00 PM",
          openSpan: "3 h",
          candidates: [
            {
              kind: "visit",
              id: "vis-1",
              name: "Pat Lee",
              label: "Quarterly Pest",
              lengthMin: 60,
              addedDriveMin: 5,
              priceDollars: 115,
              phone: "+19415550111",
              customerId: "cust-1",
              from: { dayLabel: "Thu Dec 3", startLabel: "1:00 PM" },
              draftText: "Hi Pat, this is Waves.",
            },
          ],
        },
      ],
    });

    render(
      <MemoryRouter>
        <FillOpenHoursPanel />
      </MemoryRouter>,
    );

    expect(adminFetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));

    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith("/admin/schedule/open-hours-fill");
    });
    expect(await screen.findByText(/Mon Nov 30/i)).toBeInTheDocument();
    expect(screen.getByText(/Pat Lee/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Call/i })).toHaveAttribute("href", "tel:+19415550111");
    expect(screen.getByRole("button", { name: /Draft text/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Move earlier/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith("/admin/schedule/open-hours-fill/refresh", { method: "POST" });
    });
  });
});
