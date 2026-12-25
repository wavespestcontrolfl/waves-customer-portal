// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import SafeMarkdown, { markdownSections } from './SafeMarkdown';

const require = createRequire(import.meta.url);
const { renderSource } = require('../../../server/services/staff-document-source');

afterEach(cleanup);

function summarizeDom(root) {
  const headings = [...root.querySelectorAll('h3, [role="heading"]')].map((el) => el.textContent.trim());
  const strongs = [...root.querySelectorAll('strong')].map((el) => el.textContent);
  const ems = [...root.querySelectorAll('em')].map((el) => el.textContent);
  const codes = [...root.querySelectorAll('code')].map((el) => el.textContent);
  const links = [...root.querySelectorAll('a')].map((el) => ({ text: el.textContent, href: el.getAttribute('href') }));
  const nestedUlItems = [...root.querySelectorAll('li > ul > li')].map((el) => el.textContent);
  const nestedOlItems = [...root.querySelectorAll('li > ol > li')].map((el) => ({ text: el.textContent, value: el.value }));
  const tableRows = [...root.querySelectorAll('table tr')].map((tr) =>
    [...tr.querySelectorAll('th, td')].map((cell) => ({
      text: cell.textContent,
      breaks: cell.querySelectorAll('br').length,
    })),
  );
  const dangerous = root.querySelectorAll('script, img, iframe').length;
  return { headings, strongs, ems, codes, links, nestedUlItems, nestedOlItems, tableRows, dangerous };
}

describe('markdownSections', () => {
  it('cuts a text at its headings, and a list into its points', () => {
    const sections = markdownSections('Short **rules**.\n\n## 1. *Order* of `work`\n\n- **Knock:** first\n  - then walk\n- Sweep webs\n\n---\n\n2. Second step\n\n### Empty');
    render(sections.map(([heading, points]) => <ul key={heading} aria-label={heading || 'Opening'}>{points.map((point, i) => <li key={i} data-testid="point">{point}</li>)}</ul>));
    const points = (name) => within(screen.getByRole('list', { name })).queryAllByTestId('point').map((point) => point.textContent);
    expect(sections.map(([heading]) => heading)).toEqual(['', '1. Order of work', 'Empty']);
    expect(points('Opening')).toEqual(['Short rules.']);
    expect(points('1. Order of work')).toEqual(['Knock: firstthen walk', 'Sweep webs', '2. Second step']);
    expect(points('Empty')).toEqual([]);
  });

  it('has none for an empty text', () => expect(markdownSections('')).toEqual([]));
});

