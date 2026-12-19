// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import DispatchBoardLayout from './DispatchBoardLayout';

afterEach(cleanup);

describe('DispatchBoardLayout pane tabs', () => {
  it('uses the 14px label size and still switches panes', () => {
    render(<DispatchBoardLayout left={<div>left pane</div>} center={<div>center pane</div>} right={<div>right pane</div>} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Roster', 'Map', 'Alerts']);
    tabs.forEach((tab) => {
      expect(tab.className).toContain('text-14');
      expect(tab.className).not.toContain('text-12');
      expect(tab.className).toContain('border-0');
      expect(tab.className).toContain('border-b-2');
      expect(tab.className).toContain('bg-transparent');
      expect(tab.className).toContain('appearance-none');
    });
    expect(screen.getByRole('tab', { name: 'Map' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Alerts' }));
    expect(screen.getByRole('tab', { name: 'Alerts' })).toHaveAttribute('aria-selected', 'true');
  });

  it('sizes from the parent flex shell instead of hardcoded 100vh', () => {
    const { container } = render(
      <DispatchBoardLayout left={<div>left pane</div>} center={<div>center pane</div>} right={<div>right pane</div>} />,
    );
    const root = container.firstChild;
    expect(root.className).not.toContain('100vh');
    expect(root.className).toContain('flex-1');
    expect(root.className).toContain('h-full');
  });
});
