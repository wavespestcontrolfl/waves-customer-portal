// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import BigJobDurationWarning from './BigJobDurationWarning';

afterEach(cleanup);

describe('BigJobDurationWarning', () => {
  it('warns when a big variable-duration job is set to 60 minutes or less', () => {
    render(<BigJobDurationWarning serviceType="Rodent Exclusion Service" durationMinutes={60} />);
    const el = screen.getByTestId('big-job-duration-warning');
    expect(el).toHaveTextContent(/over 60 min/i);
  });

  it('hides once big-job duration is raised above 60 minutes', () => {
    render(<BigJobDurationWarning serviceType="Bed Bug Treatment Service" durationMinutes={120} />);
    expect(screen.queryByTestId('big-job-duration-warning')).toBeNull();
  });

  it('does not warn on routine services at 60 minutes', () => {
    render(<BigJobDurationWarning serviceType="Quarterly Pest Control Service" durationMinutes={60} />);
    expect(screen.queryByTestId('big-job-duration-warning')).toBeNull();
  });
});
