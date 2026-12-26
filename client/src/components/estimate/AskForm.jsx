import { COLORS, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { DOC_FONT } from '../../theme-doc';
import { GLASS_COPY, glassCopyActive } from '../../lib/estimate-glass-copy';
import AskMic from './AskMic';
import { KICKER_STYLE } from './EstimateHero';

export function AskHeading() {
  const glass = glassCopyActive();
  return (
    <div>
      <div style={{ ...KICKER_STYLE, marginBottom: 8 }}>Ask Waves</div>
      <h2 style={{ fontFamily: FONTS.serif, fontSize: 24, fontWeight: 500, lineHeight: 1.2, color: CUSTOMER_SURFACE.text, margin: 0, letterSpacing: 0 }}>
        {glass ? GLASS_COPY.askTitle : 'Ask Waves'}
      </h2>
      {glass ? <p style={{ margin: '8px 0 0', fontSize: 14, color: CUSTOMER_SURFACE.body, lineHeight: 1.5 }}>{GLASS_COPY.askExcerpt}</p> : null}
    </div>
  );
}

// The question row of the estimate's Ask Waves box: the text box, the mic inside it (`askVoice`) and Ask.
export default function AskForm({ token, askToken, askVoice, preview, asking, question, setQuestion, ask, onProblem }) {
  const empty = asking || !question.trim();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        ask();
      }}
      style={{ position: 'relative', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'center' }}
    >
      <div style={{ display: 'grid', minWidth: 0 }}>
        <input
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask about services, pricing, scheduling, or Waves"
          aria-label="Ask Waves about this estimate"
          disabled={preview}
          maxLength={500}
          style={{
            gridArea: '1 / 1',
            width: '100%',
            minHeight: 48,
            border: '1px solid #CFE7F5',
            borderRadius: 10,
            padding: askVoice ? '12px 52px 12px 16px' : '12px 16px',
            font: `500 15px/1.35 ${DOC_FONT}`,
            color: CUSTOMER_SURFACE.text,
            background: '#F8FCFE',
            boxSizing: 'border-box',
          }}
        />
        {askVoice ? (
          <AskMic token={token} askToken={askToken} disabled={preview || asking} onProblem={onProblem}
            onHeard={(words) => { setQuestion(words); ask(words, true); }} />
        ) : null}
      </div>
      <button
        type="submit"
        disabled={preview || empty}
        style={{
          minHeight: 48,
          border: 0,
          borderRadius: 10,
          padding: '0 20px',
          background: COLORS.glassNavy,
          color: COLORS.white,
          fontSize: 16,
          fontWeight: 700,
          cursor: empty ? 'not-allowed' : 'pointer',
          opacity: empty ? 0.8 : 1,
        }}
      >
        {asking ? 'Asking...' : 'Ask'}
      </button>
    </form>
  );
}
