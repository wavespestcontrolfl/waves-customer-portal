/**
 * DEV HARNESS — the real AppointmentPage, with fictional data.
 * /preview-appointment.html (&day=1: the customer's whole day; &state=cancelled; &early=1: 72 hours out, hours withheld; &nests=0 or a count: the mud dauber nests row)
 * Fetch stays in this browser. Not imported by the production entry point or build.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '../index.css';
import '../styles/brand-tokens.css';
import AppointmentPage from '../pages/AppointmentPage';
import { etDateString } from '../lib/timezone';

const TOKEN = 'b'.repeat(64);
const params = new URLSearchParams(window.location.search);
const early = Boolean(params.get('early'));
const hour = (label) => (early ? null : label);
const payload = {
  state: params.get('state') || 'upcoming',
  service: { type: 'Quarterly Pest Control' },
  appointment: { date: etDateString(new Date(Date.now() + (early ? 3 : 1) * 86400000)), windowStart: early ? null : '08:00', arrivalWindow: hour('8:00 AM - 10:00 AM'), day_only: early },
  isTomorrow: !early,
  confirmed: true,
  confirmable: false,
  tech: { firstName: 'Alex', photoUrl: null, sameAsLastVisit: true },
  plan: { isRecurring: true, collectiveAnchor: false },
  weather: { rainChance: 15, stormy: false },
  rescheduleToken: TOKEN,
  canMoveOnline: true,
  calendarEligible: true,
  ...(params.get('nests') ? { nests: { count: Number(params.get('nests')) || 0, unitPrice: 10, max: 20 } } : {}),
  ...(params.get('day') ? {
    dayVisits: [
      { address: '1200 Sample Lane', service: 'Quarterly Pest Control', arrivalWindow: hour('8:00 AM - 10:00 AM'), dayOnly: early, state: 'scheduled', thisVisit: true },
      { address: '48 Example Court Unit 2', service: 'Quarterly Pest Control', arrivalWindow: hour('9:00 AM - 11:00 AM'), dayOnly: early, state: 'scheduled', thisVisit: false },
      { address: '315 Placeholder Avenue Northeast', service: 'Lawn Care', arrivalWindow: hour('2:00 PM - 4:00 PM'), dayOnly: early, state: 'scheduled', thisVisit: false },
    ].filter((v) => params.get('state') !== 'cancelled' || !v.thisVisit),
  } : {}),
};

const realFetch = window.fetch.bind(window);
window.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
  const known = url.pathname === `/api/public/appointment/${TOKEN}`;
  if (!known && !url.pathname.startsWith('/api/') && url.origin === window.location.origin) return realFetch(input, options);
  if (url.pathname === `/api/public/appointment/${TOKEN}/nests`) {
    payload.nests = { ...payload.nests, count: JSON.parse(options.body).count };
    return new Response(JSON.stringify({ nests: payload.nests }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(known ? payload : { error: 'Preview endpoint not mocked' }), {
    status: known ? 200 : 404, headers: { 'Content-Type': 'application/json' },
  });
};

ReactDOM.createRoot(document.getElementById('root')).render(
  <MemoryRouter initialEntries={[`/appointment/${TOKEN}`]}>
    <Routes><Route path="/appointment/:token" element={<AppointmentPage />} /></Routes>
  </MemoryRouter>,
);
