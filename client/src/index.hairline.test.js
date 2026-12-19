import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("directional .border-hairline divider rules", () => {
  const css = fs.readFileSync(path.resolve(HERE, "index.css"), "utf8");

  test("zeroes each non-requested edge when border-hairline pairs with directional utilities", () => {
    expect(css).toContain("border-top-width: 0;");
    expect(css).toContain("border-bottom-width: 0;");
    expect(css).toContain("border-left-width: 0;");
    expect(css).toContain("border-right-width: 0;");
  });

  test("preserves explicit edge-width utilities like border-l-2 alongside border-b border-hairline", () => {
    const leftRule = css.match(/\.border-hairline[^{]*\{[^}]*border-left-width:\s*0;[^}]*\}/);
    expect(leftRule).not.toBeNull();
    expect(leftRule[0]).toContain(":not(.border-l)");
    expect(leftRule[0]).toContain(":not(.border-l-2)");
    expect(leftRule[0]).toContain(":not(.border-l-4)");
    expect(leftRule[0]).toContain(":not(.border-x-2)");
    expect(leftRule[0]).toContain(':not([class*="border-l-["])');
  });

  test("never sets border-bottom-width on elements with border-b so last:border-b-0 still wins", () => {
    const bottomRule = css.match(/\.border-hairline[^{]*\{[^}]*border-bottom-width:\s*0;[^}]*\}/);
    expect(bottomRule).not.toBeNull();
    expect(bottomRule[0]).toContain(":not(.border-b)");
    expect(bottomRule[0]).toContain(":not(.border-b-2)");
  });
});
