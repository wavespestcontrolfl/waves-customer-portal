// admin-ui-standard: v1
/** Pre-hire verification toolkit on technician Recruiting detail (owner ruling 2026-12-15). */
import React, { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Printer, X } from "lucide-react";
import { ActionFeedback, Button, Checkbox, Input, buttonStyles } from "../../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

async function patchPrehireCheck(applicationId, payload) {
  const r = await fetch(`${API_BASE}/admin/careers/${applicationId}/prehire-checks`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) {
    let message = `HTTP ${r.status}`;
    try { const body = await r.json(); message = body.error || body.message || message; } catch { /* noop */ }
    throw new Error(message);
  }
  return r.json();
}

export const PUBLIC_LOOKUP_LINKS = [
  { label: "FDACS Licenses", href: "https://aeslicensing.fdacs.gov/" },
  { label: "NSOPW Sex Offender", href: "https://www.nsopw.gov/" },
  { label: "Manatee Clerk", href: "https://www.manateeclerk.com/" },
  { label: "Sarasota Clerk", href: "https://www.sarasotaclerk.com/" },
  { label: "Charlotte Clerk", href: "https://charlotteclerk.com/" },
  { label: "FDLE ($25)", href: "https://cchinet.fdle.state.fl.us/" },
];

export const PREHIRE_CHECKLIST_META = [
  { key: "part2_signed", label: "Job Application, Part 2 + MVR consent signed", hint: "F.S. 768.096(1)(c)-(d) & DPPA written authorization before pulling records" },
  { key: "fdle_reviewed", label: "FDLE Florida criminal check reviewed ($25)", hint: "Direct FDLE CCHInet query (F.S. 768.096(2)); add Checkr dashboard if lived out of state in last 7 yrs" },
  { key: "mvr_insurer_approved", label: "7-year FL driving record & insurer approval ($10)", hint: "FLHSMV record obtained with signed consent + Progressive driver approval before Day 1" },
  { key: "references_called", label: "Two former-employer / reference calls logged", hint: "Reasonable effort to verify prior work history (F.S. 768.096(1)(b))" },
  { key: "interview_completed", label: "Personal interview completed", hint: "Phone or in-person interview before final offer (F.S. 768.096(1)(e))" },
];

const escapeHtml = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function formatShortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });
}

