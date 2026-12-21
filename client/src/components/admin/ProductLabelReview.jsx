// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Checkbox,
  UiSurface,
  buttonStyles,
  useConfirmDialog,
} from "../ui";

const FIELD_LABELS = {
  minTempF: ["Minimum temperature", "°F"],
  maxTempF: ["Maximum temperature", "°F"],
  maxWindMph: ["Maximum wind", "mph"],
  rainFreeHours: ["Rain-free interval", "hours"],
};

// Per-kind copy and route. The review flow (read, source check, approve,
// reject, revoke) is the same for weather limits and application rates.
const KINDS = {
  weather: {
    path: "label-review",
    ariaLabel: "Label weather review",
    title: "Label weather evidence",
    intro:
      "Read the EPA label, check the source pages, then approve weather facts for the Job Card. This review does not verify mixing rates.",
    current: "Current weather review",
    approve: "Approve weather facts",
    revoke: "Revoke weather review",
    revokeAsk: "The Job Card stops using these weather facts until a new review is approved.",
    confirm:
      "I matched the exact product and formulation and checked each fact against the source pages. Conditional and missing limits remain unresolved.",
    saved: "Review saved. Reopen the Job Card to use the current evidence.",
    footer:
      "No numeric limit in the source is not a clearance to apply. Missing and conditional evidence can still produce UNKNOWN.",
  },
  rates: {
    path: "label-rate-review",
    ariaLabel: "Label rate review",
    title: "Label rate evidence",
    intro:
      "Check units, final volume and restrictions against the full label.",
    current: "Current rate review",
    approve: "Approve selected",
    revoke: "Revoke rate review",
    revokeAsk: "These rate lines are no longer approved label evidence until a new review is approved.",
    confirm:
      "I verified the product, formulation, site, pests and limits for each selected passage.",
    saved: "Review saved.",
    footer:
      "Approval shares selected quotes with technicians. Catalog rates stay unchanged.",
  },
};

async function request(productId, path, action = "", body) {
  const response = await fetch(`${import.meta.env.VITE_API_URL || "/api"}/admin/inventory/${productId}/${path}${action}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok)
    throw new Error(data.error || "Label review could not be loaded.");
  return data;
}

function EvidenceCard({ label, value, strong, quote, note, page, sourceUrl, children, evidence }) {
  return (
    <Card>
      <CardBody>
        <div className="flex flex-wrap justify-between gap-2">
          <span>{label}</span>
          <Badge tone={strong ? "strong" : "neutral"}>{value}</Badge>
        </div>
        {children}
        {quote && (
          <blockquote className="mx-0 my-3 whitespace-pre-line border-0 border-l-2 border-solid border-zinc-200 pl-3 text-ui-body text-ink-secondary">
            {quote}
          </blockquote>
        )}
        {note && (
          <p className="my-2 text-ui-body text-ink-secondary">{note}</p>
        )}
        {page && (
          <a
            href={`${sourceUrl}#page=${page}`}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonStyles({
              variant: "ghost",
              density: "comfortable",
              className: "px-0",
            })}
          >
            Source page {page}
          </a>
        )}
        {evidence}
      </CardBody>
    </Card>
  );
}

const contextNames = { heading: "Table heading", instructions: "Instructions", restriction: "Restriction" };

function RateContext({ direction, source, index, selection }) {
  return <>
    {direction.context?.map((part, i) => (
      <div key={i} className="mt-2 border-0 border-t border-solid border-zinc-200 text-ui-body">
        <a className="inline-flex min-h-11 items-center font-medium text-waves-blue-dark underline"
          href={`${source.url}#page=${part.page}`} target="_blank" rel="noopener noreferrer">
          {contextNames[part.kind]} · Page {part.page}
        </a>
        <div className="whitespace-pre-line">{part.quote}</div>
      </div>
    ))}
    {selection && (["table", "prose"].includes(direction.basis) ? (
      <div className="mt-2 flex min-h-11 items-center">
        <Checkbox label={`Include passage ${index + 1}`} checked={selection.indexes.includes(index)}
          disabled={selection.disabled} onChange={() => selection.toggle(index)} />
      </div>
    ) : <p className="my-2 text-ui-body font-medium">On hold · Missing context</p>)}
  </>;
}

