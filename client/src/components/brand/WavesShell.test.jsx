// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import WavesShell from './WavesShell';

const realParent = Object.getOwnPropertyDescriptor(window, 'parent');
afterEach(() => { cleanup(); Object.defineProperty(window, 'parent', realParent); });

const renderInside = (parent) => {
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  render(<MemoryRouter><WavesShell><p>Report</p></WavesShell></MemoryRouter>);
  expect(screen.getByText('Report')).toBeInTheDocument();
};

it.each([
  ['on its own page', () => window, true],
  ['in a frame on a website', () => ({}), true],
  ['in a frame on the website account', () => ({ Capacitor: { isNativePlatform: () => false } }), true],
  ['in the app\'s report viewer', () => ({ Capacitor: { isNativePlatform: () => true } }), false],
])('top bar %s', (_where, parent, shown) => {
  renderInside(parent());
  expect(screen.queryAllByRole('navigation', { name: 'Waves' })).toHaveLength(shown ? 1 : 0);
});
