// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { PageErrorBoundary } from './App';

vi.mock('./lib/reportError', () => ({ reportError: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('an ordinary staff render failure uses the touch reload action and keeps the error visible', () => {
  vi.stubGlobal('location', { ...window.location, pathname: '/admin/dashboard' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function Broken() { throw new Error('Fixture rendering error'); }
  render(<PageErrorBoundary><Broken /></PageErrorBoundary>);
  expect(screen.getByRole('alert')).toHaveTextContent('Fixture rendering error');
  expect(screen.getByRole('button', { name: 'Reload Page' })).toHaveClass('ui-btn-primary', '!min-h-12');
});
