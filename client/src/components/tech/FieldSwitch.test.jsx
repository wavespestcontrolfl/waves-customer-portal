// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useFastCompleteCloseGuard } from './FastCompleteParts';
import { FieldSwitch, FieldSwitchRow } from './FieldSwitch';

afterEach(cleanup);

function Row(props) {
  const [on, setOn] = useState(false);
  return <FieldSwitchRow label="Text customer" detail="One text" checked={on} onChange={setOn} {...props} />;
}

it('answers on the switch only: a tap on the words flips nothing', () => {
  render(<Row />);
  const box = screen.getByRole('switch', { name: 'Text customer' });
  fireEvent.click(screen.getByText('Text customer'));
  fireEvent.click(screen.getByText('One text'));
  expect(box).not.toBeChecked();
  fireEvent.click(box);
  expect(box).toBeChecked();
  expect(box).toHaveAccessibleDescription('One text');
});

it('a locked one stays as it is, and an unset one reads as off', () => {
  const onChange = vi.fn();
  render(<><FieldSwitch checked={undefined} onChange={onChange} disabled aria-label="Locked" /><FieldSwitch checked={undefined} onChange={onChange} aria-label="Unset" /></>);
  fireEvent.click(screen.getByRole('switch', { name: 'Locked' }));
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole('switch', { name: 'Unset' })).not.toBeChecked();
  fireEvent.click(screen.getByRole('switch', { name: 'Unset' }));
  expect(onChange).toHaveBeenCalledWith(true);
});

// The sheet asks before it drops work, and a switch turned is work like a word typed.
function Sheet({ onClose }) {
  const guard = useFastCompleteCloseGuard({ onClose });
  return <div onClickCapture={guard.frameProps.onClickCapture}><Row /><button type="button" onClick={guard.requestClose}>Leave</button></div>;
}

it('a switch turned in a visit sheet is unsaved work: leaving asks first', () => {
  const onClose = vi.fn();
  render(<Sheet onClose={onClose} />);
  fireEvent.click(screen.getByRole('switch', { name: 'Text customer' }));
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
  expect(onClose).not.toHaveBeenCalled();
  cleanup();
  render(<Sheet onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});
