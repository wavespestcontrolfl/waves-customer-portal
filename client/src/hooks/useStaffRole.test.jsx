// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { useCanHandleBilling } from './useStaffRole';

afterEach(() => { cleanup(); localStorage.clear(); });

const Probe = () => <span>{useCanHandleBilling() ? 'billing' : 'no billing'}</span>;
const show = (context, saved) => {
  localStorage.setItem('waves_admin_user', JSON.stringify(saved));
  render(<MemoryRouter><Routes><Route element={<Outlet context={context} />}><Route path="/" element={<Probe />} /></Route></Routes></MemoryRouter>);
};
const ON = { role: 'technician', canManageBilling: true };
const OFF = { role: 'technician' };

it.each([
  ['the field shell profile over the saved copy (off)', { techRole: 'technician', staffProfile: OFF }, ON, 'no billing'],
  ['the field shell profile over the saved copy (on)', { techRole: 'technician', staffProfile: ON }, OFF, 'billing'],
  ['the admin shell user over the saved copy', { user: OFF }, ON, 'no billing'],
  ['a verified role without a profile', { techRole: 'technician', staffProfile: null }, ON, 'no billing'],
  ['the saved copy outside both shells', null, ON, 'billing'],
])('uses %s', (_name, context, saved, text) => {
  show(context, saved);
  expect(screen.getByText(text)).toBeTruthy();
});
