// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import MoveNotificationSection, { moveTimePromiseBlocked, rescheduleTimePromiseBlocked } from "./TimePromiseChoice";

afterEach(cleanup);
const props = (over) => ({
  service: { saveTimePromiseGuard: true }, notificationType: "none", setNotificationType: vi.fn(),
  locked: false, setLocked: vi.fn(), picked: false, onPicked: vi.fn(), ...over,
});

describe("MoveNotificationSection", () => {
  it("shows the lock switch and two text buttons, nothing picked while the guard waits", () => {
    const p = props();
    render(<MoveNotificationSection {...p} />);
    expect(screen.getByRole("button", { name: "Text customer" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Don\u2019t text" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("move-text-required")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Don\u2019t text" }));
    expect(p.setNotificationType).toHaveBeenCalledWith("none");
    expect(p.onPicked).toHaveBeenCalledOnce();
    expect(p.setLocked).not.toHaveBeenCalled(); // the text choice never changes the lock
  });

  it("shows the pick, and presses the lock on and off", () => {
    const p = props({ picked: true, notificationType: "sms" });
    const view = render(<MoveNotificationSection {...p} />);
    expect(screen.getByRole("button", { name: "Text customer" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("move-text-required")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Lock from auto-dispatch" }));
    expect(p.setLocked).toHaveBeenLastCalledWith(true);
    view.rerender(<MoveNotificationSection {...p} locked />);
    fireEvent.click(screen.getByRole("switch", { name: "Lock from auto-dispatch" }));
    expect(p.setLocked).toHaveBeenLastCalledWith(false);
  });

  // The dark theme paints a switch's child spans as its knob; on this switch they are the words (blank in dark mode, 2026-12-25).
  it("is left out of every dark-theme knob rule", () => {
    render(<MoveNotificationSection {...props()} />);
    expect(screen.getByRole("switch")).toHaveAttribute("data-label-switch");
    const css = fs.readFileSync(path.join(process.cwd().replace(/\/client$/, ""), "client/src/styles/admin-dark.css"), "utf8");
    const rules = css.match(/\[role="switch"\][^{,]*/g);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toContain(":not([data-label-switch])");
  });

  it("without the guard the default is Don\u2019t text and nothing waits", () => {
    render(<MoveNotificationSection {...props({ service: {} })} />);
    expect(screen.getByRole("button", { name: "Don\u2019t text" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("move-text-required")).toBeNull();
  });

  it("the guard holds a moving save until a text choice is picked", () => {
    const service = { saveTimePromiseGuard: true };
    expect(moveTimePromiseBlocked({ service, moveNotifyOffered: true, picked: false })).toBe(true);
    expect(moveTimePromiseBlocked({ service, moveNotifyOffered: true, picked: true })).toBe(false);
    expect(moveTimePromiseBlocked({ service, moveNotifyOffered: false, picked: false })).toBe(false);
    expect(rescheduleTimePromiseBlocked({ service, picked: false })).toBe(true);
    expect(rescheduleTimePromiseBlocked({ service: {}, picked: false })).toBe(false);
  });
});
