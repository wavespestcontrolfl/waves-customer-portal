import { useState } from 'react';
import Icon from '../../Icon';
import { API_BASE, PREVIEW_REPORT_TOKEN } from './reportPanelUtils';

// Floating Ask Waves — the report's AI helper as a slim bar pinned under the
// shell header while the customer scrolls (owner ask 2026-07-09: inline, sleek —
// small header, contextual prompt pills, chat input + button). Live mode only;
// pdf/static keep the legacy "Need help with this report?" section untouched.
export default function FloatingAskWaves({ mode, token, prompts = [] }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [asking, setAsking] = useState(false);
  // On phones the card starts as the slim ask row — label, input, Ask —
  // and opens to the heading and example questions once the customer taps
  // into it (owner pick B, 2026-10-03). It stays open after that: closing
  // on blur would pull the questions away mid-tap. Desktop ignores this.
  const [opened, setOpened] = useState(false);

  const ask = async (text) => {
    const q = String((text ?? question) || '').trim();
    if (!q || asking) return;
    // Preview: there is no report record to ask about, and nothing may be stored.
    if (token === PREVIEW_REPORT_TOKEN) {
      setAnswer('Questions are turned off in the preview.');
      return;
    }
    setAsking(true);
    setAnswer('');
    // Staff browsers send their portal JWT, as on the /data read, so the
    // server can leave a staff QA question out of customer engagement.
    // Guarded like that read: sandboxed webviews can throw on localStorage.
    let staffToken = null;
    try { staffToken = localStorage.getItem('waves_admin_token'); } catch { /* storage blocked */ }
    try {
      const response = await fetch(`${API_BASE}/reports/${token}/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(staffToken ? { Authorization: `Bearer ${staffToken}` } : {}),
        },
        body: JSON.stringify({ question: q }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'question_failed');
      // Server records report_question_asked — no client event (double-count).
      setAnswer(payload.answer || 'I could not answer that from this report.');
    } catch {
      setAnswer('I could not answer that right now. Reply to the text message or call Waves for help.');
    } finally {
      setAsking(false);
    }
  };

  if (mode !== 'live') return null;

  // Estimate = the template (owner 2026-09-03): the bar is the estimate's
  // Ask Waves card — eyebrow, heading, intro, input + Ask, stacked questions.
  return (
    <section
      data-glass="card"
      className="waves-ask-card"
      data-report-ask-slim={opened || answer ? undefined : ''}
      onFocus={() => setOpened(true)}
      aria-label="Waves AI — ask about this report"
    >
      <div data-gt="eyebrow" className="section-eyebrow waves-ask-eyebrow">Ask Waves</div>
      <h2 className="waves-ask-title">Questions about today&apos;s service? Ask anything</h2>
      <p className="waves-ask-intro">What was applied, when you can go back in, what to watch for, or your next visit — straight answers in seconds.</p>
      <div className="waves-ask-form">
        <input
          id="floating-report-question"
          name="floating_report_question"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              ask();
            }
          }}
          placeholder="Ask about today's service"
          aria-label="Ask Waves about this service report"
        />
        <button data-glass-accent="" type="button" onClick={() => ask()} disabled={asking || !question.trim()}>
          {asking ? 'Checking…' : 'Ask'}
        </button>
      </div>
      <div data-glass="soft" role="list" className="waves-ask-list" aria-label="Example questions">
        {prompts.map((prompt, i) => (
          <div key={prompt} role="listitem">
          <button
            type="button"
            className="waves-ask-row"
            data-first={i === 0 ? '' : undefined}
            onClick={() => ask(prompt)}
            disabled={asking}
          >
            <span>{prompt}</span>
            <span aria-hidden="true" className="waves-ask-go">Ask ›</span>
          </button>
          </div>
        ))}
      </div>
      {answer && (
        <div className="waves-ask-answer" role="status">
          {/* AW-06 line-break fix: several answer builders (e.g. answerAppliedToday,
              answerNextSteps, answerFindings) join recorded facts / next actions
              with "\n" so they read as separate lines, not one run-on paragraph —
              this class preserves those breaks without dangerouslySetInnerHTML. */}
          <span className="waves-ask-answer-text">{answer}</span>
          <button type="button" className="waves-ask-dismiss" onClick={() => setAnswer('')} aria-label="Dismiss answer"><Icon name="close" size={16} strokeWidth={2} /></button>
        </div>
      )}
    </section>
  );
}