describe('SafeMarkdown', () => {
  it('keeps each clause number of a numbered list, across a blank line too', () => {
    const { container } = render(<SafeMarkdown markdown={'1. Hours\n\n2. Pay\n3. Pay day\n\n7) Notice'} />);
    const items = [...container.querySelectorAll('ol li')];
    expect(items.map((li) => li.textContent)).toEqual(['Hours', 'Pay', 'Pay day', 'Notice']);
    expect(items.map((li) => li.value)).toEqual([1, 2, 3, 7]);
  });

  it('renders headings, lists and bold as elements', () => {
    const { container } = render(
      <MemoryRouter>
        <SafeMarkdown markdown={'# Offer\n\nStart **Monday**.\n\n- one\n- two\n\n1. first'} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Offer' })).toBeInTheDocument();
    expect(container.querySelector('strong')).toHaveTextContent('Monday');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(1);
  });

  it('drops a trailing heading anchor and links only https targets', () => {
    const { container } = render(
      <SafeMarkdown markdown={'## 3. Pay {#pay}\n\nSee [terms](https://example.com/t) or [bad](http://example.com).'} />,
    );
    expect(screen.getByRole('heading', { name: '3. Pay' })).toBeInTheDocument();
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('a')).toHaveAttribute('href', 'https://example.com/t');
    expect(container).toHaveTextContent('[bad](http://example.com)');
  });

  it('never turns raw HTML or an unsafe link into elements', () => {
    const { container } = render(
      <MemoryRouter>
        <SafeMarkdown markdown={'<img src=x onerror=alert(1)> <script>alert(1)</script>\n\n[click](javascript:alert(1))'} />
      </MemoryRouter>,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent('<script>alert(1)</script>');
    expect(container).toHaveTextContent('[click](javascript:alert(1))');
  });

  it('renders markdown pipe tables as accessible HTML tables', () => {
    const { container } = render(
      <SafeMarkdown markdown={'| Week | Pay |\n|---|---|\n| Slow | **$920** |\n| Strong | $1,210 |'} />,
    );
    expect(container.querySelectorAll('table thead th')).toHaveLength(2);
    expect(container.querySelectorAll('table tbody tr')).toHaveLength(2);
    expect(container.querySelector('table tbody strong')).toHaveTextContent('$920');
  });

  it('preserves escaped pipes inside markdown table cells without dropping trailing cells', () => {
    const { container } = render(
      <SafeMarkdown markdown={'| Rule | Formula | Notes |\n|---|---|---|\n| Pay | $23/hr \\| 22% | Final cell |'} />,
    );
    const cells = [...container.querySelectorAll('table tbody td')].map((td) => td.textContent);
    expect(cells).toEqual(['Pay', '$23/hr | 22%', 'Final cell']);
  });

  it('falls back to literal text when a table exceeds the rendered cell budget', () => {
    const headers = Array.from({ length: 10 }, (_, i) => `C${i}`).join(' | ');
    const sep = Array.from({ length: 10 }, () => '---').join(' | ');
    const rows = Array.from({ length: 105 }, () => '| x |').join('\n');
    const { container } = render(<SafeMarkdown markdown={`| ${headers} |\n| ${sep} |\n${rows}`} />);
    expect(container.querySelector('table')).toBeNull();
    expect(container).toHaveTextContent('C0 | C1');
  });

  it('falls back to literal text when a body row has more cells than the header row', () => {
    const { container } = render(
      <SafeMarkdown markdown={'| A | B |\n|---|---|\n| 1 | 2 | kept-third-cell |'} />,
    );
    expect(container.querySelector('table')).toBeNull();
    expect(container).toHaveTextContent('kept-third-cell');
  });

  it('renders inline code, italic, stepped headings, one-level nested lists, and table <br> breaks safely', () => {
    const md = [
      '# Top Heading',
      '## Section Heading {#sec}',
      '### Sub Heading',
      'Use **`CODE-A`** and *(see `CODE-B`)* plus `**raw**` and 2 * 3 * 4.',
      '',
      '- Parent bullet',
      '  - Child bullet one',
      '  - Child bullet two',
      '- Second parent',
      '',
      '1. First step',
      '   - Nested note',
      '2. Second step',
      '',
      '| Task | Steps |',
      '|---|---|',
      '| Prep | **One:** check<br>**Two:** keep `<br>` literal<br /><br onclick="alert(1)"> |',
    ].join('\n');
    const { container } = render(<SafeMarkdown markdown={md} />);
    expect(screen.getByRole('heading', { name: 'Top Heading' })).toHaveAttribute('aria-level', '3');
    expect(screen.getByRole('heading', { name: 'Section Heading' })).toHaveAttribute('aria-level', '4');
    expect(screen.getByRole('heading', { name: 'Sub Heading' })).toHaveAttribute('aria-level', '5');
    expect([...container.querySelectorAll('code')].map((c) => c.textContent)).toEqual([
      'CODE-A',
      'CODE-B',
      '**raw**',
      '<br>',
    ]);
    expect(container.querySelector('strong code')).toHaveTextContent('CODE-A');
    expect(container.querySelector('em code')).toHaveTextContent('CODE-B');
    expect(container).toHaveTextContent('2 * 3 * 4.');
    expect([...container.querySelectorAll('ul > li > ul > li')].map((li) => li.textContent)).toEqual([
      'Child bullet one',
      'Child bullet two',
    ]);
    expect([...container.querySelectorAll('ol > li > ul > li')].map((li) => li.textContent)).toEqual(['Nested note']);
    const td = container.querySelector('table tbody td:nth-child(2)');
    expect(td.querySelectorAll('br')).toHaveLength(2);
    expect(td).toHaveTextContent('<br onclick="alert(1)">');
  });

  it('matches the server staff-document engine structure on a shared synthetic document', () => {
    const syntheticBody = [
      '### Pre-route check',
      'Read **`GEAR-01`** and *(check `ITEM-02`)* before using [guide](https://example.invalid/guide). Keep `**plain**` and `<img src=x>` literal.',
      '',
      '- Main checklist item',
      '  - Nested detail alpha with `TAG-1`',
      '  - Nested detail beta',
      '- Second checklist item',
      '  1. First sub-step',
      '  2. Second sub-step',
      '',
      '1. Step one',
      '   - Supporting note',
      '2. Step two',
      '',
      '| Step | Instruction |',
      '|---|---|',
      '| Mix | **Wear:** goggles<br>**Check:** `<br>` tag<br><script>alert(1)</script> |',
    ].join('\n');

    const serverOut = renderSource(
      {
        title: 'Synthetic Guide',
        body: `## Routine {#routine}\n${syntheticBody}`,
        metadata: { owner_role: 'Operations Lead', review_on: '2027-06-30', citations: [], fields: [] },
      },
      {
        pay_frequency: 'weekly',
        pay_schedule: 'QA',
        pto_accrual: [{ after_years: 0, hours_per_year: 40 }],
        paid_holidays: [],
        unpaid_holidays: [],
        equipment_deduction_terms: 'QA',
      },
    );
    const serverHost = document.createElement('div');
    serverHost.innerHTML = serverOut.sections[0].html;

    const { container: clientHost } = render(<SafeMarkdown markdown={syntheticBody} />);

    expect(summarizeDom(clientHost)).toEqual(summarizeDom(serverHost));
    expect(summarizeDom(serverHost).dangerous).toBe(0);
    expect(summarizeDom(serverHost).headings).toEqual(['Pre-route check']);
    expect(summarizeDom(serverHost).nestedUlItems).toEqual([
      'Nested detail alpha with TAG-1',
      'Nested detail beta',
      'Supporting note',
    ]);
    expect(summarizeDom(serverHost).nestedOlItems).toEqual([
      { text: 'First sub-step', value: 1 },
      { text: 'Second sub-step', value: 2 },
    ]);
  });
});
