// @vitest-environment jsdom
// ui/Tabs: keyboard model + aria wiring. Guards the two regressions Codex
// caught on #4109: a dangling aria-controls when Tabs is a bare filter strip,
// and an unstable registerPanel that looped the TabPanel mount effect.
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Tabs, TabList, Tab, TabPanel } from './Tabs';

afterEach(cleanup);

function Harness({ withPanels = true, initial = 'a' }) {
  const [value, setValue] = useState(initial);
  return (
    <Tabs value={value} onValueChange={setValue}>
      <TabList>
        <Tab value="a">Alpha</Tab>
        <Tab value="b">Beta</Tab>
        <Tab value="c" disabled>Gamma</Tab>
      </TabList>
      {withPanels && <TabPanel value="a">Panel A</TabPanel>}
      {withPanels && <TabPanel value="b">Panel B</TabPanel>}
    </Tabs>
  );
}

describe('ui/Tabs', () => {
  it('removes overflow arrows when tabs fit the full navigation after widening', () => {
    const { container } = render(<Tabs value="a"><TabList scrollable><Tab value="a">Alpha</Tab><Tab value="b">Beta</Tab></TabList></Tabs>);
    const navigation = container.querySelector('.ui-tab-navigation'), strip = container.querySelector('.ui-tab-strip');
    let width = 320;
    Object.defineProperty(navigation, 'clientWidth', { get: () => width });
    Object.defineProperties(strip, { scrollWidth: { value: 500 }, clientWidth: { get: () => width - 88 } });
    fireEvent.scroll(strip);
    expect(screen.getByRole('button', { name: 'Scroll sections right' })).toBeInTheDocument();
    width = 520;
    fireEvent.scroll(strip);
    expect(screen.queryByRole('button', { name: 'Scroll sections right' })).toBeNull();
    width = 480;
    fireEvent.scroll(strip);
    expect(screen.getByRole('button', { name: 'Scroll sections right' })).toBeInTheDocument();
  });

  it('preserves manual scroll position across unrelated parent rerenders, and reveals newly selected tabs', () => {
    function DynamicTabs({ tick, active = 'a' }) {
      return (
        <Tabs value={active}>
          <TabList scrollable>
            <Tab value="a">Alpha ({tick})</Tab>
            <Tab value="b">Beta</Tab>
            <Tab value="c">Gamma</Tab>
          </TabList>
        </Tabs>
      );
    }
    const { container, rerender } = render(<DynamicTabs tick={1} active="a" />);
    const navigation = container.querySelector('.ui-tab-navigation');
    const strip = container.querySelector('.ui-tab-strip');
    Object.defineProperty(navigation, 'clientWidth', { configurable: true, get: () => 240 });
    Object.defineProperties(strip, {
      scrollWidth: { configurable: true, value: 520 },
      clientWidth: { configurable: true, value: 240 },
    });
    let scrollLeft = 0;
    Object.defineProperty(strip, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeft,
      set: (v) => { scrollLeft = v; },
    });
    strip.getBoundingClientRect = () => ({ left: 0, right: 240, top: 0, bottom: 44, width: 240, height: 44 });
    const alpha = screen.getByRole('tab', { name: 'Alpha (1)' });
    const gamma = screen.getByRole('tab', { name: 'Gamma' });
    alpha.getBoundingClientRect = () => ({ left: -scrollLeft, right: 90 - scrollLeft, top: 0, bottom: 44, width: 90, height: 44 });
    gamma.getBoundingClientRect = () => ({ left: 400 - scrollLeft, right: 500 - scrollLeft, top: 0, bottom: 44, width: 100, height: 44 });

    // User manually scrolls right to inspect later tabs while Alpha remains active.
    scrollLeft = 180;
    fireEvent.scroll(strip);
    expect(strip.scrollLeft).toBe(180);

    // Unrelated parent rerender (fresh children) must NOT snap scrollLeft back to Alpha.
    rerender(<DynamicTabs tick={2} active="a" />);
    expect(strip.scrollLeft).toBe(180);

    // Selecting an off-screen tab DOES reveal it cleanly inside the strip.
    rerender(<DynamicTabs tick={2} active="c" />);
    expect(strip.scrollLeft).toBeGreaterThan(180);
  });

  it('retains an opted-in draft while hidden, and discards it when the record changes', () => {
    function Draft() {
      const [draft, setDraft] = useState('');
      return <input aria-label="Visit notes" value={draft} onChange={(event) => setDraft(event.target.value)} />;
    }
    function Record({ customer, canBill = true }) {
      const [value, setValue] = useState('notes');
      return <Tabs key={customer} value={value} onValueChange={setValue}>
        <TabList><Tab value="notes">Notes</Tab>{canBill && <Tab value="billing">Billing</Tab>}</TabList>
        <TabPanel value="notes" keepMounted className="flex" style={{ display: 'flex' }}><Draft /></TabPanel>
        {canBill && <TabPanel value="billing" keepMounted><input aria-label="Billing draft" /></TabPanel>}
      </Tabs>;
    }
    const { rerender } = render(<Record customer="first" />);
    const notes = screen.getByRole('textbox', { name: 'Visit notes' });
    fireEvent.change(notes, { target: { value: 'Draft for the first customer' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Billing' }));
    const hiddenPanel = notes.closest('[role="tabpanel"]');
    expect(hiddenPanel).toHaveAttribute('hidden');
    expect(hiddenPanel).toHaveAttribute('inert');
    expect(hiddenPanel).toHaveStyle({ display: 'none' });
    expect(screen.queryByRole('textbox', { name: 'Visit notes' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
    expect(screen.getByRole('textbox', { name: 'Visit notes' })).toHaveValue('Draft for the first customer');
    expect(hiddenPanel).not.toHaveAttribute('inert');
    rerender(<Record customer="second" canBill={false} />);
    expect(screen.getByRole('textbox', { name: 'Visit notes' })).toHaveValue('');
    expect(screen.queryByLabelText('Billing draft')).toBeNull();
  });

  it('wires aria-controls / aria-labelledby only for tabs that have a panel, without re-render loops', () => {
    render(<Harness />);
    const alpha = screen.getByRole('tab', { name: 'Alpha' });
    const panel = screen.getByRole('tabpanel');
    expect(alpha).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', alpha.id);
    expect(alpha).toHaveAttribute('tabindex', '0');
    const beta = screen.getByRole('tab', { name: 'Beta' });
    expect(beta).toHaveAttribute('tabindex', '-1');
    // The inactive panel is not in the DOM, so its tab claims no aria-controls.
    expect(beta).not.toHaveAttribute('aria-controls');
    fireEvent.click(beta);
    const panelB = screen.getByRole('tabpanel');
    expect(beta).toHaveAttribute('aria-controls', panelB.id);
    expect(alpha).not.toHaveAttribute('aria-controls');
    expect(document.getElementById(beta.getAttribute('aria-controls'))).toBe(panelB);
  });

  it('claims no aria-controls when used as a bare filter strip', () => {
    render(<Harness withPanels={false} />);
    expect(screen.getByRole('tab', { name: 'Alpha' })).not.toHaveAttribute('aria-controls');
    expect(screen.queryByRole('tabpanel')).toBeNull();
  });

  it('moves focus and selection with Arrow / Home / End, skipping disabled tabs', () => {
    render(<Harness />);
    const alpha = screen.getByRole('tab', { name: 'Alpha' });
    const beta = screen.getByRole('tab', { name: 'Beta' });
    alpha.focus();
    fireEvent.keyDown(alpha, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(beta);
    expect(beta).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Panel B');
    fireEvent.keyDown(beta, { key: 'ArrowRight' }); // wraps past disabled Gamma
    expect(document.activeElement).toBe(alpha);
    fireEvent.keyDown(alpha, { key: 'End' });
    expect(document.activeElement).toBe(beta);
    fireEvent.keyDown(beta, { key: 'Home' });
    expect(document.activeElement).toBe(alpha);
  });
});
