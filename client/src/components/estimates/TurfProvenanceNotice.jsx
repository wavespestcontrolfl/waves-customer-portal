import React from "react";

export function TurfProvenanceDetail({ provenance }) {
  if (!provenance?.sourceDetail) return null;
  return (
    <div className="mb-2 text-14 text-ink-secondary">
      {provenance.sourceDetail}
    </div>
  );
}

export function TurfProvenanceCallouts({ provenance }) {
  if (!provenance?.disagreementWarning && !provenance?.pendingNote) return null;
  return (
    <>
      {provenance.disagreementWarning && (
        <div className="mt-3 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
          {provenance.disagreementWarning}
        </div>
      )}
      {provenance.pendingNote && (
        <div className="mt-2 text-14 text-ink-secondary">
          {provenance.pendingNote}
        </div>
      )}
    </>
  );
}
