// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import EmailBody from "./EmailBody";

afterEach(cleanup);
const report = (source, data) => act(() => { window.dispatchEvent(new MessageEvent("message", { source, data })); });

it("keeps a stranger's HTML out of the portal, and lets only our own script run", () => {
  render(<EmailBody html="<p>Hello</p><script>steal()</script>" />);
  const frame = screen.getByTitle("Email body"), doc = frame.getAttribute("srcdoc");
  expect(frame.getAttribute("sandbox").split(" ")).not.toContain("allow-same-origin");
  const nonce = doc.match(/script-src 'nonce-([0-9a-f]{32})'/)[1];
  // The policy comes before anything that could run.
  expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<script"));
  expect(doc.split(`<script nonce="${nonce}">`)).toHaveLength(2);
  cleanup();
  render(<EmailBody html="<p>Hello</p>" />);
  expect(screen.getByTitle("Email body").getAttribute("srcdoc")).not.toContain(nonce);
});

it("grows to the height its own frame reports, and ignores every other sender", () => {
  render(<><EmailBody html="<p>One</p>" title="One" /><EmailBody html="<p>Two</p>" title="Two" /></>);
  const one = screen.getByTitle("One"), two = screen.getByTitle("Two"), estimate = two.style.height;
  report(one.contentWindow, { emailHeight: 1234 });
  expect(one.style.height).toBe("1234px");
  expect(two.style.height).toBe(estimate);
  report(window, { emailHeight: 5 });
  for (const bad of [null, {}, { emailHeight: "9px" }, { emailHeight: -1 }, { emailHeight: Infinity }]) report(one.contentWindow, bad);
  expect(one.style.height).toBe("1234px");
  report(one.contentWindow, { emailHeight: 1e9 });
  expect(one.style.height).toBe("30000px");
});
