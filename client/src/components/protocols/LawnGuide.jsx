// admin-ui-standard: v1
// One lawn how-to guide in the Field Reference: the owner's approved steps, the live numbers, and the approved pictures. The
// numbers come from the server on every load, each marked field tested or not; none is ever typed into the steps.
import SafeMarkdown from "../SafeMarkdown";

function GuideNumbers({ numbers }) {
  return <section aria-label={numbers.heading} style={{ display: "grid", gap: 8 }}>
    <strong>{numbers.heading}</strong>
    {!numbers.rows.length && <p className="tf-muted" style={{ margin: 0 }}>No numbers on file. Ask Adam.</p>}
    {numbers.rows.map((row, i) => <div key={i} style={{ borderTop: "1px solid var(--tf-line)", paddingTop: 8 }}>
      <div>{row.label}</div>
      <div><strong>{row.value}</strong>{row.detail ? ` for ${row.detail}` : ""} <span className="tf-tag">{row.basis}</span></div>
      {row.cautions.map((text) => <div key={text}>{text}</div>)}
    </div>)}
    {numbers.notes.map((note) => <p key={note} className="tf-muted" style={{ margin: 0 }}>{note}</p>)}
  </section>;
}

export default function LawnGuide({ guide, theme }) {
  return <div style={{ display: "grid", gap: 16, marginTop: 10, fontSize: 14, lineHeight: 1.5 }}>
    {guide.content ? <SafeMarkdown markdown={guide.content} style={theme} /> : <p style={{ margin: 0 }}>The steps for this guide are not written yet. The numbers below are current.</p>}
    <GuideNumbers numbers={guide.numbers} />
    {guide.photos.map((photo) => <figure key={photo.id} style={{ margin: 0, maxWidth: 420 }}>
      <img src={photo.photoUrl} alt={photo.caption || guide.title} loading="lazy" style={{ display: "block", width: "100%", borderRadius: 10 }} />
      {photo.caption && <figcaption>{photo.caption}</figcaption>}
    </figure>)}
  </div>;
}
