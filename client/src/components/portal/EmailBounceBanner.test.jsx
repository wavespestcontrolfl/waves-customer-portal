// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, test, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import EmailBounceBanner from './EmailBounceBanner';

describe('EmailBounceBanner', () => {
  afterEach(cleanup);

  test('renders nothing when emailBounce is absent or false', () => {
    const { container } = render(<EmailBounceBanner emailBounce={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test('shows bounced alert with masked email and opens account menu on click when editable, or fallback copy when disabled', () => {
    const onOpen = vi.fn();
    window.addEventListener('waves:open-account-menu', onOpen);
    const { rerender } = render(<EmailBounceBanner emailBounce={{ bounced: true, maskedEmail: 'p***@example.com' }} canEditEmail />);
    expect(screen.getByTestId('email-bounce-banner')).toHaveTextContent('p***@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Update email' }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    rerender(<EmailBounceBanner emailBounce={{ bounced: true, maskedEmail: 'p***@example.com' }} canEditEmail={false} />);
    expect(screen.queryByRole('button', { name: 'Update email' })).not.toBeInTheDocument();
    expect(screen.getByTestId('email-bounce-banner')).toHaveTextContent(/Call \(941\) 297-5749/);
    window.removeEventListener('waves:open-account-menu', onOpen);
  });
});
