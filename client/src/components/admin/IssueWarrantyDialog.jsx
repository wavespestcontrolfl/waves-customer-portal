// admin-ui-standard: v1
// Issue the New Construction Termite Warranty (Rule 5E-14.105(3)) from a
// pre-treat certificate. The certificate fills every job value; the office
// adds the contract basis, prices and the issuer. A signed FDACS-13692 on file
// (e-signed, or an uploaded paper scan) is required and supplies its date.
// Saves a draft only: nothing is sent to the customer here.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select } from "../ui";
import { adminFetch } from "../../lib/adminFetch";
import {
  NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY,
  pretreatWarrantyValues,
  sentCertificate,
  consumerNoticeOnFile,
  consumerNoticeCutoff,
  lateConsumerNotice,
  noticeCutoffPassed,
  daysSinceTreatment,
  warrantyEligible,
  warrantyIssueReadiness,
} from "../../lib/pretreatWarrantyValues";

// The server's error, naming any certificate field it found empty.
function issueError(data, fallback) {
  const missing = data.unresolvedVariables || [];
  return missing.length
    ? `The certificate is missing: ${missing.join(", ")}. Fill it on the certificate first.`
    : data.error || fallback;
}

// The full warranty text, read before it is created. Create stays off until
// the box is ticked; the server refuses text that differs from this preview.
function WarrantyPreview({ text, warnings = [], reviewed, onReviewed }) {
  return (
    <>
      {warnings.map((warning) => <div key={warning} role="status">{warning}</div>)}
      <div>Read the full warranty. This is the exact text the customer signs.</div>
      <pre aria-label="Warranty text" className="m-0 whitespace-pre-wrap rounded-[14px] border border-solid border-zinc-200 p-3 font-[inherit] [overflow-wrap:anywhere]">{text}</pre>
      <Checkbox id="warranty-reviewed" checked={reviewed} onChange={(e) => onReviewed(e.target.checked)} label="I read the full warranty text and it is correct." />
    </>
  );
}

// Edit → Preview warranty → (read, tick) → Create warranty → done.
function IssueFooter({ stage, canPreview, canCreate, busy, onClose, onBack, onPreview, onCreate }) {
  if (stage === "done") return <DialogFooter><Button variant="ghost" onClick={onClose}>Done</Button></DialogFooter>;
  if (stage === "edit") {
    return (
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={onPreview} disabled={!canPreview}>{busy ? "Building…" : "Preview warranty"}</Button>
      </DialogFooter>
    );
  }
  return (
    <DialogFooter>
      <Button variant="ghost" onClick={onBack}>Back to edit</Button>
      <Button onClick={onCreate} disabled={!canCreate}>{busy ? "Creating…" : "Create warranty"}</Button>
    </DialogFooter>
  );
}

