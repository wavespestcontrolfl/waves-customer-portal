import { COLORS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { DOC_FONT } from '../../theme-doc';
import AskMic from './AskMic';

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
        data-glass="chip"
        disabled={preview || empty}
        style={{
          minHeight: 48,
          border: `1px solid ${COLORS.glassNavy}`,
          borderRadius: 10,
          padding: '0 20px',
          background: COLORS.white,
          color: COLORS.glassNavy,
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
