// admin-ui-standard: v1

// A text box with its round yellow buttons inside it, the same as Waves AI: they
// show once the box is tapped, and stay while it holds text or one is working
// (`busy`). They are hidden, not removed: words can land while the mic records.
export default function BoxWithTools({ value, busy, tools, children }) {
  return (
    <div className="box-tools" data-keep={value || busy ? 'true' : undefined}>
      {children}
      {/* A press keeps the caret in the box, and the phone keyboard up. */}
      <div className="box-tools__row" onMouseDown={(e) => e.preventDefault()}>{tools}</div>
    </div>
  );
}
