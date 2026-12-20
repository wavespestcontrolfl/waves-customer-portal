import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import DocumentActionBar from '../components/DocumentActionBar';
import DrawnSignaturePad from '../components/DrawnSignaturePad';
import {
  WavesShell,
  CustomerColumn,
  BrandCard,
  BrandButton,
  SerifHeading,
  HelpPhoneLink,
  PublicStateCard,
} from '../components/brand';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import { DOC, DOC_EYEBROW, FS, FW, LH, SP, RADIUS, docInput } from '../theme-doc';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function fmtDate(value) {
  if (!value) return 'Not set';
  const date = value instanceof Date ? value : new Date(String(value).length === 10 ? `${value}T12:00:00` : value);
  if (Number.isNaN(date.getTime())) return 'Not set';
  return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
}



const TEMPORARY_LOAD_ERROR = 'This looks temporary. Your link is still good — check your connection and try again.';

async function fetchContractByToken(token) {
  try {
    const res = await fetch(`${API_BASE}/contracts/${encodeURIComponent(token)}`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 404 || res.status === 410) {
      return { ok: false, kind: 'not-found', message: body.error || 'The link may be expired or mistyped.' };
    }
    if (!res.ok || !body?.contract) return { ok: false, kind: 'error', message: TEMPORARY_LOAD_ERROR };
    return { ok: true, contract: body.contract };
  } catch {
    return { ok: false, kind: 'error', message: TEMPORARY_LOAD_ERROR };
  }
}

function ContractError({ title, message, state = 'not-found', onRetry = null }) {
  return (
    <WavesShell variant="customer" topBar="solid">
      <CustomerColumn className="waves-contract-single">
        {/* role="alert" moves off the column and onto the card, where the
            message actually is. contact="none" for not-found keeps the inline
            phone link; transient failures show a Retry button instead. */}
        <PublicStateCard state={state} title={title} contact={onRetry ? undefined : 'none'} onRetry={onRetry || undefined}>
          {message}{onRetry ? null : <> Give us a call and we can help - <HelpPhoneLink tone="dark" inline />.</>}
        </PublicStateCard>
      </CustomerColumn>
    </WavesShell>
  );
}

function AgreementRow({ checked, onChange, children }) {
  return (
    <label style={{
      display: 'flex',
      gap: SP.sm,
      alignItems: 'flex-start',
      padding: '12px 0',
      borderTop: `1px solid ${DOC.border}`,
      color: DOC.ink,
      fontSize: FS.body,
      lineHeight: LH.body,
      cursor: 'pointer',
    }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 3, width: 16, height: 16, accentColor: DOC.brand }}
      />
      <span>{children}</span>
    </label>
  );
}

// THE document input (theme-doc names the contract signing fields as the
// reference) — minHeight 48 / 16px text (no iOS focus zoom).
const inputStyle = docInput();

// A line wrapped in ** renders bold (F.S. 482.227 wants termite-contract
// statements and headings in bold type); same rule as the contract PDF.
// A body with no such line renders exactly as before.
function ContractBodyText({ text }) {
  const raw = String(text || '');
  const lines = raw.split('\n').map((line) => {
    const match = /^\*\*(.+)\*\*$/.exec(line.trim());
    return match ? { text: match[1].trim(), bold: true } : { text: line, bold: false };
  });
  if (!lines.some((line) => line.bold)) return raw;
  return lines.map((line, i) => (
    <div key={i} style={line.bold ? { fontWeight: FW.bold } : undefined}>{line.text || '\u00a0'}</div>
  ));
}

// A Florida consumer notice opened from the estimate page (the server marks it
// fromEstimate) offers the way back, when this tab has a page to go back to. The commercial agreement is marked too:
// the first visit is picked back on the proposal page.
const FROM_ESTIMATE_TEMPLATE_KEYS = new Set([
  'consumer_notice.fdacs_13692',
  'service_agreement.commercial_pest',
]);
function BackToEstimateButton({ contract }) {
  if (contract.fromEstimate !== true || !FROM_ESTIMATE_TEMPLATE_KEYS.has(contract.documentTemplateKey)) return null;
  if (window.history.length <= 1) return null;
  return (
    <BrandButton type="button" fullWidth style={{ marginTop: SP.md }} onClick={() => window.history.back()}>
      Back to your estimate
    </BrandButton>
  );
}

