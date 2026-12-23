// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ActionSlider from "./ActionSlider";

afterEach(cleanup);

test("the number of available actions determines whether the row scrolls", () => {
  const profile = { key: "profile", label: "Profile", onClick: vi.fn() };
  const history = { key: "history", label: "History", disabled: true };
  const audit = { key: "audit", label: "Audit", quiet: true };
  const row = (actions) => <ActionSlider label="Customer actions" actions={actions} />;
  const { rerender } = render(row([false, null]));
  expect(screen.queryByRole("group")).toBeNull();
  rerender(row([profile, false, null]));
  const group = screen.getByRole("group", { name: "Customer actions" });
  expect(group).not.toHaveClass("u-mobile-slider");
  rerender(row([profile, false, history]));
  expect(group).not.toHaveClass("u-mobile-slider");
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  expect(profile.onClick).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "History" })).toBeDisabled();
  rerender(row([profile, audit, history]));
  expect(group).toHaveClass("u-mobile-slider");
  expect(group).not.toHaveClass("md:flex-wrap");
  expect(screen.getByRole("button", { name: "Audit" })).not.toHaveClass("ui-btn-primary");
});

test("keyboard focus reveals the full label at the end of a long row", () => {
  const actions = ["Profile", "History", "Download files"].map(label => ({ key: label, label }));
  render(<ActionSlider label="Customer actions" actions={actions} />);
  const last = screen.getByRole("button", { name: "Download files" });
  last.scrollIntoView = vi.fn();
  last.focus();
  expect(last.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
});

test("a scrolling row gives every non-quiet action the same width, sized from the longest label", () => {
  const actions = [
    { key: "call", label: "Call" },
    { key: "estimate", label: "Create estimate" },
    { key: "drop", label: "Remove", quiet: true },
  ];
  render(<ActionSlider label="Lead actions" actions={actions} />);
  const call = screen.getByRole("button", { name: "Call" });
  const estimate = screen.getByRole("button", { name: "Create estimate" });
  expect(call.style.minWidth).toBe("max(120px, calc(12.75ch + 32px))");
  expect(estimate.style.minWidth).toBe(call.style.minWidth);
  expect(screen.getByRole("button", { name: "Remove" }).style.minWidth).toBe("");
});

// Equal-weight wrap and justify utilities come later in the built CSS and beat the plain slider class.
test("a phone slider outranks wrapping utilities and keeps its first button reachable", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
  expect(css).toMatch(/\.u-mobile-slider\.u-mobile-slider\s*\{\s*flex-wrap:\s*nowrap/);
  expect(css).toMatch(/\.u-mobile-slider\.justify-end\s*\{[^}]*safe flex-end/);
  expect(css).toMatch(/\.u-mobile-slider\.justify-center\s*\{[^}]*safe center/);
});
