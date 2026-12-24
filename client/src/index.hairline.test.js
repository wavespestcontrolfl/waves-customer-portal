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

describe("zero-specificity admin preflight resets", () => {
  const css = fs.readFileSync(path.resolve(HERE, "index.css"), "utf8");

  test("resets class-styled admin buttons at zero specificity and excludes tech-field", () => {
    const btnRule = css.match(/:where\(html\.admin-app,\s*\.admin-shell-v2\)\s*:where\(\s*button\[class\][^{]*\)\s*\{[^}]*\}/);
    expect(btnRule).not.toBeNull();
    expect(btnRule[0]).toContain(":not(.tech-field)");
    expect(btnRule[0]).toContain(":not(.tech-field-portal)");
    expect(btnRule[0]).toContain("appearance: none;");
    expect(btnRule[0]).toContain("background-color: transparent;");
    expect(btnRule[0]).toContain("border: 0;");
  });

  test("restores solid border-style with zero base width on admin Tailwind border utilities at zero specificity", () => {
    const borderRule = css.match(/:where\(html\.admin-app,\s*\.admin-shell-v2\)\s*:where\(\s*:is\([\s\S]*?\)\s*\{[^}]*\}/);
    expect(borderRule).not.toBeNull();
    expect(borderRule[0]).toContain(".border-t");
    expect(borderRule[0]).toContain(".border-b");
    expect(borderRule[0]).toContain(".border-l");
    expect(borderRule[0]).toContain(".border-r");
    expect(borderRule[0]).toContain(":not(.tech-field)");
    expect(borderRule[0]).toContain("border-width: 0;");
    expect(borderRule[0]).toContain("border-style: solid;");
    // Guard against accidentally placing :not(...) outside :where(...), which would raise specificity above Tailwind utilities.
    const selector = borderRule[0].slice(0, borderRule[0].indexOf("{")).trim();
    // Strip all balanced :where(...) groups; only whitespace should remain (strict (0, 0, 0) specificity).
    let stripped = selector;
    for (let i = 0; i < 4; i++) {
      let out = "";
      for (let pos = 0; pos < stripped.length; ) {
        if (stripped.startsWith(":where(", pos)) {
          let depth = 0;
          let j = pos + ":where".length;
          do {
            if (stripped[j] === "(") depth++;
            else if (stripped[j] === ")") depth--;
            j++;
          } while (j < stripped.length && depth > 0);
          pos = j;
        } else {
          out += stripped[pos++];
        }
      }
      stripped = out;
    }
    expect(stripped.trim()).toBe("");
  });
});

describe("staff sign-in page height", () => {
  const css = fs.readFileSync(path.resolve(HERE, "index.css"), "utf8");

  test("does not follow the keyboard or visual-viewport pan, which shook the page while pasting a code", () => {
    const rule = css.match(/html\.admin-app \.admin-auth-page \{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule[0]).toContain("min-height: 100dvh;");
    expect(rule[0]).not.toMatch(/var\(--(admin|vv|keyboard)-/);
  });
});
