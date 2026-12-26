/**
 * Intelligence Bar: a chart in the answer (owner 2026-12-25)
 * server/services/intelligence-bar/chart-tools.js
 *
 * make_chart runs the chart builder's own read-only query and shows the chart under the operator's question. The rows go
 * to the screen only: the model is told that a chart was shown and never sees a number, so it can never misstate one. The
 * headline is written on the screen from those rows (client: components/dashboard/asked-chart.js).
 *
 * Admin only, and only for a person whose dashboard-ai-charts feature is on. The route opens a request() for each question;
 * without one (a direct /execute call, a technician, the feature off) the tool refuses.
 */
const { aiChartsEnabled, runChart } = require('../ai-chart-run');

const CHART_TOOL_NAME = 'make_chart';

const CHART_TOOLS = [{
  name: CHART_TOOL_NAME,
  description: `Show a chart, a graph, a trend over time, a comparison or a table of the business's own numbers (revenue, visits, customers, leads, estimates, reviews, monthly recurring revenue) under the operator's question. Use it whenever the operator asks to chart, graph, plot, draw or see numbers over time or side by side, or attaches a picture of a chart to copy. It writes its own read-only query, so look nothing up first, and when the operator asks "how many" as a chart, the chart is the whole answer: do not count it yourself as well. It holds no names, phone numbers or addresses. The operator sees the finished chart with its own headline; you are not given the numbers, so never state, guess or describe one.
Use for: "Chart mosquito revenue by month", "Graph new customers this year", "Show me leads by source", "Make this chart with our numbers"`,
  input_schema: {
    type: 'object',
    properties: {
      request: { type: 'string', minLength: 1, maxLength: 500, description: 'The chart to make, in the operator\'s words. For a follow-up ("now by city") write the whole request out, with what the earlier chart measured.' },
      whole_answer: { type: 'boolean', description: 'true when this chart is everything the operator asked for: the answer then ends with the chart. false when anything else is left to do or say.' },
    },
    required: ['request', 'whole_answer'],
  },
}];

const SHOWN = Object.freeze({
  status: 'chart_shown',
  note: 'The operator sees the chart and its headline. You were not given its numbers: do not state or describe any, and do not say what the chart shows. Do only what is left of the request.',
});

/** One question's chart: null unless this person may have charts. `chart` is what the screen gets. */
async function request({ isAdmin, context, technicianId, images }) {
  if (!isAdmin || ['tech', 'agent_estimate'].includes(context) || !(await aiChartsEnabled(technicianId))) return null;
  return {
    technicianId, chart: null, whole: false,
    images: images.map(({ mediaType, data }) => ({ mimeType: mediaType, data })),
  };
}

async function executeChartTool(toolName, input, { charts } = {}) {
  if (toolName !== CHART_TOOL_NAME) return { error: `Unknown tool: ${toolName}` };
  if (!charts) return { error: 'Charts are not available here', code: 'permission_denied' };
  if (charts.chart) return { error: 'One chart per answer. The first one is on the screen; the operator can ask for the other next.', code: 'chart_already_shown' };
  const made = await runChart({ technicianId: charts.technicianId, request: input.request, images: charts.images });
  if (!made.ok) return { error: made.message, code: made.code };
  charts.chart = { ...made.chart, prompt: input.request };
  charts.whole = input.whole_answer === true;
  return { ...SHOWN };
}

const toolsFor = (charts) => (charts ? CHART_TOOLS : []);

/** The words saved with a chart that is the whole answer. `ended`: what already ended the question, or null when it goes on.
 *  `calls` = the question's activity lines so far. */
function closingWords(limits, charts, calls, ended) {
  if (ended !== null || !charts?.whole || calls.length !== 1 || calls[0].tool !== CHART_TOOL_NAME || calls[0].status !== 'done') return ended;
  const words = `Chart: ${charts.chart.spec.title}`;
  limits.noteReply(words);
  return words;
}

/** The answer's `chart` field: { spec, rows, fields, more, prompt, alone }. `alone` = the chart is the whole answer.
 *  Sent with the answer and never saved with its task, so a task opened later has the words and not old numbers. */
function answerField(charts, reply) {
  return charts?.chart ? { chart: { ...charts.chart, alone: reply === `Chart: ${charts.chart.spec.title}` } } : {};
}

module.exports = { CHART_TOOLS, CHART_TOOL_NAME, executeChartTool, request, toolsFor, closingWords, answerField };
