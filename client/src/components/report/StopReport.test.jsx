// @vitest-environment jsdom
import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import PestReportV2Section from './pestV2/PestReportV2Section.jsx';
import { StopReportLead, StopServiceTitle } from './StopReport.jsx';

afterEach(cleanup);
const part = (name) => ({ token: name, name, data: { stopPart: true } });
const lead = (parts, paragraph = [{ text: 'We sprayed.', ownNote: false }, { text: 'We fed the lawn.', ownNote: true }]) => render(
  <StopReportLead data={{ stopReport: { paragraph, parts } }} firstName="Casey" serviceName="Quarterly Pest Control Service" date="Friday" cleanText={(text) => text.replace('We', 'we')} bondLines={() => []} />,
);

describe('the top of a stop report', () => {
  it('names every service once, and tidies every text but the technician\'s own note', () => {
    lead([part('Monthly Lawn Care Service'), part('Monthly Mosquito Control Service')]);
    expect(screen.getByRole('heading').textContent).toBe('Hi Casey, your Quarterly Pest Control, Monthly Lawn Care and Monthly Mosquito Control services are complete');
    expect(screen.getByText('we sprayed. We fed the lawn.')).toBeTruthy();
  });
  it('reads two visits already on one report as two services', () => {
    render(<StopReportLead data={{ stopReport: { parts: [], paragraph: [] } }} firstName="Casey" serviceName="Quarterly Pest Control Service and Rodent Bait Station Service" cleanText={String} bondLines={() => []} />);
    expect(screen.getByRole('heading').textContent).toBe('Hi Casey, your Quarterly Pest Control and Rodent Bait Station services are complete');
  });
  it('draws nothing on a report of one service', () => {
    expect(render(<><StopReportLead data={{}} cleanText={String} /><StopServiceTitle data={{}} name="Pest" /></>).container.innerHTML).toBe('');
  });
});

describe('a written pest report without titles', () => {
  const data = { status: { tone: 'good' }, aiSummary: { body: 'Call us if they come back.', plain: true }, expectations: { whatToExpect: { lines: ['A stock line.'] } } };
  it('prints its text, then the next visit, and no second "What to expect" card', () => {
    const { container } = render(<PestReportV2Section data={data} nextVisitLabel="Jan 25" reportSections={[{ key: 'whatsNext', title: null, paragraphs: ['Call us if they come back.'] }]} />);
    expect(container.textContent).toContain('Call us if they come back.Next visit: Jan 25');
    expect(container.textContent).not.toContain('A stock line.');
    expect(container.querySelector('h2, h3')).toBeNull();
  });
});
