// @vitest-environment jsdom
import { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import FunnelBySource from "./FunnelBySource";
import GrowthSection from "./sections/GrowthSection";

const ANTS = "wavespestcontrol.com/pest-control/ants";
const data = {
  period: { label: "Month to Date" },
  sources: [
    { sourceKey: "organic", source: "Organic", isPaid: false, leads: 6, contacted: 0, estimate: 0, booked: 2, completed: 1, lost: 1, revenue: 300, rates: { bookRate: 33, completeRate: 17 } },
  ],
  stagesPresent: { contacted: false, estimate: false, booked: true },
  totals: { leads: 6, contacted: 0, estimate: 0, booked: 2, completed: 1, lost: 1, revenue: 300, bookRate: 33, completeRate: 17 },
  paid: { leads: 0, booked: 0, completed: 0 },
  organic: { leads: 6, booked: 2, completed: 1 },
  breakdowns: {
    page: [
      { key: ANTS, label: ANTS, leads: 4, contacted: 0, estimate: 0, booked: 2, completed: 1, lost: 0, revenue: 300 },
      { key: "(unknown)", label: "(unknown)", leads: 2, contacted: 0, estimate: 0, booked: 0, completed: 0, lost: 1, revenue: 0 },
    ],
    service: [
      { key: "pest", label: "Pest control", leads: 2, contacted: 0, estimate: 0, booked: 1, completed: 1, lost: 0, revenue: 0 },
      { key: "lawn", label: "Lawn care", leads: 1, contacted: 0, estimate: 0, booked: 0, completed: 0, lost: 0, revenue: 0 },
    ],
    city: [],
    heard: [{ key: "chatgpt", label: "ChatGPT", leads: 1, contacted: 0, estimate: 0, booked: 0, completed: 0, lost: 0, revenue: 0 }],
    quiz: [
      { key: "(unknown)", label: "Not a quiz lead", leads: 5, contacted: 0, estimate: 0, booked: 1, completed: 1, lost: 1, revenue: 300 },
      { key: "pest_quiz", label: "Pest Quiz", leads: 1, contacted: 0, estimate: 0, booked: 1, completed: 0, lost: 0, revenue: 0 },
    ],
  },
};

function Funnel() {
  const [view, setView] = useState("source");
  return <FunnelBySource data={data} view={view} onView={setView} />;
}

describe("FunnelBySource views", () => {
  afterEach(cleanup);
  const view = (name) => fireEvent.click(screen.getByRole("button", { name }));

  test("the chosen view stays while the card loads another period", () => {
    const growth = (leadFunnel, loading = false) => (
      <MemoryRouter><GrowthSection leadFunnel={leadFunnel} pending={{ leadFunnel: loading }} /></MemoryRouter>
    );
    const { rerender } = render(growth(data));
    view("Quiz");
    rerender(growth(null, true));
    expect(screen.queryByText("Pest Quiz")).not.toBeInTheDocument();
    rerender(growth(data));
    expect(screen.getByText("Pest Quiz")).toBeInTheDocument();
  });

  test("a view with no leads says so", () => {
    render(<Funnel />);
    view("City");
    expect(screen.getByText("No leads in this view")).toBeInTheDocument();
  });

  test("the same funnel switches from sources to landing pages, with won revenue on the row", () => {
    render(<Funnel />);
    expect(screen.getByText("Organic")).toBeInTheDocument();
    view("Landing page");
    expect(screen.getByText(ANTS)).toBeInTheDocument();
    expect(screen.getByText("(unknown)")).toBeInTheDocument();
    expect(screen.getByText(/\$300 won/)).toBeInTheDocument();
    expect(screen.queryByText("Organic")).not.toBeInTheDocument();
  });

  test("completed leads with no credited revenue still show $0 won; leads with nothing completed show none", () => {
    render(<Funnel />);
    view("Service");
    expect(screen.getAllByText(/\$[0-9.,]+k? won/)).toHaveLength(1);
    expect(screen.getByText(/\$0 won/)).toBeInTheDocument();
  });

  test("quiz leads are their own view, apart from the source", () => {
    render(<Funnel />);
    view("Quiz");
    expect(screen.getByRole("button", { name: "Quiz" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Pest Quiz")).toBeInTheDocument();
    expect(screen.getByText("Not a quiz lead")).toBeInTheDocument();
    expect(screen.queryByText("Organic")).not.toBeInTheDocument();
  });

  test("the self-reported answer is its own view", () => {
    render(<Funnel />);
    view("Heard about");
    expect(screen.getByText("ChatGPT")).toBeInTheDocument();
    expect(screen.queryByText(ANTS)).not.toBeInTheDocument();
  });
});
