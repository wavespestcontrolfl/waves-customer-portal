// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchInput } from './SearchInput';

afterEach(cleanup);

describe('SearchInput', () => {
  it('is a magnifier-only search box with accessible name, no placeholder, and no visible label', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SearchInput value="" onChange={onChange} type="text" placeholder="Search invoices" />,
    );
    const box = screen.getByRole('searchbox', { name: 'Search' });
    expect(box).toHaveAttribute('type', 'search');
    expect(box).toHaveAttribute('enterkeyhint', 'search');
    expect(box).not.toHaveAttribute('placeholder');
    expect(container.querySelector('label')).toBeNull();
    expect(container).toHaveTextContent('');
    const icon = container.querySelector('svg');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    fireEvent.change(box, { target: { value: 'overdue' } });
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('takes a specific name when a screen has more than one search', () => {
    render(<SearchInput aria-label="Customers search" value="" onChange={() => {}} />);
    expect(screen.getByRole('searchbox', { name: 'Customers search' })).toBeInTheDocument();
  });

  it('draws the microphone inside the search bar', () => {
    render(<SearchInput mic={<button type="button">Dictate search</button>} />);
    const box = screen.getByRole('searchbox', { name: 'Search' });
    expect(box.parentElement).toContainElement(screen.getByRole('button', { name: 'Dictate search' }));
    expect(box).toHaveClass('!pr-12');
  });
});
