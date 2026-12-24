// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SmsSendTiming from "./SmsSendTiming";

// 11:30 PM Eastern: tomorrow is the Eastern day after, not the UTC one.
beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-25T04:30:00Z"), toFake: ["Date"] }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const pickCustom = (customAt) => {
  const onCustomAt = vi.fn();
  render(<SmsSendTiming timing="now" customAt={customAt} onTiming={() => {}} onCustomAt={onCustomAt} />);
  fireEvent.change(screen.getByLabelText("Send timing"), { target: { value: "custom" } });
  return onCustomAt;
};

it("a custom time starts at tomorrow 8 AM Eastern", () => {
  expect(pickCustom("").mock.calls).toEqual([["2026-12-25T08:00"]]);
});

it("keeps a time already picked", () => {
  expect(pickCustom("2026-12-28T10:00")).not.toHaveBeenCalled();
});
