// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import '@testing-library/jest-dom/vitest';
import EquipmentSection from './EquipmentSection';

const RIG = { key: 'lawn_rig', name: 'Honda and Udor pump', photo: 'data:image/webp;base64,cmln', steps: [
  { title: 'Settings', rows: [['Pressure while spraying', 'Not tested']] },
  { title: 'Safety', lines: ['Run it outside only.'] },
  { title: 'Start', lines: ['Check the gas.', 'Turn the fuel on.'], ordered: true },
] };
const FLASHLIGHT = { key: 'flashlight', name: 'Flashlight', photo: 'data:image/webp;base64,bGlnaHQ=', note: 'Optional' };

it('opens how to run a piece with steps, and only enlarges the picture of one without', () => {
  render(<EquipmentSection gear={[RIG, FLASHLIGHT]} />);
  expect(screen.queryByRole('button', { name: 'Enlarge picture of Honda and Udor pump' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Enlarge picture of Flashlight' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /^Honda and Udor pump/ }));
  const page = within(screen.getByRole('dialog', { name: 'Honda and Udor pump' }));
  expect(page.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Settings', 'Safety', 'Start']);
  expect(page.getByText('Pressure while spraying').closest('li')).toHaveTextContent('Not tested');
  expect(within(page.getByRole('region', { name: 'Start' })).getByRole('list').tagName).toBe('OL');
  fireEvent.click(page.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows nothing when the visit has no equipment', () => {
  const { container } = render(<EquipmentSection gear={[]} />);
  expect(container).toBeEmptyDOMElement();
});