// The FDACS-13692 consumer notice (Rule 5E-14.105(1)): the one on file, or
// a paper-scan upload.
function ConsumerNoticePanel({ customerId, onFile, late, cutoff, onUploaded }) {
  const [file, setFile] = useState(null);
  const [signedOn, setSignedOn] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const base = `/admin/customers/${encodeURIComponent(customerId)}/consumer-notices`;

  const view = async () => {
    setProblem("");
    // Opened inside the tap: a phone blocks a tab that opens after a wait.
    const tab = window.open("", "_blank");
    try {
      const response = await adminFetch(`${base}/paper/${encodeURIComponent(onFile.id)}/file`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.url) throw new Error(data.error);
      if (tab) {
        tab.opener = null;
        tab.location.href = data.url;
      } else window.open(data.url, "_blank", "noopener");
    } catch (err) {
      tab?.close();
      setProblem(err.message || "Could not open the scan.");
    }
  };

  const upload = async () => {
    setBusy(true);
    setProblem("");
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("signedOn", signedOn.trim());
      const response = await adminFetch(`${base}/paper`, { method: "POST", body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) return setProblem(data.error || "Could not save the scan.");
      setFile(null);
      setSignedOn("");
      await onUploaded();
    } catch (err) {
      setProblem(err.message || "Could not save the scan.");
    } finally {
      setBusy(false);
    }
  };

  if (onFile) {
    return (
      <div className="grid grid-cols-1 gap-2">
        <span role="status">FDACS-13692 on file: {onFile.source === "paper" ? `paper, signed ${onFile.signedOn}` : `e-signed ${onFile.signedOn}`}.</span>
        {onFile.source === "paper" && <Button onClick={view}>View</Button>}
        {problem && <ActionFeedback error>{problem}</ActionFeedback>}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-3">
      {late ? (
        <div role="status">
          The FDACS-13692 on file was signed {late.signedOn}. It must be signed on or before {cutoff || "the treatment date"}, so
          it cannot be used. A new signature cannot qualify either: find the form signed on or before that date and upload it.
        </div>
      ) : noticeCutoffPassed(cutoff) ? (
        <div role="status">
          No signed FDACS-13692 is on file for this customer. The warranty cannot be issued without one signed on or
          before {cutoff}, so a new signature cannot qualify: upload the paper form signed by then.
        </div>
      ) : (
        <div role="status">
          No signed FDACS-13692 is on file for this customer. The warranty cannot be issued without one: send it from
          Document Requests, or upload the paper form.
        </div>
      )}
      <Field id="warranty-notice-file" label="Upload paper FDACS-13692 (JPG, PNG or PDF, up to 10 MB)">
        <Input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} className="py-2" />
      </Field>
      <Field id="warranty-notice-file-date" label="Paper form signed on (MM/DD/YYYY)">
        <Input value={signedOn} onChange={(e) => setSignedOn(e.target.value)} />
      </Field>
      <Button onClick={upload} disabled={busy || !file || !signedOn.trim()}>{busy ? "Saving…" : "Upload paper FDACS-13692"}</Button>
      {problem && <ActionFeedback error>{problem}</ActionFeedback>}
    </div>
  );
}

// The customer's consumer-notices list. null = not loaded; loadFailed = the
// last request failed (Preview stays off until a retry loads it).
function useConsumerNotices(customerId, open) {
  const [noticeList, setNoticeList] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadNotices = useCallback(async () => {
    setLoadFailed(false);
    try {
      const response = await adminFetch(`/admin/customers/${encodeURIComponent(customerId)}/consumer-notices`);
      const data = response.ok ? await response.json().catch(() => null) : null;
      setNoticeList(data?.notices ? data : null);
      setLoadFailed(!data?.notices);
    } catch {
      setNoticeList(null);
      setLoadFailed(true);
    }
  }, [customerId]);
  useEffect(() => { if (open) loadNotices(); }, [open, loadNotices]);
  return { noticeList, loadFailed, loadNotices };
}

// The notice part of the form: a load problem with a retry, or the panel.
function NoticeSection({ customerId, noticeList, loadFailed, onFile, cutoff, onReload }) {
  if (loadFailed) {
    return <ActionFeedback error onRetry={onReload}>Could not load the FDACS-13692 notices for this customer, so Preview stays off.</ActionFeedback>;
  }
  if (!noticeList) return null;
  const late = onFile ? null : lateConsumerNotice(noticeList.notices);
  return <ConsumerNoticePanel customerId={customerId} onFile={onFile} late={late} cutoff={cutoff} onUploaded={onReload} />;
}

