// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ChartBody, NumberBoxes, ReportCard, Swipe, firstCards } from "./BusinessChart";

afterEach(cleanup);
const card = (key, urgent) => ({ key, urgent, node: <p>{key}</p> });

it("draws urgent cards above the swipe row, in their order, and no row when nothing calm is left", () => {
  const { container } = render(<Swipe label="Cards" cards={[card("calm one"), card("red", true), null, false, card("calm two"), card("unread", true)]} />);
  expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["red", "unread", "calm one", "calm two"]);
  expect([...screen.getByRole("group", { name: "Cards" }).querySelectorAll("p")].map((p) => p.textContent)).toEqual(["calm one", "calm two"]);
  cleanup();
  render(<Swipe label="Cards" cards={[card("red", true)]} />);
  expect(screen.queryByRole("group")).not.toBeInTheDocument();
});

it("leaves a gap in the line for a month with no figure, and says so aloud", () => {
  const point = (key, value) => ({ key, name: key, label: key, value, text: value == null ? "no figure" : `$${value}` });
  const line = [point("Nov", 90), point("Dec", 95), point("Jan", null), point("Feb", 110), point("Mar", 120)];
  const { container } = render(<ChartBody slide={{ name: "Revenue per job", line }} />);
  expect(container.querySelectorAll("path.waves-line-stroke")).toHaveLength(2); // one run before the gap and one after
  expect(screen.getByRole("button", { name: "Jan: no figure" })).toBeInTheDocument();
  expect(container.innerHTML).not.toContain("NaN");
});

it("keeps the card of a number that could not be read, with one dash and no chart", () => {
  render(<ReportCard title="On autopay"><ChartBody slide={{ name: "On autopay", unread: true, rows: [{ key: "now", label: "Now", amount: 0, value: "0%" }] }} /></ReportCard>);
  expect(screen.getByText("On autopay").closest("figure")).toHaveTextContent(/^On autopay—$/);
});

it("starts the gray line with a capital and never a line with its dot", () => {
  render(<ReportCard title="T" sub="last 12 months · 40 jobs" />);
  expect(screen.getByText("T").nextSibling.textContent).toBe("Last 12 months\u00a0· 40 jobs");
});

it("marks the first cards busy while they show the last period's numbers, and draws none after a failed read", () => {
  const value = { unit: "month", office: [], buckets: [], owner: { owner: 12, other: 88 } };
  const { container } = render(firstCards(value, { old: true }));
  expect(container.firstChild).toHaveAttribute("aria-busy", "true");
  expect(within(container).getByText("88%")).toBeInTheDocument();
  expect(firstCards(null, { waiting: false })).toBeNull();
});

it("draws no empty row of boxes", () => {
  expect(render(<NumberBoxes items={[]} />).container).toBeEmptyDOMElement();
});