export function buildPart2ConsentHtml(applicantName, dateStr) {
  const safeName = escapeHtml(applicantName || "");
  const safeDate = escapeHtml(dateStr || formatShortDate(new Date().toISOString()));
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Waves Pest Control — Job Application, Part 2 &amp; MVR Authorization</title>',
    '<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#18181b;max-width:760px;margin:24px auto;padding:0 18px;line-height:1.45;font-size:13px}h1{font-size:17px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 8px;border-bottom:1px solid #d4d4d8;padding-bottom:4px}.sub{color:#52525b;margin:0 0 14px}.row{display:flex;gap:16px;margin-bottom:10px}.field{flex:1;border-bottom:1px solid #71717a;padding:4px 0 2px;min-height:20px}.lbl{font-size:11px;color:#52525b;text-transform:uppercase}.box{border:1px solid #d4d4d8;border-radius:6px;padding:12px;margin:10px 0}.ln{border-bottom:1px solid #a1a1aa;height:22px;margin-top:6px}.sig{display:flex;gap:24px;margin-top:20px}.sig>div{flex:1}.sl{border-bottom:1px solid #18181b;height:26px}.pb{margin-bottom:14px;padding:8px 14px;border:1px solid #18181b;background:#18181b;color:#fff;border-radius:4px;cursor:pointer}@media print{.pb{display:none}.brk{page-break-before:always}}</style></head><body>',
    '<button class="pb" onclick="window.print()">Print / Save PDF</button>',
    '<h1>Waves Pest Control, LLC — Job Application, Part 2 (Finalist)</h1>',
    '<p class="sub">13649 Luxe Ave #110, Bradenton, FL 34211 · Complete before final offer (Florida Statutes § 768.096)</p>',
    `<div class="row"><div style="flex:2"><div class="lbl">Applicant Full Legal Name</div><div class="field">${safeName}</div></div><div style="flex:1"><div class="lbl">Date</div><div class="field">${safeDate}</div></div></div>`,
    '<div class="row"><div style="flex:1"><div class="lbl">Lived outside Florida in the last 7 years?</div><div class="field">&#9744; No &nbsp;&nbsp; &#9744; Yes (list states):</div></div></div>',
    '<h2>1. Pre-Hire Disclosure Questions (F.S. § 768.096(1)(c))</h2>',
    '<div class="box"><p><strong>A.</strong> Have you ever been convicted of a crime? &nbsp; &#9744; No &nbsp;&nbsp; &#9744; Yes</p><p>If Yes, state the type of crime, date of conviction, and penalty imposed (a conviction does not automatically disqualify you):</p><div class="ln"></div><div class="ln"></div></div>',
    '<div class="box"><p><strong>B.</strong> Have you ever been a defendant in a civil action for an intentional tort (e.g., assault, battery, fraud, trespass, theft/conversion, or intentional harm)? &nbsp; &#9744; No &nbsp;&nbsp; &#9744; Yes</p><p>If Yes, state the nature of the intentional tort and the disposition (outcome) of the action:</p><div class="ln"></div><div class="ln"></div></div>',
    '<h2>2. References &amp; Former Employers (F.S. § 768.096(1)(b))</h2>',
    '<div class="box"><div class="row"><div style="flex:1"><div class="lbl">Employer 1 / Supervisor</div><div class="field"></div></div><div style="flex:1"><div class="lbl">Phone &amp; Dates</div><div class="field"></div></div></div><div class="row"><div style="flex:1"><div class="lbl">Employer 2 / Supervisor</div><div class="field"></div></div><div style="flex:1"><div class="lbl">Phone &amp; Dates</div><div class="field"></div></div></div></div>',
    '<p>I certify my answers on Job Application, Part 2 are true and complete, and authorize Waves Pest Control, LLC to contact the references/former employers listed above and verify state licenses or certifications I listed.</p>',
    '<div class="sig"><div><div class="sl"></div><div class="lbl">Applicant Signature</div></div><div><div class="sl"></div><div class="lbl">Date</div></div></div>',
    '<div class="brk"></div><h1>Standalone Written Authorization — Florida Driving Record (MVR)</h1>',
    '<p class="sub">Waves Pest Control, LLC · Florida Statutes § 768.096(1)(d) and federal DPPA (18 U.S.C. § 2721)</p>',
    '<div class="box"><p>Because the Field Service Technician role requires operating a company motor vehicle, Waves Pest Control, LLC requests your written authorization to obtain your 7-year Florida driving record from FLHSMV and share driver eligibility details with our commercial auto insurer. Waves pays all record fees.</p>',
    '<p>By signing below, I authorize Waves Pest Control, LLC and its commercial auto insurance carrier/agent to obtain my driving record for employment and insurance evaluation, and for annual driving-record checks while employed as a company driver.</p>',
    `<div class="row"><div style="flex:2"><div class="lbl">Full Name on Driver's License</div><div class="field">${safeName}</div></div><div style="flex:1"><div class="lbl">Date of Birth</div><div class="field"></div></div></div>`,
    '<div class="row"><div style="flex:2"><div class="lbl">Florida Driver\'s License Number</div><div class="field"></div></div><div style="flex:1"><div class="lbl">Expiration Date</div><div class="field"></div></div></div>',
    '<div class="sig"><div><div class="sl"></div><div class="lbl">Applicant Signature</div></div><div><div class="sl"></div><div class="lbl">Date</div></div></div></div>',
    '<p class="sub">Store signed form, FDLE search receipt, and MVR copy in Waves\' locked Staff Documents folder.</p></body></html>',
  ].join("");
}