export default function IssueWarrantyDialog({ open, onClose, project, findings }) {
  const [basisKind, setBasisKind] = useState("master");
  const base = useMemo(() => pretreatWarrantyValues({ project, findings, basisKind }), [project, findings, basisKind]);
  const [basisDate, setBasisDate] = useState("");
  const [treatmentPrice, setTreatmentPrice] = useState("");
  const [planPrice, setPlanPrice] = useState(base.warranty.plan_price);
  const [renewalFee, setRenewalFee] = useState("");
  const [issuerName, setIssuerName] = useState("");
  const [issuerTitle, setIssuerTitle] = useState("");
  const [structures, setStructures] = useState(base.warranty.structures);
  const [noticeLocation, setNoticeLocation] = useState("");
  const [payer, setPayer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState(false);
  const [preview, setPreview] = useState(null);
  const [reviewed, setReviewed] = useState(false);
  const { noticeList, loadFailed, loadNotices } = useConsumerNotices(project.customer_id, open);

  const noticeOnFile = noticeList ? consumerNoticeOnFile(noticeList.notices, base.treatment.initial_date, basisDate) : null;
  const { basisProblem, ready } = warrantyIssueReadiness(base, {
    basisDate, treatmentPrice, planPrice, renewalFee, issuerName, issuerTitle, structures, noticeLocation, payer,
  }, { noticeOnFile: Boolean(noticeOnFile) });
  const lateDays = daysSinceTreatment(base.warranty.start_date, base.warranty.issue_date);

  // The server builds every job field from the saved certificate and
  // stamps the issue date; only the office's own fields go up.
  const requestBody = (extra) => {
    const values = {
        warranty: {
          structures: structures.trim(),
          notice_location: noticeLocation.trim(),
          payer: payer.trim(),
          treatment_price: treatmentPrice.trim(),
          plan_price: planPrice.trim(),
          renewal_fee: renewalFee.trim(),
        },
        basis: { kind: basisKind, date: basisDate.trim() },
        issuer: { name: issuerName.trim(), title: issuerTitle.trim() },
    };
    // No propertyAddress or recipientName override: the server refuses them.
    return { customerId: project.customer_id, projectId: project.id, values, ...extra };
  };

  const run = async (step) => {
    setBusy(true);
    setError("");
    try {
      await step();
    } catch (err) {
      setError(err.message || "Could not create the warranty.");
    } finally {
      setBusy(false);
    }
  };

  const showPreview = () => run(async () => {
    const response = await adminFetch(
      `/admin/document-templates/${encodeURIComponent(NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY)}/issue-preview`,
      { method: "POST", body: requestBody() },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return setError(issueError(data, "Could not build the warranty text."));
    setReviewed(false);
    setPreview({ text: data.body, hash: data.renderHash, warnings: data.warnings });
  });

  const issue = () => run(async () => {
    const response = await adminFetch(
      `/admin/document-templates/${encodeURIComponent(NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY)}/contracts`,
      { method: "POST", body: requestBody({ confirmedRenderHash: preview.hash }) },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return setError(issueError(data, "Could not create the warranty."));
    setCreated(true);
  });

  if (!open) return null;
  return (
    <Dialog open size="md" onClose={onClose}>
      <DialogHeader><DialogTitle>Issue new construction warranty</DialogTitle></DialogHeader>
      <DialogBody className="grid grid-cols-1 gap-4 text-14 text-ink-primary">
        <div className="text-ink-secondary">
          {base.warranty.plan || "No plan on the certificate"} · treated {base.treatment.initial_date || "date missing"} · runs
          from the {base.warranty.start_basis} treatment date {base.warranty.start_date || "—"} · covered
          through {base.warranty.term_end || "—"} · {base.treatment.product || "product missing"}. Florida requires the
          warranty within 30 days of that date.
        </div>
        {basisKind === "master" && !base.warranty.start_date && (
          <div role="status" className="text-alert-fg">
            A builder lot warranty runs from the final exterior treatment. Record its date on the certificate and send the
            certificate again first.
          </div>
        )}
        {lateDays != null && lateDays > 30 && (
          <div role="status">
            Treated {lateDays} days ago: past the 30-day limit in Rule 5E-14.105(3)(a). Send it today.
          </div>
        )}
        {created ? (
          // The server saves it as a draft with no link: it counts as sent
          // only when Document Requests sends it (email, text or copy link).
          <div role="status">
            Warranty saved as a draft. Nothing has gone to the owner yet. Send it from Contracts → Document Requests.
          </div>
        ) : preview ? (
          <WarrantyPreview text={preview.text} warnings={preview.warnings} reviewed={reviewed} onReviewed={setReviewed} />
        ) : (
          <>
            <Field id="warranty-basis" label="Contract signed before treatment (Rule 5E-14.105(2))">
              <Select value={basisKind} onChange={(e) => setBasisKind(e.target.value)}>
                <option value="master">Builder master agreement</option>
                <option value="signed">Signed by the owner or agent before treatment</option>
              </Select>
            </Field>
            <Field id="warranty-basis-date" label={basisKind === "master" ? "Master agreement date (MM/DD/YYYY)" : "Date signed (MM/DD/YYYY)"} error={basisProblem}>
              <Input value={basisDate} onChange={(e) => setBasisDate(e.target.value)} />
            </Field>
            <NoticeSection
              customerId={project.customer_id}
              noticeList={noticeList}
              loadFailed={loadFailed}
              onFile={noticeOnFile}
              cutoff={consumerNoticeCutoff(base.treatment.initial_date, basisDate)}
              onReload={loadNotices}
            />
            <Field id="warranty-notice-location" label="Treatment notice posted at (F.S. 482.226(5))">
              <Input value={noticeLocation} onChange={(e) => setNoticeLocation(e.target.value)} placeholder="e.g. on the wall beside the electric panel in the garage" />
            </Field>
            <Field id="warranty-structures" label="Structures covered">
              <Input value={structures} onChange={(e) => setStructures(e.target.value)} />
            </Field>
            <Field id="warranty-payer" label="Treatment paid by (builder or owner)">
              <Input value={payer} onChange={(e) => setPayer(e.target.value)} placeholder="Name of who paid for this treatment" />
            </Field>
            <Field id="warranty-treatment-price" label="Treatment price">
              <Input value={treatmentPrice} onChange={(e) => setTreatmentPrice(e.target.value)} placeholder="$0.00" />
            </Field>
            <Field id="warranty-plan-price" label="Plan price">
              <Input value={planPrice} onChange={(e) => setPlanPrice(e.target.value)} placeholder="$0.00" />
            </Field>
            <Field id="warranty-renewal-fee" label={basisKind === "master" ? "Annual renewal fee (fixed through year 5, not more than $149.00)" : "Annual renewal fee (fixed through year 5)"}>
              <Input value={renewalFee} onChange={(e) => setRenewalFee(e.target.value)} placeholder="$0.00" />
            </Field>
            <Field id="warranty-issuer-name" label="Signed for Waves by">
              <Input value={issuerName} onChange={(e) => setIssuerName(e.target.value)} />
            </Field>
            <Field id="warranty-issuer-title" label="Title">
              <Input value={issuerTitle} onChange={(e) => setIssuerTitle(e.target.value)} />
            </Field>
          </>
        )}
        {error && !created && <ActionFeedback error>{error}</ActionFeedback>}
      </DialogBody>
      <IssueFooter
        stage={created ? "done" : preview ? "review" : "edit"}
        canPreview={ready && !busy}
        canCreate={reviewed && !busy}
        busy={busy}
        onClose={onClose}
        onBack={() => setPreview(null)}
        onPreview={showPreview}
        onCreate={issue}
      />
    </Dialog>
  );
}

// The "Issue warranty" button on a pre-treat certificate. Rule
// 5E-14.105(3): a new-building pre-treat gets a written warranty within 30
// days; an addition to an existing building (no plan years) gets none. The
// warranty has wording for a soil barrier, Bora-Care alone, or a soil
// barrier with Bora-Care as its secondary treatment.
// It reads the certificate as sent (the copy the server issues from); before
// any send it reads the live findings only to show the button, disabled.
export function IssueWarrantyAction({ project, findings, allowed, blocked }) {
  const [open, setOpen] = useState(false);
  const sent = sentCertificate(project);
  const eligible = allowed
    && project?.project_type === "pre_treatment_termite_certificate"
    && Boolean(project?.customer_id)
    && warrantyEligible(sent ? sent.findings : findings || {});
  if (!eligible) return null;
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={blocked || !sent} title={sent ? undefined : "Send the certificate first"}>Issue warranty</Button>
      {open && <IssueWarrantyDialog open onClose={() => setOpen(false)} project={sent.project} findings={sent.findings} />}
    </>
  );
}
