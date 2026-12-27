// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../hooks/useFeatureFlag', () => ({ refetchFlags: vi.fn(async () => ({})) }));

import AdminChangePasswordPage from '../../pages/AdminChangePasswordPage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('each password box has its own eye, which never submits the form', () => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn());
  render(<MemoryRouter><AdminChangePasswordPage /></MemoryRouter>);
  const types = () => ['Current password', 'New password', 'Confirm new password'].map((label) => screen.getByLabelText(label).type);
  expect(types()).toEqual(['password', 'password', 'password']);
  fireEvent.click(screen.getAllByRole('button', { name: 'Show password' })[1]);
  expect(types()).toEqual(['password', 'text', 'password']);
  fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
  expect(types()).toEqual(['password', 'password', 'password']);
  expect(fetch).not.toHaveBeenCalled();
});
