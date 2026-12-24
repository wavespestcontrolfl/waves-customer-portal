// @vitest-environment jsdom
// The Tips, Blog post and text bars: the title shows inside the bar, and what the mic hears lands the way the bar is used.
import React, { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('./DictationButton', () => ({
  default: ({ title, onAppend, onActiveChange }) => <button type="button" title={title} onFocus={() => onActiveChange(true)} onClick={() => onAppend('ghost ants.')}>mic</button>,
}));
const { default: TapBar } = await import('./TapBar');

afterEach(cleanup);

function Bar(props) {
  const [value, setValue] = useState(props.start || '');
  return <TapBar title="Tips" label="Search tips" value={value} onChange={setValue} {...props} />;
}

test('the title is the bar\'s own hint, and the mic is named apart from the box', () => {
  render(<Bar />);
  expect(screen.getByLabelText('Search tips').getAttribute('placeholder')).toBe('Tips');
  expect(screen.getByTitle('Talk: Tips')).toBeTruthy();
});

test('a search takes the spoken words without their full stop', () => {
  render(<Bar />);
  fireEvent.click(screen.getByTitle('Talk: Tips'));
  expect(screen.getByLabelText('Search tips').value).toBe('ghost ants');
});

test('a text bar adds the spoken words after what is typed', () => {
  render(<Bar multiline start="Saw " />);
  fireEvent.click(screen.getByTitle('Talk: Tips'));
  expect(screen.getByLabelText('Search tips').value).toBe('Saw ghost ants.');
});

test('the mic stays in sight while it works', () => {
  render(<Bar />);
  const tools = screen.getByTitle('Talk: Tips').closest('.tech-tap-tools');
  expect(tools.getAttribute('data-keep')).toBeNull();
  fireEvent.focus(screen.getByTitle('Talk: Tips'));
  expect(tools.getAttribute('data-keep')).toBe('true');
});