function RatePassage({ direction, index, source, selection, prepared }) {
  const card = (
    <EvidenceCard label={direction.useSite} value="Label passage" quote={direction.quote}
      page={direction.page} sourceUrl={source.url}
      evidence={<RateContext direction={direction} source={source} index={index} selection={selection} />}>
      <p className="my-2 text-ui-body text-ink-secondary">
        {[direction.targets, direction.method].filter(Boolean).join(" · ")}
      </p>
    </EvidenceCard>
  );
  if (!prepared) return card;
  return (
    <details className="border-0 border-b border-solid border-zinc-200">
      <summary className="box-border min-h-11 cursor-pointer py-3 text-ui-body font-medium text-zinc-900">
        {direction.targets} · {direction.useSite}
        {selection.indexes.includes(index) && <span className="ml-2 text-waves-blue-dark">Selected</span>}
      </summary>
      <div className="pb-3">{card}</div>
    </details>
  );
}

function Evidence({ entry, kind, selection, prepared }) {
  return (
    <div className="grid gap-3">
      <div className="rounded-sm bg-zinc-50 p-3">
        <div className="text-ui-body text-zinc-900">
          {entry.source.productName} · EPA {entry.source.registration}
        </div>
        <div className="mt-1 text-ui-body text-ink-secondary">
          Label accepted {entry.source.acceptedDate || "date unavailable"}
        </div>
        <a
          href={entry.source.url}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonStyles({
            variant: "ghost",
            density: "comfortable",
            className: "mt-1 px-0",
          })}
        >
          Open source PDF <ExternalLink size={15} aria-hidden />
        </a>
      </div>
      {kind === "rates"
        ? (entry.facts.directions || []).map((direction, index) => (
            <RatePassage key={index} direction={direction} index={index} source={entry.source}
              selection={selection} prepared={prepared} />
          ))
        : Object.entries(FIELD_LABELS).map(([key, [label, unit]]) => {
            const fact = entry.facts[key];
            const value =
              fact.status === "limit"
                ? `${fact.value} ${unit}`
                : fact.status === "conditional"
                  ? "Conditional"
                  : "Not stated";
            return (
              <EvidenceCard
                key={key}
                label={label}
                value={value}
                strong={fact.status === "limit"}
                quote={fact.quote}
                note={fact.note}
                page={fact.page}
                sourceUrl={entry.source.url}
              />
            );
          })}
    </div>
  );
}

// The first saved drafts predate linked citations. These are navigation
// aids for the matching PDF edition only, never evidence for approval.
const earlierPages = new Map([
  // Atticus Antapex WSG
  ["844e3d09cfe3ddcf701285c9b61fdd43a247dc8c25ade8de65202f96b6812363", [[7, "Indoor units"], [8, "Packet limits"], [10, "Outdoor units"], [11, "Outdoor limits"]]],
  // Taurus SC
  ["ad2d7018860c8d06a0fe006d66aaee352b3529dc17b29d5e8db7d15a31dc75ce", [[17, "Finished volume and frequency"], [18, "Perimeter limits"]]],
  // LESCO Crosscheck Plus
  ["d2a4e91c81cc4964bade3326cfe90717a205fb53f54038f0c3c194414b3e2de1", [[5, "Surface restrictions"], [9, "Perimeter directions"]]],
]);

function EarlierRateDraft({ source }) {
  const pages = earlierPages.get(source.sha256);
  return <>
    <ActionFeedback>On hold. This earlier draft lacks context checks and cannot be approved.</ActionFeedback>
    {pages && <div className="flex flex-wrap gap-x-4 text-ui-body">
      {pages.map(([page, name]) => <a key={page} href={`${source.url}#page=${page}`}
        className="inline-flex min-h-11 items-center font-medium text-waves-blue-dark underline" target="_blank" rel="noopener noreferrer">
        {name} · Page {page}
      </a>)}
    </div>}
  </>;
}