// A Commercial Pest Service Agreement on Auto Pay (GATE_COMMERCIAL_AUTOPAY): the sign response carries the next step,
// saving a card or bank account on the Auto Pay setup page (a link minted for this customer; nothing is charged), or
// says Auto Pay is already set up. The copy is the setup page's own.
function AutopayNextStep({ autopaySetup }) {
  if (autopaySetup?.state === 'setup' && autopaySetup.url) {
    return (
      <div data-testid="autopay-next-step" style={{ marginTop: SP.md }}>
        <p style={{ margin: 0, color: DOC.muted, fontSize: FS.body, lineHeight: LH.body }}>
          Save a card or bank account and each completed service is paid automatically. Nothing is charged today.
        </p>
        <BrandButton type="button" fullWidth style={{ marginTop: SP.sm }} onClick={() => window.location.assign(autopaySetup.url)}>
          Save your card or bank account
        </BrandButton>
      </div>
    );
  }
  if (autopaySetup?.state === 'on') {
    return (
      <p data-testid="autopay-next-step" style={{ margin: `${SP.md}px 0 0`, color: DOC.muted, fontSize: FS.body, lineHeight: LH.body }}>
        Auto Pay is set up. Nothing was charged today — after each completed service, that service’s amount is charged to your saved payment method automatically. You can change or remove it anytime in the Waves app.
      </p>
    );
  }
  return null;
}

const THIRD_PARTY_ROLE_LABELS = {
  property_manager: 'Property manager',
  landlord: 'Landlord',
  spouse: 'Spouse',
  authorized_agent: 'Authorized agent',
  other: 'Other recipient',
};

function thirdPartyRoleText(role) {
  return THIRD_PARTY_ROLE_LABELS[String(role || '').toLowerCase()] || 'Authorized representative';
}

function contractSummaryLines(contract, isAutopay) {
  if (isAutopay) {
    return [
      contract.recipientName,
      contract.paymentMethodLabel ? `Payment method: ${contract.paymentMethodLabel}` : null,
      contract.renewalDate ? `Renews ${fmtDate(contract.renewalDate)}` : null,
      contract.cancellationDeadline ? `Cancel by ${fmtDate(contract.cancellationDeadline)}` : null,
    ];
  }
  const rolePrefix = contract.requiresSignature === false ? 'Sent to' : 'Signing as';
  const roleLine = contract.recipientType === 'third_party'
    ? `${rolePrefix} ${thirdPartyRoleText(contract.recipientRole)}${contract.customerDisplayName ? ` on behalf of ${contract.customerDisplayName}` : ''}`
    : null;
  return [
    contract.recipientName,
    roleLine,
    contract.serviceName || 'Waves service',
    `Requested ${fmtDate(contract.sharedAt || contract.createdAt)}`,
  ];
}

function SignedContractConfirmation({ contract, isAutopay, autopaySetup }) {
  const isThirdParty = !isAutopay && contract.recipientType === 'third_party';
  const behalfNote = isThirdParty
    ? ` (${thirdPartyRoleText(contract.recipientRole)}${contract.customerDisplayName ? ` on behalf of ${contract.customerDisplayName}` : ''})`
    : '';
  return (
    <div>
      <div style={{ fontSize: FS.sub, fontWeight: FW.bold, color: DOC.ink }}>{isAutopay ? 'Authorization' : 'Document'} signed</div>
      <p style={{ margin: '8px 0 0', color: DOC.muted, fontSize: FS.body, lineHeight: LH.body }}>
        Signed on {fmtDate(contract.signedAt)} as {contract.signedName || contract.recipientName}{behalfNote}. Waves has recorded your electronic signature{isAutopay ? ' and authorization' : ''}.
      </p>
      <AutopayNextStep autopaySetup={autopaySetup} />
      <BackToEstimateButton contract={contract} />
    </div>
  );
}

function buildSignRequestBody(contract, form, signatureImage) {
  const isAutopayContract = contract?.contractType === 'autopay_authorization';
  return {
    initials: form.initials.trim(),
    signedName: form.signedName.trim(),
    ...(signatureImage ? { signatureImage } : {}),
    agreeElectronic: form.agreeElectronic,
    agreeAuthorization: isAutopayContract ? form.agreeAuthorization : false,
    agreeDocumentTerms: isAutopayContract ? false : form.agreeDocumentTerms,
    ...(contract?.recipientType === 'third_party' ? { agreeSigningAuthority: form.agreeSigningAuthority } : {}),
  };
}

