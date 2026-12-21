// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PaidCallbacksCard from "./PaidCallbacksCard";

afterEach(cleanup);

const item = { campaign: "Local search", callId: "one&two", dueAt: "2026-12-21T01:30:00Z" };

it("keeps overdue work in front until refresh clears it, with ET deadlines and links to the original calls", () => {
  const items = [item, { ...item, possible: true }, item, { ...item, campaign: "Fourth" }];
  const { rerender } = render(<PaidCallbacksCard items={items} />);
  expect(screen.getByText("4 overdue")).toBeVisible();
  expect(screen.getAllByText(/Dec 20, 8:30 PM ET/)[0]).toBeVisible();
  expect(screen.getByText(/Possible match/)).toBeVisible();
  expect(screen.getAllByRole("link", { name: "Review call" })[0]).toHaveAttribute("href", "/admin/communications#tab=calls&call=one%26two");
  expect(screen.getByRole("link", { name: "Open Promises" })).toHaveAttribute("href", "/admin/communications#tab=owed");
  expect(screen.getByText("Fourth")).not.toBeVisible();
  fireEvent.click(screen.getByText("Show 1 more"));
  expect(screen.getByText("Fourth")).toBeVisible();
  rerender(<PaidCallbacksCard items={[]} />);
  expect(screen.queryByText("Paid lead callbacks")).toBeNull();
});

it("offers retry on a failed source or feed and hides stale counts", () => {
  const retry = vi.fn();
  const { rerender } = render(<PaidCallbacksCard items={null} onRetry={retry} />);
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  expect(retry).toHaveBeenCalledOnce();
  rerender(<PaidCallbacksCard items={[item]} error onRetry={retry} />);
  expect(screen.getByText(/Couldn’t check paid callbacks/)).toBeVisible();
  expect(screen.queryByText("1 overdue")).toBeNull();
});
