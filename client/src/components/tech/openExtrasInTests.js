// For suites about what stands in a closeout's Extras row, not about the row (CloseoutExtras.test.jsx): each closed
// row is tapped open as it appears. One with something to answer opens itself, so it is left alone.
import { afterEach, beforeEach } from 'vitest';
import { fireEvent } from '@testing-library/react';

const openExtras = () => document.querySelectorAll('.tech-extras-row[aria-expanded="false"]').forEach((row) => {
  if (!/\d needs? an answer/.test(row.textContent)) fireEvent.click(row);
});

export function keepExtrasOpen() {
  let observer = null;
  beforeEach(() => {
    observer = new MutationObserver(openExtras);
    observer.observe(document.body, { childList: true, subtree: true });
  });
  afterEach(() => observer.disconnect());
}