function openPart2PrintWindow(applicantName) {
  const html = buildPart2ConsentHtml(applicantName, formatShortDate(new Date().toISOString()));
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  window.open(url, "_blank", "noopener,noreferrer");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// The tools and the public lookups share one row that slides sideways when it would wrap (the owner's button rule).
const lookupLinkClass = buttonStyles({ density: "comfortable", className: "shrink-0 no-underline" });

function PrehireCheckRow({ meta, entry, saving, onSave }) {
  const [editing, setEditing] = useState(false);
  const [initials, setInitials] = useState(entry.initials || "");
  const [note, setNote] = useState(entry.note || "");

  useEffect(() => { setInitials(entry.initials || ""); setNote(entry.note || ""); }, [entry.initials, entry.note]);

  const toggle = (event) => onSave({ key: meta.key, done: event.target.checked, initials, note });
  // Closing the note without Save drops what was typed, so a later tick cannot save it.
  const toggleEditor = () => {
    if (editing) { setInitials(entry.initials || ""); setNote(entry.note || ""); }
    setEditing(!editing);
  };
  const saveMeta = async (e) => {
    e.preventDefault();
    if (await onSave({ key: meta.key, done: entry.done, initials, note })) setEditing(false);
  };

  return (
    <li className="rounded-[14px] border border-solid border-zinc-200 p-2.5 flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <label className="flex items-start gap-2.5 cursor-pointer min-w-0 flex-1">
          <Checkbox checked={Boolean(entry.done)} onChange={toggle} disabled={saving} aria-label={meta.label} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            <span className="block text-14 font-medium text-zinc-900">{meta.label}</span>
            <span className="block text-14 text-zinc-500">{meta.hint}</span>
          </span>
        </label>
        <Button type="button" size="sm" variant={editing ? "ghost" : "primary"} onClick={toggleEditor} disabled={saving}>
          {editing ? <X size={20} role="img" aria-label="Close" /> : entry.note || entry.initials ? "Edit" : "Add note"}
        </Button>
      </div>
      {(entry.done || entry.note) && !editing && (
        <div className="text-14 text-zinc-600 pl-7">
          {[entry.done && entry.checked_at ? `Checked ${formatShortDate(entry.checked_at)}` : null, entry.initials ? `by ${entry.initials}` : null, entry.note || null].filter(Boolean).join(" · ")}
        </div>
      )}
      {editing && (
        <form onSubmit={saveMeta} className="pl-7 flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
          <Input aria-label={`${meta.label} initials`} placeholder="Initials (e.g. AB)" value={initials} onChange={(e) => setInitials(e.target.value)} maxLength={10} className="sm:w-32" disabled={saving} />
          <Input aria-label={`${meta.label} note`} placeholder="Short note (date called, cert #, cleared…)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={240} className="flex-1" disabled={saving} />
          <Button type="submit" size="sm" disabled={saving}>Save</Button>
        </form>
      )}
    </li>
  );
}

export default function PrehireVettingSection({ detail, onUpdated, disabled }) {
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const inFlightRef = useRef(false);
  const saveSeqRef = useRef(0);

  const checks = detail?.prehire_checks || {};
  const doneCount = PREHIRE_CHECKLIST_META.filter((m) => checks[m.key]?.done).length;
  const applicantName = detail?.contact_snapshot?.name || "";

  useEffect(() => {
    saveSeqRef.current += 1;
    inFlightRef.current = false;
    setError(null);
    setSaving(false);
    setCopied(false);
  }, [detail?.id]);

  if (detail?.role !== "technician") return null;

  const copyName = async () => {
    if (!applicantName) return;
    try { await navigator.clipboard.writeText(applicantName); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { setError("Could not copy name to clipboard."); }
  };

  const openPrintForm = () => {
    setError(null);
    openPart2PrintWindow(applicantName);
  };

  const handleSave = async (payload) => {
    if (inFlightRef.current) return false;
    const targetId = detail.id;
    const seq = ++saveSeqRef.current;
    inFlightRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const data = await patchPrehireCheck(targetId, payload);
      if (seq === saveSeqRef.current) onUpdated?.(targetId, data.application);
      return true;
    } catch (err) {
      if (seq === saveSeqRef.current) setError(err.message || "Failed to save pre-hire check.");
      return false;
    } finally {
      if (seq === saveSeqRef.current) {
        inFlightRef.current = false;
        setSaving(false);
      }
    }
  };

  return (
    <div className="mb-4 rounded-[14px] border border-solid border-zinc-200 p-3" data-testid="prehire-vetting-section">
      <div className="text-ui-caption font-medium text-ink-secondary mb-2">Pre-hire verification ({doneCount}/{PREHIRE_CHECKLIST_META.length})</div>
      <div role="group" aria-label="Pre-hire tools" className="u-mobile-slider u-action-row flex items-center gap-2 mb-3 max-md:-mx-3 max-md:px-3 max-md:scroll-px-3 max-md:!max-w-none">
        {applicantName && (
          <Button type="button" size="sm" className="shrink-0" onClick={copyName}>
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        )}
        <Button type="button" size="sm" className="shrink-0" onClick={openPrintForm}>
          <Printer className="w-3.5 h-3.5" />
          Part 2 + MVR form
        </Button>
        {PUBLIC_LOOKUP_LINKS.map((link) => (
          <a key={link.label} href={link.href} target="_blank" rel="noopener noreferrer" className={lookupLinkClass}>
            {link.label}
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        ))}
      </div>
      {error && <ActionFeedback error className="mb-2">{error}</ActionFeedback>}
      <ul className="flex flex-col gap-2">
        {PREHIRE_CHECKLIST_META.map((meta) => (
          <PrehireCheckRow key={meta.key} meta={meta} entry={checks[meta.key] || { done: false, checked_at: null, initials: null, note: null }} saving={disabled || saving} onSave={handleSave} />
        ))}
      </ul>
      <div className="text-14 text-zinc-500 mt-2">
        Run paid checks ($25 FDLE + $10 FL MVR) on your top 1–2 finalists only. Store signed forms and PDFs in your locked Staff Documents folder. Never enter SSNs, birth dates, or criminal details here.
      </div>
    </div>
  );
}
