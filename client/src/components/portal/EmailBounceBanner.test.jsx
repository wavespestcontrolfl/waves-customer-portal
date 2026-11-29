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

  test('shows bounced alert with masked email and opens account menu on click', () => {
    const onOpen = vi.fn();
    window.addEventListener('waves:open-account-menu', onOpen);
    render(<EmailBounceBanner emailBounce={{ bounced: true, maskedEmail: 'p***@example.com' }} />);
    expect(screen.getByTestId('email-bounce-banner')).toHaveTextContent('p***@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Update email' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    window.removeEventListener('waves:open-account-menu', onOpen);
  });
});
