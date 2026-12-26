// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import SameStopCard from './SameStopCard.jsx';

afterEach(cleanup);
const data = { sameStopServices: [{ name: 'Lawn Care', reportPath: '/report/abc' }, { name: 'Mosquito Control', reportPath: null }] };

test('links each finished service to its report and says which one is still in progress', () => {
  render(<SameStopCard data={data} mode="live" />);
  expect(screen.getAllByRole('link').map((link) => [link.getAttribute('aria-label'), link.getAttribute('href')])).toEqual([['Lawn Care report', '/report/abc']]);
  expect(screen.getByText('In progress').parentElement.textContent).toContain('Mosquito Control');
});

test.each([['a printed report', data, 'pdf'], ['a report with no other service', {}, 'live']])('draws nothing on %s', (_label, value, mode) => {
  expect(render(<SameStopCard data={value} mode={mode} />).container.innerHTML).toBe('');
});