function signRequirementHint(isAutopay, contract) {
  const allAgreements = !isAutopay && contract?.recipientType === 'third_party';
  return `Initials, your typed signature and ${allAgreements ? 'all' : 'both'} agreements are required.`;
}

function ThirdPartyAuthorityRow({ contract, isAutopay, checked, onChange }) {
  if (isAutopay || contract?.recipientType !== 'third_party') return null;
  return (
    <AgreementRow checked={checked} onChange={onChange}>
      I confirm I am authorized to sign this document on behalf of {contract.customerDisplayName || 'the customer'} as {thirdPartyRoleText(contract.recipientRole)}.
    </AgreementRow>
  );
}

export default function ContractSignPage() {
  const { token } = useParams();
  // Always reflects the active token so an in-flight sign POST can tell if the
  // page moved to a different contract before it resolved.
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // BrandCard / BrandButton / WavesShell already emit their own data-glass markup.
  useGlassSurface(true);
  const [contract, setContract] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [signed, setSigned] = useState(false);
  const [autopaySetup, setAutopaySetup] = useState(null);
  // The optional drawn signature (PNG data URL from the pad), null until something is drawn.
  const [signatureImage, setSignatureImage] = useState(null);
  const [form, setForm] = useState({
    initials: '',
    signedName: '',
    agreeElectronic: false,
    agreeAuthorization: false,
    agreeDocumentTerms: false,
    agreeSigningAuthority: false,
  });

  useNoIndexMeta('noindex,nofollow,noarchive');
  usePageTitle('Service Agreement | Waves Pest Control');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // Every token starts CLEAN. React-router reuses this component instance
    // when only the :token param changes, so without these resets contract
    // A's typed initials, signature name, and checked agreement boxes would
    // survive into contract B's render — B could arrive pre-filled and
    // immediately submittable with A's identity.
    setContract(null);
    setError('');
    setLoadError(null);
    setSubmitting(false);
    setSigned(false);
    setAutopaySetup(null);
    setSignatureImage(null);
    setForm({
      initials: '',
      signedName: '',
      agreeElectronic: false,
      agreeAuthorization: false,
      agreeDocumentTerms: false,
      agreeSigningAuthority: false,
    });
    fetchContractByToken(token)
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setLoadError({ kind: result.kind, message: result.message });
          return;
        }
        const next = result.contract;
        setContract(next);
        // Seed the signature field from THIS contract's own recipient —
        // never from whatever a previous token's signer typed.
        setForm((prev) => ({
          ...prev,
          signedName: prev.signedName || next.recipientName || '',
        }));
        setSigned(next.status === 'signed');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [token, loadAttempt]);

  const canSubmit = useMemo(() => {
    if (contract?.requiresSignature === false) return false;
    const isAutopayContract = contract?.contractType === 'autopay_authorization';
    const isThirdPartyContract = !isAutopayContract && contract?.recipientType === 'third_party';
    const acceptedTerms = isAutopayContract ? form.agreeAuthorization : form.agreeDocumentTerms;
    const acceptedAuthority = !isThirdPartyContract || form.agreeSigningAuthority;
    return (
      form.initials.trim().length > 0 &&
      form.signedName.trim().length > 1 &&
      form.agreeElectronic &&
      acceptedTerms &&
      acceptedAuthority &&
      !submitting
    );
  }, [contract?.contractType, contract?.recipientType, contract?.requiresSignature, form, submitting]);

  const update = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

  const submit = async (event) => {
    event.preventDefault();
    if (!canSubmit) return;
    // Bind this submission to the token it was signed under: if the page
    // navigates to a different contract while the POST is in flight, its
    // completion must not overwrite the new contract's state with A's
    // signed row/status or A's error.
    const submittedToken = token;
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/contracts/${encodeURIComponent(token)}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSignRequestBody(contract, form, signatureImage)),
      });
      const body = await res.json().catch(() => ({}));
      if (submittedToken !== tokenRef.current) return;
      if (!res.ok) {
        const err = new Error(body.error || 'Could not sign contract');
        err.fromServer = true;
        throw err;
      }
      setContract(body.contract);
      setAutopaySetup(body.autopaySetup || null);
      setSigned(true);
    } catch (err) {
      if (submittedToken !== tokenRef.current) return;
      setError(err?.fromServer ? err.message : 'Could not reach Waves to submit your signature. Please check your connection and try again.');
    } finally {
      if (submittedToken === tokenRef.current) setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn className="waves-contract-single">
          <BrandCard padding={28}>
            <div style={{ padding: '40px 20px', textAlign: 'center', color: DOC.muted }}>Loading contract...</div>
          </BrandCard>
        </CustomerColumn>
      </WavesShell>
    );
  }

  if (loadError) {
    const retry = loadError.kind === 'error' ? () => setLoadAttempt((n) => n + 1) : null;
    return (
      <ContractError
        state={loadError.kind}
        title="We could not open that contract"
        message={loadError.message}
        onRetry={retry}
      />
    );
  }

  if (!contract) {
    return <ContractError title="We could not open that contract" message="The link may be expired or mistyped." />;
  }

  const isAutopay = contract.contractType === 'autopay_authorization';
  const needsSignature = contract.requiresSignature !== false;
  const documentTitle = contract.title || (isAutopay ? 'AutoPay Authorization' : 'Document');
  const documentKind = isAutopay ? 'authorization' : 'document';
  // Eyebrow: the human label for the template key — never the raw
  // "service_agreement" value (owner 2026-09-03).
  const rawKind = String(contract.documentTemplateKey || contract.contractType || '').replace(/[_-]+/g, ' ').trim();
  const documentKindLabel = rawKind ? rawKind.charAt(0).toUpperCase() + rawKind.slice(1) : 'Document';
  const termsLabel = isAutopay ? 'Authorization terms' : needsSignature ? 'Document terms' : 'Document details';

  return (
    <WavesShell variant="customer" topBar="solid">
      <CustomerColumn>
        <div className="waves-flow-header">
          <div>
            <div style={{ ...DOC_EYEBROW, marginBottom: SP.xs }}>{documentKindLabel}</div>
            <SerifHeading style={{ marginTop: 0, marginBottom: SP.xs }}>{documentTitle}</SerifHeading>
            <p style={{ margin: 0, color: DOC.muted, fontSize: FS.lead, lineHeight: LH.body, maxWidth: 660 }}>
              {isAutopay
                ? 'Review the saved-payment authorization, then sign electronically to keep AutoPay active for approved Waves services.'
                : needsSignature
                  ? 'Review this Waves document, then sign electronically to acknowledge and accept the terms shown below.'
                  : 'Review this Waves document. No signature is required.'}
            </p>
          </div>
        </div>

        {/* Unsigned render only: the customer-facing token is single-use and
            BURNED after signing (contracts-public.js returns 410), so on the
            signed-success state there is nothing valid to download OR share —
            the whole bar hides rather than offering a dead link. */}
        {!signed && (
          <DocumentActionBar
            pdfUrl={`${API_BASE}/contracts/${encodeURIComponent(token)}?format=pdf`}
            pdfFileName="Waves_Agreement.pdf"
            shareTitle="Waves service agreement"
          />
        )}

        {/* Print shows the whole terms box, not only its 420px scroll window. */}
        <style>{'@media print { .waves-contract-terms { max-height: none !important; overflow: visible !important; } }'}</style>
        <div className="waves-contract-grid">
          <BrandCard padding={28}>
            {/* Stacked contact block, same as the estimate / report header
                (owner 2026-09-03): one line each, no label grid. */}
            <div style={{ display: 'grid', gap: SP.xxs }}>
              {contractSummaryLines(contract, isAutopay).filter(Boolean).map((line, i) => (
                <div key={line} style={{ fontSize: FS.bodyLg, color: i === 0 ? DOC.ink : DOC.muted, fontWeight: i === 0 ? FW.semibold : FW.regular, lineHeight: LH.body }}>{line}</div>
              ))}
            </div>

            <div style={{ marginTop: SP.xl }}>
              <div style={DOC_EYEBROW}>{termsLabel}</div>
              <div className="waves-contract-terms" style={{
                border: `1px solid ${DOC.border}`,
                borderRadius: RADIUS.input,
                background: DOC.surface,
                padding: SP.md,
                maxHeight: 420,
                overflow: 'auto',
                whiteSpace: 'pre-line',
                fontSize: FS.body,
                lineHeight: LH.body,
                color: DOC.ink,
              }}>
                <ContractBodyText text={contract.contractTextSnapshot} />
              </div>
              {/* In-card Download link superseded by the DocumentActionBar
                  at the top of the page (owner 2026-07-09). */}
            </div>
          </BrandCard>

          <BrandCard padding={24} style={{ position: 'sticky', top: 84 }}>
            {signed ? (
              <SignedContractConfirmation contract={contract} isAutopay={isAutopay} autopaySetup={autopaySetup} />
            ) : !needsSignature ? (
              <div>
                <div style={{ fontSize: FS.sub, fontWeight: FW.bold, color: DOC.ink }}>No signature required</div>
                <p style={{ margin: '8px 0 0', color: DOC.muted, fontSize: FS.body, lineHeight: LH.body }}>
                  This Waves document is ready to view. You can save this link or reply to the message that sent it if you have questions.
                </p>
                <div style={{ marginTop: SP.md, fontSize: FS.body, color: DOC.muted, lineHeight: LH.snug }}>
                  Need help? <HelpPhoneLink tone="dark" inline />
                </div>
              </div>
            ) : (
              <form onSubmit={submit}>
                <div style={{ marginBottom: SP.md }}>
                  <div>
                    <div style={{ fontSize: FS.h4, fontWeight: FW.bold, color: DOC.ink }}>Sign {documentKind}</div>
                    <div style={{ fontSize: FS.body, color: DOC.muted, marginTop: 2 }}>
                      {signRequirementHint(isAutopay, contract)}
                    </div>
                  </div>
                </div>

                <DrawnSignaturePad onChange={setSignatureImage} disabled={submitting} resetKey={token} />

                <label style={{ display: 'block', marginBottom: SP.sm }}>
                  <div style={DOC_EYEBROW}>Initials</div>
                  <input
                    name="initials"
                    value={form.initials}
                    onChange={(e) => update('initials', e.target.value.toUpperCase())}
                    style={inputStyle}
                    maxLength={20}
                    autoComplete="off"
                  />
                </label>

                <label style={{ display: 'block', marginBottom: SP.md }}>
                  <div style={DOC_EYEBROW}>Typed Signature</div>
                  <input
                    name="signedName"
                    value={form.signedName}
                    onChange={(e) => update('signedName', e.target.value)}
                    style={inputStyle}
                    autoComplete="name"
                  />
                </label>

                <AgreementRow checked={form.agreeElectronic} onChange={(checked) => update('agreeElectronic', checked)}>
                  I agree to receive and sign this {documentKind} electronically.
                </AgreementRow>
                <AgreementRow
                  checked={isAutopay ? form.agreeAuthorization : form.agreeDocumentTerms}
                  onChange={(checked) => update(isAutopay ? 'agreeAuthorization' : 'agreeDocumentTerms', checked)}
                >
                  {isAutopay
                    ? 'I authorize Waves to keep the listed payment method on file and use it for future agreed service payments until I revoke authorization.'
                    : 'I have reviewed the document terms and agree to sign this document electronically.'}
                </AgreementRow>
                <ThirdPartyAuthorityRow
                  contract={contract}
                  isAutopay={isAutopay}
                  checked={form.agreeSigningAuthority}
                  onChange={(checked) => update('agreeSigningAuthority', checked)}
                />

                {error && (
                  <div role="alert" style={{ margin: '16px 0', color: '#991B1B', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: RADIUS.input, padding: SP.sm, fontSize: FS.body }}>
                    {error}
                  </div>
                )}

                <BrandButton type="submit" disabled={!canSubmit} fullWidth style={{ marginTop: SP.md }}>
                  {submitting ? 'Signing...' : `Sign ${isAutopay ? 'Authorization' : 'Document'}`}
                </BrandButton>
                <div style={{ marginTop: SP.sm, fontSize: FS.body, color: DOC.muted, lineHeight: LH.snug, textAlign: 'center' }}>
                  Need help before signing? <HelpPhoneLink tone="dark" inline />
                </div>
              </form>
            )}
          </BrandCard>
        </div>

      </CustomerColumn>
    </WavesShell>
  );
}
