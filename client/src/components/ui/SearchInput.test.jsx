// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchInput } from './SearchInput';

afterEach(cleanup);

describe('SearchInput', () => {
  it('marks an empty search box with the Waves face, a gray "Search" whatever the caller passes, an accessible name and no visible label', () => {
    const onChange = vi.fn();
    const { container } = render(
      <SearchInput value="" onChange={onChange} type="text" placeholder="Search invoices" />,
    );
    const box = screen.getByRole('searchbox', { name: 'Search' });
    expect(box).toHaveAttribute('type', 'search');
    expect(box).toHaveAttribute('enterkeyhint', 'search');
    expect(box).toHaveAttribute('placeholder', 'Search');
    expect(container.querySelector('label')).toBeNull();
    expect(container).toHaveTextContent('');
    const icon = container.querySelector('[data-icon="waves-face"]');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    fireEvent.change(box, { target: { value: 'overdue' } });
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('keeps the gray "Search" while the box is tapped, and still tells the screen', () => {
    const onFocus = vi.fn();
    const onBlur = vi.fn();
    render(<SearchInput value="" onChange={() => {}} onFocus={onFocus} onBlur={onBlur} />);
    const box = screen.getByRole('searchbox');
    fireEvent.focus(box);
    expect(box).toHaveAttribute('placeholder', 'Search');
    fireEvent.blur(box);
    expect(box).toHaveAttribute('placeholder', 'Search');
    expect(onFocus).toHaveBeenCalledOnce();
    expect(onBlur).toHaveBeenCalledOnce();
  });

  it('takes a specific name when a screen has more than one search', () => {
    render(<SearchInput aria-label="Customers search" value="" onChange={() => {}} />);
    expect(screen.getByRole('searchbox', { name: 'Customers search' })).toBeInTheDocument();
  });
});
