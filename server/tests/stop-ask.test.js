// Ask Waves on a stop of several services: a safety answer covers them all, and one report's answer reads as before.
const mockAi = jest.fn();
jest.mock('../services/service-report/report-ask-ai', () => ({ ...jest.requireActual('../services/service-report/report-ask-ai'), answerReportQuestionWithAI: (...args) => mockAi(...args) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { answerStopQuestion } = require('../services/service-report/stop-ask');
const { routeServiceReportQuestion } = require('../services/service-report/report-assistant');

const report = (name, serviceLine, reentry, extra = {}) => ({
  name, service: { id: name },
  data: { serviceLine, serviceType: name, visitOutcome: 'completed', applications: [], findings: [], dynamicContext: { reentry: { customerSummary: reentry } }, ...extra },
});
const PEST = report('Quarterly Pest Control', 'pest', 'Exterior ready at 9:46 PM.');
const LAWN = report('Monthly Lawn Care', 'lawn', 'Lawn ready at 11:15 PM.');
const alone = ({ data }, question) => routeServiceReportQuestion({ question, data, nextAppointment: null }).answer;

describe('answerStopQuestion', () => {
  beforeEach(() => { mockAi.mockReset(); delete process.env.GATE_REPORT_ASK_AI; });

  test('re-entry is answered for every service, also when the question names one', async () => {
    const question = 'When can my dog go on the grass?';
    expect(alone(PEST, question)).not.toBe(alone(LAWN, question));
    const { topic, answer } = await answerStopQuestion([PEST, LAWN], question, jest.fn());
    expect(topic).toBe('reentry');
    expect(answer).toContain(`Quarterly Pest Control: ${alone(PEST, question)}`);
    expect(answer).toContain(`Monthly Lawn Care: ${alone(LAWN, question)}`);
  });

  test('one service: its own answer, without its name', async () => {
    const question = 'When can we go outside?';
    expect((await answerStopQuestion([PEST], question, jest.fn())).answer).toBe(alone(PEST, question));
  });

  test('the same answer from each service is given once', async () => {
    const question = 'When can we go outside?';
    const twin = { ...PEST, name: 'Monthly Mosquito Control' };
    expect((await answerStopQuestion([PEST, twin], question, jest.fn())).answer).toBe(alone(PEST, question));
  });

  test('a question no rule covers goes to the service it names, with that report\'s facts and budget', async () => {
    process.env.GATE_REPORT_ASK_AI = 'true';
    mockAi.mockImplementation(async ({ data }, { takeBudget }) => { await takeBudget(); return { answer: `from ${data.serviceLine}` }; });
    const budget = jest.fn(async () => true);
    expect((await answerStopQuestion([PEST, LAWN], 'Tell me about sedge', budget)).answer).toBe('from lawn');
    expect(budget.mock.calls).toEqual([[LAWN.service]]);
  });

  test('an exposure question gets the fixed medical answer alone', async () => {
    process.env.GATE_REPORT_ASK_AI = 'true';
    const { answer } = await answerStopQuestion([PEST, LAWN], 'My son swallowed some of the spray', jest.fn());
    expect(answer).toContain(require('../services/service-report/report-ask-ai').MEDICAL_EXPOSURE_ANSWER);
    expect(mockAi).not.toHaveBeenCalled();
  });
});