function DraftChoice({ review, productId, kind, disabled, act }) {
  const [original, setOriginal] = useState(false);
  const alternative = kind === "rates" && review.preparedDraft;
  const prepared = Boolean(alternative && !original);
  const draft = prepared ? alternative : review.draft;
  const decide = (decision, extra) => act("/decision", { candidateId: draft.id, decision, ...extra });
  return <>
    {alternative && <div className="space-y-2">
      <p className="m-0 text-ui-body font-medium">
        {prepared ? "Prepared passages" : "Original draft"} · {draft.facts.directions.length}
      </p>
      <Button variant="ghost" className="w-full" disabled={disabled} onClick={() => setOriginal(!original)}>
        {prepared ? "Show original draft" : "Show prepared passages"}
      </Button>
      <p className="m-0 text-ui-body text-ink-secondary">Switching clears selections. A decision closes both views.</p>
    </div>}
    <DraftDecision key={draft.id} draft={draft} productId={productId} kind={kind} disabled={disabled}
      prepared={prepared} replacing={review.active?.status === "approved"} decide={decide} />
  </>;
}

function DraftDecision({ draft, productId, kind, disabled, replacing, decide, prepared }) {
  const copy = KINDS[kind];
  const rates = kind === "rates";
  const legacy = rates && draft.promptVersion !== "epa_rates_v2";
  const [confirmed, setConfirmed] = useState(false);
  const [indexes, setIndexes] = useState([]);
  const toggle = index => {
    setConfirmed(false);
    setIndexes(list => list.includes(index) ? list.filter(i => i !== index) : [...list, index]);
  };
  async function approve() {
    if (await decide("approve", { identityConfirmed: true, ...(rates && { selectedDirections: indexes }) })) {
      setConfirmed(false);
      setIndexes([]);
    }
  }
  const blocked = disabled || (rates && !indexes.length);
  return <>
    {legacy && <EarlierRateDraft source={draft.source} />}
    <Evidence entry={draft} kind={kind} prepared={prepared} selection={rates && !legacy ? { indexes, toggle, disabled } : null} />
    {!legacy && <>
      {rates && <p className="text-ui-body font-medium">
        {indexes.length} of {draft.facts.directions.length} selected. Approval closes this draft.
        {replacing && " This replaces the current rate review."}
      </p>}
      <Checkbox className="shrink-0" id={`${copy.path}-${productId}`} label={copy.confirm}
        checked={confirmed} disabled={blocked} onChange={event => setConfirmed(event.target.checked)} />
    </>}
    <div className="grid grid-flow-col auto-cols-fr gap-2">
      {!prepared && <Button variant={rates ? "ghost" : "primary"} className="w-full" disabled={disabled} onClick={() => decide("reject")}>
        Reject candidate
      </Button>}
      {!legacy && <Button variant="primary" className="w-full" disabled={blocked || !confirmed}
        onClick={approve}>
        {copy.approve}
      </Button>}
    </div>
  </>;
}

export default function ProductReviewForItem({ product, kind = "weather" }) {
  return <ProductLabelReview key={`${product.id}-${kind}`} product={product} kind={kind} />;
}

