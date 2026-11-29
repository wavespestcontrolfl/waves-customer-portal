// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { formatElapsed } from "./useMicMeter";

describe("formatElapsed", () => {
  it("formats seconds as M:SS", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(5)).toBe("0:05");
    expect(formatElapsed(59)).toBe("0:59");
    expect(formatElapsed(60)).toBe("1:00");
    expect(formatElapsed(125)).toBe("2:05");
    expect(formatElapsed(-3)).toBe("0:00");
  });
});
