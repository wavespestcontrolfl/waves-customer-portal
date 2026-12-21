// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import FillOpenHoursPanel from "./FillOpenHoursPanel";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
}));

function LocationSpy() {
  const { pathname, search } = useLocation();
  return <div data-testid="location-spy">{pathname}{search}</div>;
}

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
              priceLabel: "$115",
              phone: "+19415550111",
              customerId: "cust-1",
              from: { day: "2026-12-03", dayLabel: "Thu Dec 3", startLabel: "1:00 PM" },
              draftText: "Hi Pat, this is Waves.",
            },
            {
              kind: "estimate",
              id: "est-1",
              name: "Sam Taylor",
              label: "Quarterly Pest",
              lengthMin: 60,
              addedDriveMin: 4,
              priceDollars: null,
              priceLabel: "$40/mo + $99 one-time",
              phone: "+19415550222",
              customerId: "cust-2",
              draftText: "Hi Sam, this is Waves.",
            },
          ],
        },
      ],
    });

    render(
      <MemoryRouter>
        <FillOpenHoursPanel />
        <LocationSpy />
      </MemoryRouter>,
    );

    expect(adminFetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));

    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith("/admin/schedule/open-hours-fill");
    });
    expect(await screen.findByText(/Mon Nov 30/i)).toBeInTheDocument();
    expect(screen.getByText(/Pat Lee/i)).toBeInTheDocument();
    // The open hours stay in view when the card is folded again.
    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));
    expect(screen.queryByText(/Pat Lee/i)).not.toBeInTheDocument();
    expect(screen.getByText("5h open (4 slots)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));
    expect(screen.getByText(/\$40\/mo \+ \$99 one-time/i)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Call/i })[0]).toHaveAttribute("href", "tel:+19415550111");
    expect(screen.getAllByRole("button", { name: /Draft text/i })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /Move earlier/i }));
    expect(screen.getByTestId("location-spy")).toHaveTextContent("/admin/schedule?date=2026-12-03&appointment=vis-1");

    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith("/admin/schedule/open-hours-fill/refresh", { method: "POST" });
    });
  });

  test("says when expired quotes and lapsed customers could not be checked, with a retry", async () => {
    adminFetch.mockResolvedValue({ totalOpenHours: 3, slots: 1, fillError: null, winbackFailed: true, blocks: [
      { day: "2026-11-30", dayLabel: "Mon Nov 30", techId: "t1", techName: "Adam", startMin: 600, startLabel: "10:00 AM", endLabel: "1:00 PM", openSpan: "3 h", candidates: [], winbackCandidates: [] },
    ] });
    render(
      <MemoryRouter>
        <FillOpenHoursPanel />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("Expired quotes and lapsed customers could not be checked.");
    expect(screen.getByRole("button", { name: "Viewed expired" })).toBeInTheDocument(); // not "(0)"
    expect(screen.getByRole("button", { name: "Lapsed / one-time" })).toBeInTheDocument();
    expect(screen.queryByText(/No close fit matched this block yet/i)).not.toBeInTheDocument();
    fireEvent.click(within(notice).getByRole("button"));
    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith("/admin/schedule/open-hours-fill/refresh", { method: "POST" });
    });
  });

  test("surfaces fillError with retry feedback instead of saying no matches", async () => {
    adminFetch.mockResolvedValue({
      totalOpenHours: 3,
      slots: 2,
      fillError: "day rules unread",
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
          candidates: [],
        },
      ],
    });

    render(
      <MemoryRouter>
        <FillOpenHoursPanel />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));
    expect(await screen.findByText(/Could not match nearby quotes, leads, or visits right now/i)).toBeInTheDocument();
    expect(screen.queryByText(/No close fit matched this block yet/i)).not.toBeInTheDocument();
  });

  test("filters nearby viewed-expired quotes and lapsed customers cleanly", async () => {
    adminFetch.mockResolvedValue({
      totalOpenHours: 2,
      slots: 2,
      blocks: [
        {
          day: "2026-11-30",
          dayLabel: "Mon Nov 30",
          techId: "t1",
          techName: "Adam",
          startMin: 600,
          startLabel: "10:00 AM",
          endLabel: "12:00 PM",
          openSpan: "2 h",
          candidates: [
            {
              kind: "visit",
              id: "vis-1",
              name: "Pat Lee",
              label: "Quarterly Pest",
              lengthMin: 60,
              addedDriveMin: 5,
              phone: "+19415550111",
              customerId: "cust-1",
              draftText: "Hi Pat, this is Waves.",
            },
          ],
          winbackCandidates: [
            {
              kind: "expired_quote",
              id: "est-exp-1",
              name: "Maya Lin",
              label: "Lawn Care",
              lengthMin: 60,
              addedDriveMin: 7,
              priceLabel: "$48/mo",
              phone: "+19415550333",
              customerId: "cust-3",
              draftText: "Hi Maya, this is Waves.",
            },
            {
              kind: "lapsed_customer",
              id: "cust-4",
              name: "Chris Diaz",
              label: "One-Time Pest Control",
              lengthMin: 60,
              addedDriveMin: 9,
              phone: "+19415550444",
              customerId: "cust-4",
              draftText: "Hi Chris, this is Waves.",
            },
          ],
        },
      ],
    });

    render(
      <MemoryRouter>
        <FillOpenHoursPanel />
        <LocationSpy />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Fill Open Hours/i }));
    expect(await screen.findByText(/Maya Lin/i)).toBeInTheDocument();
    expect(screen.getByText(/Chris Diaz/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Viewed expired (1)" }));
    expect(screen.getByText(/Maya Lin/i)).toBeInTheDocument();
    expect(screen.queryByText(/Chris Diaz/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Pat Lee/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open quote" }));
    expect(screen.getByTestId("location-spy")).toHaveTextContent("/admin/pipeline?tab=estimates&selectedQuote=est-exp-1");

    fireEvent.click(screen.getByRole("button", { name: "Lapsed / one-time (1)" }));
    expect(screen.getByText(/Chris Diaz/i)).toBeInTheDocument();
    expect(screen.queryByText(/Maya Lin/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open customer" }));
    expect(screen.getByTestId("location-spy")).toHaveTextContent("/admin/customers?customerId=cust-4");
  });
});
