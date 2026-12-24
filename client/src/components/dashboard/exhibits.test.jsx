// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Exhibit } from "./exhibits";
import { series } from "./RoundedColumns";

afterEach(cleanup);
const headline = { figure: "12", line: "in all" };
const run = (length) => series(Array.from({ length }, (_, i) => ({ key: i, name: `Day ${i + 1}`, value: `${i} calls`, sub: "that day", text: `${i}`, amount: i })));

it("starts more than ten rows as eight, and Load shows the rest", () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ key: i, label: `Area ${i}`, value: i, amount: i }));
  const { rerender } = render(<Exhibit label="Areas" headline={headline} rows={rows.slice(1)} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(10);
  rerender(<Exhibit label="Areas" headline={headline} rows={rows} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(8);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(11);
});

it("puts a tapped column in the headline, and a second tap brings the headline back", () => {
  render(<Exhibit label="Calls" headline={headline} columns={run(8)} />);
  fireEvent.click(screen.getByRole("button", { name: "Day 3: 2 calls that day" }));
  expect(screen.getByText("Day 3, that day")).toBeInTheDocument();
  expect(screen.queryByText("in all")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Day 3: 2 calls that day" }));
  expect(screen.getByText("in all")).toBeInTheDocument();
});

it("reads out every column of a run too thin to tap", () => {
  render(<Exhibit label="Calls" headline={headline} columns={run(30)} />);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.getAllByRole("img")).toHaveLength(30);
});