function useLabelReview(product, copy) {
  const [review, setReview] = useState(null);
  const [activeCurrent, setActiveCurrent] = useState(false);
  const [activeReason, setActiveReason] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setReview(null);
    setError("");
    setNotice("");
    request(product.id, copy.path)
      .then((data) => {
        if (!cancelled) {
          setReview(data.review);
          setActiveCurrent(data.activeCurrent === true);
          setActiveReason(data.activeReason || "");
        }
      })
      .catch((requestError) => {
        if (!cancelled) setError(requestError.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [product, copy.path]);

  async function act(action, body) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await request(product.id, copy.path, action, body);
      setReview(saved.review);
      setActiveCurrent(false);
      setActiveReason("Reload to verify the current label");
      const data = await request(product.id, copy.path);
      setReview(data.review);
      setActiveCurrent(data.activeCurrent === true);
      setActiveReason(data.activeReason || "");
      setNotice(
        action === "/extract"
          ? "Candidate ready for source review."
          : copy.saved,
      );
      return true;
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  return { review, activeCurrent, activeReason, loading, busy, error, notice, act };
}

function ProductLabelReview({ product, kind }) {
  const copy = KINDS[kind];
  const { review, activeCurrent, activeReason, loading, busy, error, notice, act } = useLabelReview(product, copy);
  const [confirm, confirmDialog] = useConfirmDialog();
  const draft = review?.draft;
  const active = review?.active;
  const disabled = busy || loading;

  return (
    <UiSurface
      as="section"
      density="comfortable"
      aria-label={copy.ariaLabel}
      className="my-4 max-w-[calc(100vw-64px)]"
    >
      <Card className="overflow-hidden">
        <CardBody className="space-y-4 break-words [overflow-wrap:anywhere]">
          <div>
            <h3 className="m-0 flex items-center gap-2 text-18 font-medium text-zinc-900">
              <FileText size={18} aria-hidden /> {copy.title}
            </h3>
            <p className="mt-2 mb-3 text-ui-body text-ink-secondary">
              {copy.intro}
            </p>
          </div>
          {loading && <ActionFeedback>Loading label review…</ActionFeedback>}
          {error && <ActionFeedback error>{error}</ActionFeedback>}
          {notice && <ActionFeedback>{notice}</ActionFeedback>}
          {active && (
            <details className="border-0 border-b border-solid border-zinc-200 pb-3">
              <summary className="box-border min-h-11 cursor-pointer text-ui-body font-medium text-zinc-900">
                {copy.current} ·{" "}
                {active.status === "approved"
                  ? activeCurrent
                    ? "APPROVED"
                    : "INACTIVE · REVIEW REQUIRED"
                  : "REVOKED"}
              </summary>
              {active.status === "approved" && !activeCurrent && (
                <ActionFeedback>
                  {activeReason}. Discard any outdated candidate before reading
                  the label again.
                </ActionFeedback>
              )}
              <Evidence entry={active} kind={kind} />
              <p className="my-3 text-ui-body text-ink-secondary">
                Reviewed{" "}
                {new Date(active.reviewedAt).toLocaleString("en-US", {
                  timeZone: "America/New_York",
                })}{" "}
                ET
              </p>
              {active.status === "approved" && (
                <Button
                  variant="ghost"
                  className="w-full md:w-auto"
                  disabled={disabled}
                  onClick={async () => {
                    if (await confirm(copy.revokeAsk, { confirmLabel: copy.revoke })) await act("/revoke", { reviewId: active.id });
                  }}
                >
                  {copy.revoke}
                </Button>
              )}
            </details>
          )}
          {draft ? (
            <div className="space-y-4">
              <h4 className="my-3.5 text-14 font-medium text-zinc-900">
                CANDIDATE · NOT YET ACTIVE
              </h4>
              <p className="text-ui-body text-ink-secondary">
                Catalog: {product.name} ·{" "}
                {product.formulation || "formulation not recorded"} · EPA{" "}
                {product.epaRegNumber || "not recorded"}
              </p>
              <DraftChoice key={draft.id} review={review} productId={product.id} kind={kind} disabled={disabled} act={act} />
            </div>
          ) : (
            <Button
              variant="primary"
              className="w-full md:w-auto"
              disabled={disabled}
              loading={busy}
              onClick={() => act("/extract", {})}
            >
              Find & read EPA label
            </Button>
          )}
          <p className="mt-3.5 mb-0 text-ui-body text-ink-secondary">
            {copy.footer}
          </p>
        </CardBody>
      </Card>
      {confirmDialog}
    </UiSurface>
  );
}
