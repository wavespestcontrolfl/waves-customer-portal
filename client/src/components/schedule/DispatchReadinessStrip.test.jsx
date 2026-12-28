// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatchReadinessStrip from './DispatchReadinessStrip';
afterEach(cleanup);

describe('dispatch readiness', () => {
  it('opens the existing Job Card without invoking the appointment or drag action', () => {
    let focusedAtOpen = null;
    const open = vi.fn(() => { focusedAtOpen = document.activeElement; });
    const edit = vi.fn();
    const drag = vi.fn();
    render(<div onClick={edit} onPointerDown={drag}>
      <DispatchReadinessStrip readiness={{ issues: [{ status: 'hold', label: 'Weather hold' }, { status: 'unknown', label: 'Stock unverified' }] }} onOpen={open} />
    </div>);
    const button = screen.getByRole('button', { name: /Weather hold.*Stock unverified.*Open Job Card/ });
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
    expect(focusedAtOpen).toBe(button);
    expect(edit).not.toHaveBeenCalled();
    expect(drag).not.toHaveBeenCalled();
  });

  it('preserves the full accessible warning on a short appointment', () => {
    render(<DispatchReadinessStrip readiness={{ issues: [{ kind: 'stock', status: 'hold', label: 'Out of stock: Taurus SC' }] }} onOpen={() => {}} compact iconOnly />);
    const button = screen.getByRole('button', { name: 'Out of stock: Taurus SC. Open Job Card' });
    expect(button.title).toContain('Company stock is not a truck count');
  });

  // Truck kit: the tools exception from services/truck-kit.js
  // is a hold like stock or weather; the strip derives its state from the
  // issue list alone, so an appended hold reads as a hold.
  it('shows a missing truck tool as a hold', () => {
    render(<DispatchReadinessStrip readiness={{ issues: [{ kind: 'tools', status: 'hold', label: 'Truck lacks Moisture meter' }] }} onOpen={() => {}} />);
    const button = screen.getByRole('button', { name: 'Truck lacks Moisture meter. Open Job Card' });
    expect(button.className).toContain('text-alert-fg');
  });

  it('never turns an empty exception list into application clearance', () => {
    render(<DispatchReadinessStrip readiness={{ issues: [] }} onOpen={() => {}} />);
    expect(screen.getByRole('button').textContent).toBe('View Job Card');
  });

  // A rain caution keeps the dose, so it is not a hold: neutral, with a rain icon.
  it('renders a rain caution neutral, with a rain icon', () => {
    render(<DispatchReadinessStrip readiness={{ issues: [{ kind: 'weather', status: 'caution', label: 'Rain likely 2 pm · label: no spraying in rain' }] }} onOpen={() => {}} />);
    const button = screen.getByRole('button', { name: 'Rain likely 2 pm · label: no spraying in rain. Open Job Card' });
    expect(button.className).not.toContain('text-alert-fg');
    expect(button.querySelector('svg').getAttribute('class')).toContain('cloud-rain');
  });

  it('scrolls every product with a caution, words they share after the last name and differing words under each name', () => {
    const issue = (own) => ({ kind: 'weather', status: 'caution', label: 'Wind caution · Celsius WG, Blindside Herbicide', product: 'Celsius WG', words: 'Over 10.',
      several: [{ product: 'Celsius WG', words: 'Over 10.' }, { product: 'Blindside Herbicide', words: own }] });
    const open = vi.fn();
    const { rerender } = render(<DispatchReadinessStrip readiness={{ issues: [issue('Over 10.')] }} onOpen={open} />);
    expect(screen.getByTestId('caution-products').textContent).toBe('CelsiusBlindsideOver 10.'.repeat(2));
    expect(screen.getAllByText('Over 10.')[0].className).toContain('phone-gauge-title');
    fireEvent.click(screen.getByRole('button', { name: /Celsius.*Blindside.*Over 10\./ }));
    expect(open).toHaveBeenCalledOnce();
    rerender(<DispatchReadinessStrip readiness={{ issues: [issue('Over 15.')] }} onOpen={open} />);
    expect(screen.getByTestId('caution-products').textContent).toBe('CelsiusOver 10.BlindsideOver 15.'.repeat(2));
    rerender(<DispatchReadinessStrip readiness={{ issues: [issue('Over 10.')] }} onOpen={open} compact />);
    expect(screen.queryByTestId('caution-products')).toBeNull();
  });

  // Low is a reminder to order (owner 2026-12-21), not something to check before the visit.
  it('renders low stock neutral, with a package icon, and red as soon as another issue is a hold', () => {
    const low = { kind: 'stock', status: 'low', label: 'Low stock: LESCO Crosscheck Plus, 128 fl oz left' };
    const { rerender } = render(<DispatchReadinessStrip readiness={{ issues: [low] }} onOpen={() => {}} />);
    const button = screen.getByRole('button', { name: `${low.label}. Open Job Card` });
    expect(button.className).not.toContain('text-alert-fg');
    expect(button.querySelector('svg').getAttribute('class')).toContain('lucide-package');
    rerender(<DispatchReadinessStrip readiness={{ issues: [low, { kind: 'plan', status: 'hold', label: 'No grass type on file' }] }} onOpen={() => {}} />);
    expect(screen.getByRole('button').className).toContain('text-alert-fg');
    expect(screen.getByRole('button').querySelector('svg').getAttribute('class')).toContain('alert-triangle');
  });

  it('says what makes it red first, and keeps the order of the rest', () => {
    const issues = [{ status: 'unknown', label: 'Stock unverified' }, { status: 'unknown', label: 'No carrier rate' }, { status: 'hold', label: 'No lawn size on file' }, { status: 'hold', label: 'Truck lacks Soil probe' }];
    render(<DispatchReadinessStrip readiness={{ issues }} onOpen={() => {}} compact />);
    expect(screen.getByRole('button').textContent).toBe('No lawn size on file · Truck lacks Soil probe · Stock unverified · No carrier rate');
    expect(issues[0].label).toBe('Stock unverified');
  });

  it('renders missing evidence as a neutral unknown', () => {
    render(<DispatchReadinessStrip readiness={{ issues: [{ status: 'unknown', label: 'Weather unknown' }] }} onOpen={() => {}} />);
    const button = screen.getByRole('button', { name: 'Weather unknown. Open Job Card' });
    expect(button.className).not.toContain('text-alert-fg');
    expect(button.querySelector('svg')).not.toBeNull();
  });
});
