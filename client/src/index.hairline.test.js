import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("directional .border-hairline divider rules", () => {
  const css = fs.readFileSync(path.resolve(HERE, "index.css"), "utf8");

  test("zeroes non-requested edges when border-hairline pairs with a directional border", () => {
    expect(css).toMatch(/\.border-b\.border-hairline:not\(\.border-t\):not\(\.border-l\):not\(\.border-r\)\s*\{[^}]*border-top-width:\s*0;[^}]*border-right-width:\s*0;[^}]*border-left-width:\s*0;/);
    expect(css).toMatch(/\.border-t\.border-hairline:not\(\.border-b\):not\(\.border-l\):not\(\.border-r\)\s*\{[^}]*border-right-width:\s*0;[^}]*border-bottom-width:\s*0;[^}]*border-left-width:\s*0;/);
    expect(css).toMatch(/\.border-l\.border-hairline:not\(\.border-t\):not\(\.border-b\):not\(\.border-r\)\s*\{[^}]*border-top-width:\s*0;[^}]*border-right-width:\s*0;[^}]*border-bottom-width:\s*0;/);
    expect(css).toMatch(/\.border-r\.border-hairline:not\(\.border-t\):not\(\.border-b\):not\(\.border-l\)\s*\{[^}]*border-top-width:\s*0;[^}]*border-bottom-width:\s*0;[^}]*border-left-width:\s*0;/);
  });

  test("preserves last:border-b-0 override by never setting border-bottom-width on .border-b.border-hairline", () => {
    const match = css.match(/\.border-b\.border-hairline[^{]*\{([^}]*)\}/);
    expect(match).not.toBeNull();
    expect(match[1]).not.toMatch(/border-bottom-width/);
  });
});
