// @vitest-environment jsdom
// Guard: every non-test component mounting its own DictationButton must mark its
// input/wrapper with `data-own-mic` so FocusedBoxMic never overlaps a second mic.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TipSection } from "../components/tech/FastCompleteParts";
import { isEligibleBox } from "../lib/dictationInsert";

vi.mock("../components/tech/DictationButton", () => ({
  default: () => React.createElement("button", { type: "button" }, "Dictate"),
}));

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      walk(full, out);
    } else if (/\.(jsx?|tsx?)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

afterEach(cleanup);

// A box's mic sits inside the box (owner 2026-12-24). AskBarTools and BoxWithTools put it there.
const INSIDE_ITS_OWN_WAY = [
  "components/schedule/NoTreatmentOption.jsx",
  "components/tech/ProjectFindingFieldInput.jsx",
  "components/tech/TapBar.jsx",
];
// Still beside the box. Take a screen off this list when its mic moves inside; never add one.
const STILL_BESIDE = [
  "components/dashboard/AiChartsPanel.jsx",
  "components/tech/FastCompleteParts.jsx",
  "components/tech/TechIntelligenceBar.jsx",
  "pages/admin/email/MessageEditor.jsx",
];

describe("DictationButton data-own-mic coverage guard", () => {
  it("every non-test file importing default DictationButton marks its field with data-own-mic", () => {
    const missing = [];
    for (const file of walk(SRC_ROOT)) {
      const src = fs.readFileSync(file, "utf8");
      if (!/import\s+DictationButton\s+from\s+["'][^"']*DictationButton["']/.test(src)) continue;
      if (!src.includes("data-own-mic")) {
        missing.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(missing).toEqual([]);
  });

  it("a new screen puts its mic inside the box", () => {
    const beside = walk(SRC_ROOT).filter((file) => {
      const src = fs.readFileSync(file, "utf8");
      return src.includes("<DictationButton") && !/<(AskBarTools|BoxWithTools)\b/.test(src);
    }).map((file) => path.relative(SRC_ROOT, file)).filter((file) => !INSIDE_ITS_OWN_WAY.includes(file));
    expect(beside.sort()).toEqual(STILL_BESIDE);
  });

  it("TipSection OwnTipField opts out of FocusedBoxMic when its own mic is mounted", () => {
    const baseProps = {
      library: { groups: [], more: [] },
      tipId: "",
      customTip: "Water lawn early morning.",
      locked: false,
      onPick: () => {},
      onCustom: () => {},
      allowCustom: true,
    };

    const { rerender } = render(React.createElement(TipSection, { ...baseProps, mic: { serviceId: "svc-1" } }));
    const withMicInput = screen.getByLabelText("Your own tip (one sentence)");
    expect(withMicInput.getAttribute("data-own-mic")).toBe("true");
    expect(isEligibleBox(withMicInput)).toBe(false);

    rerender(React.createElement(TipSection, { ...baseProps, mic: null }));
    const withoutMicInput = screen.getByLabelText("Your own tip (one sentence)");
    expect(withoutMicInput.getAttribute("data-own-mic")).toBeNull();
    expect(isEligibleBox(withoutMicInput)).toBe(true);
  });
});
