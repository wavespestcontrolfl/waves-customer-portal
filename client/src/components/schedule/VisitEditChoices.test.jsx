// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MoveStopChoice, RepeatSwitch } from './VisitEditChoices';

afterEach(cleanup);
const at = (name) => screen.getByRole('switch', { name });

it('a stop with two services always has one move chosen, whichever switch is turned', () => {
  const Harness = () => { const [value, setValue] = useState('together'); return <MoveStopChoice value={value} onChange={setValue} />; };
  render(<Harness />);
  const together = 'Move all of them together', separate = 'Separate: move only this service';
  for (const [tap, on, off] of [[separate, separate, together], [separate, together, separate], [together, separate, together], [together, together, separate]]) {
    fireEvent.click(at(tap));
    expect(at(on)).toBeChecked();
    expect(at(off)).not.toBeChecked();
  }
});

it('Repeat is a switch, locked on a visit that already has a series', () => {
  const onChange = vi.fn();
  const { rerender } = render(<RepeatSwitch on={false} onChange={onChange} />);
  fireEvent.click(at('Repeat'));
  expect(onChange).toHaveBeenCalledWith(true);
  rerender(<RepeatSwitch on disabled onChange={onChange} />);
  expect(at('Repeat')).toBeDisabled();
});
