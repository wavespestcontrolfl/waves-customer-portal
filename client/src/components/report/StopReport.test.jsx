// @vitest-environment jsdom
import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StopReportLead, StopServiceTitle } from './StopReport.jsx';

afterEach(cleanup);
const part = (name) => ({ token: name, name, data: { stopPart: true } });
const lead = (parts, paragraph = 'We sprayed. We fed the lawn.') => render(
  <StopReportLead data={{ stopReport: { paragraph, parts } }} firstName="Casey" serviceName="Quarterly Pest Control Service" date="Friday" cleanText={(text) => text} bondLines={() => []} />,
);

describe('the top of a stop report', () => {
  it('names every service once and prints the one paragraph without titles', () => {
    lead([part('Monthly Lawn Care Service'), part('Monthly Mosquito Control Service')]);
    expect(screen.getByRole('heading').textContent).toBe('Hi Casey, your Quarterly Pest Control, Monthly Lawn Care and Monthly Mosquito Control services are complete');
    expect(screen.getByText('We sprayed. We fed the lawn.')).toBeTruthy();
  });
  it('reads two visits already on one report as two services', () => {
    render(<StopReportLead data={{ stopReport: { parts: [], paragraph: '' } }} firstName="Casey" serviceName="Quarterly Pest Control Service and Rodent Bait Station Service" cleanText={String} bondLines={() => []} />);
    expect(screen.getByRole('heading').textContent).toBe('Hi Casey, your Quarterly Pest Control and Rodent Bait Station services are complete');
  });
  it('draws nothing on a report of one service', () => {
    expect(render(<><StopReportLead data={{}} cleanText={String} /><StopServiceTitle data={{}} name="Pest" /></>).container.innerHTML).toBe('');
  });
});
