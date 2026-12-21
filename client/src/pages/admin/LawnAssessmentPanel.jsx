// admin-ui-standard: v1
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useState, useEffect, useRef } from "react";
import { cleanSearchInput, matchesRecordQuery } from "@search-query";
import { ArrowLeft, Plus } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  Input, SearchInput,
  Select,
  Textarea,
  UiSurface,
  cn,
} from "../../components/ui";
import lawnScores from "@lawn-scores";
import LawnVisitReview, { createVisitReview, visitReviewPayload } from "../../components/lawn/LawnVisitReview";
import { formatETDateOnly } from "../../lib/timezone";
import { invoiceDateOnly } from "../../lib/invoiceDates";
import { adminFetch } from "../../utils/admin-fetch";
import { formatPhone } from "../../lib/formatPhone";
import { formatTimeWindow } from "../../components/schedule/timeWindow";

// A refusal reads as the server's own reasons (the profile fields that failed)
// or its one-line error ("Photo 2 is 6.1 MB …"), never a bare status code.
function reasonOf(e) {
  const details = Array.isArray(e?.details?.details) ? e.details.details.filter((d) => typeof d === "string") : [];
  return details.length ? details.join("; ") : e.message;
}

// The result of the last action, shown beside the button that ran it (no pop-up to dismiss).
function StepNotice({ notice }) {
  if (!notice) return null;
  return <ActionFeedback error={notice.error} className="mb-3">{notice.text}</ActionFeedback>;
}

const MAX_PHOTOS = 3;

const LEAVE_QUESTIONS = {
  capture: "Leave without analyzing these photos?",
  analyzing: "Leave before the analysis finishes?",
  review: "Leave without confirming the scores?",
  profile: "Leave without saving the turf profile?",
};

// Resolves null when the file cannot be read, so one bad file never stalls a pick.
function readPhoto(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const resized = await resizeImage(ev.target.result, 1600, 0.85);
      resolve({ data: resized, preview: resized });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

// Server row → form state: null becomes "" so the inputs stay controlled, and a
// DATE (sent as a UTC-midnight timestamp) becomes the YYYY-MM-DD a date input shows.
function profileForm(row) {
  const form = { ...EMPTY_TURF_PROFILE };
  for (const [k, v] of Object.entries(row || {})) form[k] = v == null ? (EMPTY_TURF_PROFILE[k] ?? "") : v;
  if (form.soil_test_date) form.soil_test_date = invoiceDateOnly(form.soil_test_date) || "";
  return form;
}

// Score bands keep their accepted meaning (75 and up good, 50 and up watch,
// under 50 poor) in theme colors that hold in dark mode.
const scoreTone = (v) =>
  v >= 75 ? "text-waves-success" : v >= 50 ? "text-warn-fg" : "text-alert-fg";

// The server sends a visit's start as a TIME ("08:00:00"): show "8:00 AM".
const visitTime = (start) =>
  /^\d{1,2}:\d{2}(:\d{2})?$/.test(start || "") ? formatTimeWindow(start) : start;

// Readable names for the stored profile values (the values never change).
const OPTION_LABELS = { st_augustine: "St. Augustine", in_ground: "In-ground" };
const optionLabel = (value) =>
  OPTION_LABELS[value] || (value.charAt(0).toUpperCase() + value.slice(1)).replace(/_/g, " ");

// Claude and Gemini disagreed by more than 20 points (one flag per photo, so
// metrics are counted). The visit read sends no flags.
function DivergenceNote({ flags }) {
  const count = new Set((flags || []).map((f) => f.metric)).size;
  if (!count) return null;
  return (
    <div role="note" className="waves-tint-warn mb-3 rounded-[10px] border p-3">
      AI models disagreed on {count} metric{count === 1 ? "" : "s"} by more
      than 20 points. Check the marked tiles by eye before confirming.
    </div>
  );
}

// GATE_LAWN_SCORE_SCALE_V2: an analysis read under score scale 2 (its row says so).
const readsScale2 = (result) => Number(result?.assessment?.score_scale) === 2;

function resizeImage(dataUrl, maxEdge = 1600, quality = 0.85) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const longEdge = Math.max(img.width, img.height);
      if (longEdge <= maxEdge) {
        resolve(dataUrl);
        return;
      }
      const scale = maxEdge / longEdge;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => resolve(dataUrl); // fall through with original on decode error
    img.src = dataUrl;
  });
}

// Allowed values mirror server/routes/admin-customer-turf-profile.js.
// Keep them in sync — the API rejects anything outside the closed set.
// sun_exposure uses 'heavy_shade' (not 'shade') so the value name
// signals severity to the future plan engine.
const TURF_PROFILE_OPTIONS = {
  grass_type: [
    "st_augustine",
    "bermuda",
    "zoysia",
    "bahia",
    "mixed",
    "unknown",
  ],
  sun_exposure: ["full_sun", "partial_shade", "heavy_shade"],
  irrigation_type: ["in_ground", "manual", "none", "mixed"],
};

const EMPTY_TURF_PROFILE = {
  grass_type: "",
  track_key: "",
  cultivar: "",
  sun_exposure: "",
  lawn_sqft: "",
  irrigation_type: "",
  irrigation_inches_per_week: "",
  municipality: "",
  county: "",
  soil_test_date: "",
  soil_ph: "",
  known_chinch_history: false,
  known_disease_history: false,
  known_drought_stress: false,
  annual_n_budget_target: "",
  active: true,
};

// Non-blocking framing helper rendered directly on the photo capture step.
// Keeps the 1-line angle/distance cue visible without gating the screen behind
// a first-run modal (owner 2026-12-19).
function CapturePhotoTips({ open, onToggle }) {
  return (
    <div className="mb-3 rounded-md border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-ui-body text-ink-secondary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>45° angle, 6–8 ft of turf, avoid shadows and feet.</span>
        <Button
          variant="ghost"
          aria-expanded={open}
          onClick={onToggle}
          className="shrink-0"
        >
          {open ? "Hide tips" : "Photo tips"}
        </Button>
      </div>
      {open && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-ui-body text-ink-secondary">
          <li>Stand upright, point camera at the turf at roughly 45°, capture a 6–8 ft area of lawn.</li>
          <li>Avoid shadows and feet in frame.</li>
          <li>Take 1–3 photos per visit: front yard, side yard, trouble spots.</li>
        </ul>
      )}
    </div>
  );
}

// The customer search on the list step. While it is on screen the hub header
// shows New Assessment, which puts the cursor in this search.
function CustomerSearch({ value, onChange, onSecondaryNav }) {
  const searchRef = useRef(null);
  useEffect(() => {
    if (!onSecondaryNav) return undefined;
    onSecondaryNav({
      actions: [
        { key: "new-assessment", label: "New Assessment", icon: Plus, onClick: () => searchRef.current?.focus() },
      ],
    });
    return () => onSecondaryNav(null);
  }, [onSecondaryNav]);
  return (
    <SearchInput
      ref={searchRef}
      value={value}
      onChange={onChange}
      aria-label="Search today's lawn customers"
    />
  );
}

// The Field tab of AssessmentsHubPage. The hub owns the page header; Back is an
// inline button here. With `onSecondaryNav` the hub header also owns New
// Assessment (same spot as Schedule's Add Appointment): it puts the cursor in
// the customer search, and tapping a customer starts their assessment.
export default function LawnAssessmentPanel({ onSecondaryNav }) {
  // 'profile' step lets the tech edit a customer's turf profile from
  // the lawn-care surface — feeds the WaveGuard plan engine later.
  const [step, setStep] = useState("select"); // select, capture, analyzing, review, history, profile
  // An answer given after the step changed (the analysis finished under the
  // question) is dropped: the operator asks again from the new step.
  const { dialog, ask } = useAdminDialogs(step);
  const [customers, setCustomers] = useState([]);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [search, setSearch] = useState("");
  const [photos, setPhotos] = useState([]); // { data, preview, file }
  const [notice, setNotice] = useState(null); // { text, error? }
  const [result, setResult] = useState(null);
  const [visitReview, setVisitReview] = useState(null);
  const [turfProfile, setTurfProfile] = useState(EMPTY_TURF_PROFILE);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);
  // GATE_LAWN_BERMUDA_REMOVAL: the server says the switch is available only
  // while the gate is on (the key is absent otherwise).
  const [bermudaRemovalAvailable, setBermudaRemovalAvailable] = useState(false);
  const bermudaRemovalEligibleGrass = ["st_augustine", "zoysia"].includes(turfProfile?.grass_type);
  const [bermudaRemovalSaving, setBermudaRemovalSaving] = useState(false);
  const [lawnSqftReadOnly, setLawnSqftReadOnly] = useState(false);
  // The county field was EDITED in this session. The save re-sends every
  // loaded field, so the server needs an explicit signal that the county
  // was reviewed for the current address — after a move, that review is
  // what lets the weekly watering plan trust the profile county again.
  const [countyTouched, setCountyTouched] = useState(false);
  const [grassTouched, setGrassTouched] = useState(false);
  // Move stamp the loaded turf form was rendered against (freshness token
  // echoed on save — codex #3565 gh-r44).
  const profileHomeStampRef = useRef(null);
  // The profile form holds edits that were never sent (Back warns first).
  const profileDirty = useRef(false);
  // Tech-confirmed scores, seeded from the /assess scores. The tech only fills
  // a metric the AI left blank (see fillTechScore); recordTechCalibration on
  // the server compares these with the AI read.
  const [techScores, setTechScores] = useState(null);
  const [protocolChecks, setProtocolChecks] = useState({
    irrigation_inches_per_week: "",
    protocol_field_notes: "",
  });
  const [confirming, setConfirming] = useState(false);
  const [assessmentConfirmed, setAssessmentConfirmed] = useState(false);
  const [history, setHistory] = useState([]);
  const [showPhotoTips, setShowPhotoTips] = useState(false);
  const fileRef = useRef(null);
  // Every step change takes a new view number. A history, profile or analysis
  // response for an earlier view (another customer, or a view the operator
  // left) is dropped, so A's data never shows, or saves, under B's name.
  const viewSeq = useRef(0);
  const startView = () => {
    setNotice(null);
    // A confirmation still in flight for the view being left must not hold
    // the next review's Confirm button.
    setConfirming(false);
    return ++viewSeq.current;
  };
  // loading | ready | failed: a failed read is never "nothing scheduled".
  const [customersState, setCustomersState] = useState("loading");
  const [customersAttempt, setCustomersAttempt] = useState(0);
  const [serverMatches, setServerMatches] = useState({ q: "", rows: [] });

  // Load customers
  useEffect(() => {
    setCustomersState("loading");
    adminFetch("/admin/lawn-assessment/customers")
      .then((d) => {
        setCustomers(d.customers || []);
        setCustomersState("ready");
      })
      .catch(() => setCustomersState("failed"));
  }, [customersAttempt]);

  // The server search can match what a list row does not carry (another home,
  // a second contact, a customer past the first 50). Its rows show only while
  // the same search is typed; clearing the search restores today's list.
  useEffect(() => {
    const cleaned = cleanSearchInput(search);
    if (cleaned.length < 2) return undefined;
    let cancelled = false;
    const t = setTimeout(() => {
      adminFetch(
        `/admin/lawn-assessment/customers?q=${encodeURIComponent(cleaned)}`,
      )
        .then((d) => {
          if (!cancelled) setServerMatches({ q: cleaned, rows: d.customers || [] });
        })
        .catch(() => {});
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search]);

  const cleanedSearch = cleanSearchInput(search);
  const localMatches = customers.filter((c) => matchesRecordQuery(
    [c.firstName, c.lastName, c.address, c.email],
    search,
    { phones: [c.phone] },
  ));
  // A customer with two visits today is two rows: key by visit when there is one.
  const rowKey = (c) => c.serviceId || c.id;
  const shownKeys = new Set(localMatches.map(rowKey));
  // Review entries lock while a confirmation is in flight and once it succeeds.
  const locked = confirming || assessmentConfirmed;
  const filteredCustomers = localMatches.concat(
    (serverMatches.q === cleanedSearch ? serverMatches.rows : []).filter((c) => !shownKeys.has(rowKey(c))),
  );

  // Picked photos are kept in pick order up to the cap, and the extra ones are
  // counted on screen. A read that finishes after the operator left is dropped.
  const handlePhotoCapture = async (e) => {
    const picked = Array.from(e.target.files);
    e.target.value = "";
    const seq = viewSeq.current;
    const read = (await Promise.all(picked.slice(0, MAX_PHOTOS - photos.length).map(readPhoto))).filter(Boolean);
    if (seq !== viewSeq.current) return;
    setPhotos((prev) => [...prev, ...read].slice(0, MAX_PHOTOS));
    const left = picked.length - read.length;
    if (left > 0) setNotice({ text: `${MAX_PHOTOS} photos per visit. ${left} not added.` });
  };

  const removePhoto = (idx) =>
    setPhotos((prev) => prev.filter((_, i) => i !== idx));

  const handleAnalyze = async () => {
    if (!selectedCustomer || photos.length === 0) return;
    const seq = startView();
    setStep("analyzing");
    try {
      const photoData = photos.map((p) => ({
        data: p.data.split(",")[1], // base64 without prefix
        mimeType: p.data.match(/data:([^;]+)/)?.[1] || "image/jpeg",
      }));
      const r = await adminFetch("/admin/lawn-assessment/assess", {
        method: "POST",
        body: JSON.stringify({
          customerId: selectedCustomer.id,
          // serviceId is present when the picker showed today's scheduled
          // services; absent on the customer-only fallback path.
          serviceId: selectedCustomer.serviceId || undefined,
          photos: photoData,
        }),
      });
      if (seq !== viewSeq.current) return;
      // HTTP 200 with success:false (every photo failed the quality check, or
      // the AI read failed) stores no assessment: stay on capture with the
      // server's retake message instead of an empty, unconfirmable scorecard.
      if (r.success === false || !r.assessment?.id) {
        throw new Error(r.message || "no assessment was returned");
      }
      setResult(r);
      setVisitReview(createVisitReview(r.visitAssessment, r.assessment?.observations !== undefined ? r.assessment.observations : r.observations));
      // The AI's grass read needs nothing here: the server already stored it on
      // a profile that had none, and the profile view always reads the server.
      setAssessmentConfirmed(false);
      // Seed from the server's season-adjusted scores so the review
      // tiles match what will be persisted if the tech makes no changes.
      const initialScores = r.adjustedScores || r.displayScores;
      setTechScores({ ...initialScores });
      setProtocolChecks({ irrigation_inches_per_week: "", protocol_field_notes: "" });
      setStep("review");
    } catch (e) {
      if (seq !== viewSeq.current) return;
      setNotice({ error: true, text: "Analysis failed: " + reasonOf(e) });
      setStep("capture");
    }
  };

  const handleConfirm = async () => {
    if (!result?.assessment?.id) return;
    // A confirmation is not a view change. One that lands after the operator
    // left, or opened another customer, changes nothing on screen.
    const seq = viewSeq.current;
    setConfirming(true);
    try {
      // The analysis seeded every score key; the tech only fills a blank one.
      const adjustedScores = { ...techScores };
      // Stress is never edited here on scale 1 (this panel only ever fills
      // Fungus/Thatch when the AI left them blank) — drop it so the server
      // always derives it itself from whatever Fungus/Thatch end up known,
      // rather than echoing back a value the client happens to be holding.
      // Score scale 2 (GATE_LAWN_SCORE_SCALE_V2): Condition is a rating the
      // server never derives, so a Condition the AI left blank is filled here
      // like any other blank score; an AI-rated one is still dropped.
      const aiCondition = lawnScores.lawnScoreValue(
        (result.adjustedScores || result.displayScores)?.stress_damage,
      );
      if (!(readsScale2(result) && aiCondition == null)) {
        delete adjustedScores.stress_damage;
      }
      const protocol_field_checks = Object.fromEntries(
        Object.entries(protocolChecks).filter(
          ([, value]) => value !== "" && value !== null,
        ),
      );
      const response = await adminFetch("/admin/lawn-assessment/confirm", {
        method: "POST",
        body: JSON.stringify({
          assessmentId: result.assessment.id,
          adjustedScores,
          protocol_field_checks,
          ...visitReviewPayload(visitReview),
        }),
      });
      if (seq !== viewSeq.current) return;
      setResult((prev) => ({
        ...prev,
        assessment: response.assessment || prev.assessment,
        observations: response.assessment?.observations ?? prev.observations,
        visitAssessment: response.visitAssessment ?? prev.visitAssessment,
      }));
      if (response.visitAssessment) {
        setVisitReview(createVisitReview(response.visitAssessment, response.assessment?.observations));
      }
      if (response.confirmed === false) {
        setAssessmentConfirmed(false);
        setNotice({ text: "Scores saved. Complete the missing scores before confirming." });
      } else {
        setAssessmentConfirmed(true);
        setNotice({ text: "Assessment confirmed." });
      }
    } catch (e) {
      if (seq === viewSeq.current) setNotice({ error: true, text: "Confirm failed: " + reasonOf(e) });
    } finally {
      if (seq === viewSeq.current) setConfirming(false);
    }
  };

  const finishAssessment = () => {
    startView();
    setStep("select");
    setPhotos([]);
    setResult(null);
    setTechScores(null);
    setProtocolChecks({
      irrigation_inches_per_week: "",
      protocol_field_notes: "",
    });
    setAssessmentConfirmed(false);
    setSelectedCustomer(null);
  };

  // Scores read from the photos stay fixed on this panel; the only entry is a
  // metric the AI left blank (this control renders for those alone). The visit
  // completion screen lets the tech change any score until Confirm (owner
  // 2026-10-04), and the server accepts either.
  const fillTechScore = (key, rawValue) => {
    setTechScores((prev) => {
      if (!prev) return prev;
      if (rawValue === "") return { ...prev, [key]: null };
      const n = Number(rawValue);
      if (!Number.isFinite(n)) return prev;
      return { ...prev, [key]: Math.max(0, Math.min(100, Math.round(n))) };
    });
  };

  // History and Profile open at once with "Loading…" (a slow field connection
  // never looks like a dead tap); a failed read goes back to the list and says so.
  const loadHistory = async (customerId) => {
    const seq = startView();
    setHistory(null);
    setStep("history");
    try {
      const d = await adminFetch(
        `/admin/lawn-assessment/history/${customerId}`,
      );
      if (seq !== viewSeq.current) return;
      // The server sends oldest first; the latest visit reads first.
      setHistory([...(d.history || [])].reverse());
    } catch (e) {
      if (seq !== viewSeq.current) return;
      setStep("select");
      setNotice({ error: true, text: "Couldn't load history: " + reasonOf(e) });
    }
  };

  const loadTurfProfile = async (customerId) => {
    const seq = startView();
    setProfileLoading(true);
    setStep("profile");
    try {
      const d = await adminFetch(`/admin/customers/${customerId}/turf-profile`);
      if (seq !== viewSeq.current) return;
      profileHomeStampRef.current = d.irrigation_home_changed_at ?? null;
      setBermudaRemovalAvailable(d.bermudaRemovalAvailable === true);
      setLawnSqftReadOnly(d.lawnSqftReadOnly === true);
      // Server returns { profile: row | null }.
      setTurfProfile(profileForm(d.profile));
      setCountyTouched(false);
      setGrassTouched(false);
      profileDirty.current = false;
    } catch (e) {
      if (seq !== viewSeq.current) return;
      setStep("select");
      setNotice({ error: true, text: "Couldn't load the turf profile: " + reasonOf(e) });
    } finally {
      if (seq === viewSeq.current) setProfileLoading(false);
    }
  };

  const saveTurfProfile = async () => {
    if (!selectedCustomer) return;
    // A save is not a view change: read the view number, never bump it. The
    // result still shows, naming its customer, but a save that lands after the
    // operator opened another customer must not refill that customer's form.
    const seq = viewSeq.current;
    const name = `${selectedCustomer.firstName} ${selectedCustomer.lastName}`;
    // Strip empty strings so the API receives null/undefined instead of
    // empty strings that fail numeric/date parsing on the server.
    const payload = {
      ...Object.fromEntries(
        Object.entries(turfProfile).filter(([k, v]) => v !== "" && v !== null && !(lawnSqftReadOnly && k === "lawn_sqft")),
      ),
      county_confirmed: countyTouched,
      grass_confirmed: grassTouched,
      confirmed_as_of: profileHomeStampRef.current ?? null,
    };
    profileDirty.current = false;
    setProfileSaving(true);
    try {
      const d = await adminFetch(
        `/admin/customers/${selectedCustomer.id}/turf-profile`,
        {
          method: "PUT",
          body: JSON.stringify(payload),
        },
      );
      setNotice({ text: `Turf profile saved for ${name}.` });
      if (seq !== viewSeq.current) return;
      setCountyTouched(false);
      setGrassTouched(false);
      // Reflect the saved row back into form state so the user sees
      // any server-applied normalisation immediately.
      setTurfProfile(profileForm(d.profile));
    } catch (e) {
      if (seq === viewSeq.current) profileDirty.current = true;
      setNotice({ error: true, text: `Turf profile not saved for ${name}: ${reasonOf(e)}` });
    } finally {
      setProfileSaving(false);
    }
  };

  // The staff switch saves on its own (the server stamps who and when); the
  // general profile save never carries it.
  const saveBermudaRemoval = async (enabled) => {
    if (!selectedCustomer) return;
    const seq = viewSeq.current;
    setBermudaRemovalSaving(true);
    try {
      const d = await adminFetch(
        `/admin/customers/${selectedCustomer.id}/turf-profile/bermuda-removal`,
        { method: "PUT", body: JSON.stringify({ enabled }) },
      );
      if (seq !== viewSeq.current) return;
      setTurfProfile((prev) => ({
        ...prev,
        bermuda_removal: d.profile?.bermuda_removal === true,
      }));
    } catch (e) {
      setNotice({ error: true, text: "Bermuda removal switch failed: " + reasonOf(e) });
    } finally {
      setBermudaRemovalSaving(false);
    }
  };

  const updateProfileField = (key, value) => {
    profileDirty.current = true;
    setTurfProfile((prev) => ({ ...prev, [key]: value }));
  };

  const startAssessment = (c) => {
    startView();
    setSelectedCustomer(c);
    setStep("capture");
  };

  // Leaving drops work in progress (photos, a running analysis, an unconfirmed
  // review, unsent profile edits): warn first, never block.
  const backToSelect = async () => {
    const unsaved = {
      capture: photos.length > 0,
      analyzing: true,
      review: !assessmentConfirmed,
      profile: profileDirty.current,
    }[step];
    if (unsaved && !(await ask(LEAVE_QUESTIONS[step], { confirmLabel: "Leave", cancelLabel: "Stay" }))) return;
    startView();
    setStep("select");
    setPhotos([]);
    setResult(null);
    setAssessmentConfirmed(false);
    setShowPhotoTips(false);
  };

  return (
    // On a phone the last button scrolls clear of the lowest 140 px (tab bar, Safari).
    <UiSurface
      density="touch"
      className="mx-auto max-w-[1200px] pb-20 text-ui-body text-ink-primary md:pb-0"
    >
      {dialog}
      {step !== "select" && (
        <Button onClick={backToSelect} variant="ghost" className="mb-3 gap-2">
          <ArrowLeft size={14} aria-hidden="true" /> Back
        </Button>
      )}
      {/* STEP 1: Select Customer */}
      {step === "select" && (
        <div>
          <StepNotice notice={notice} />
          <CustomerSearch
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onSecondaryNav={onSecondaryNav}
          />{" "}
          <div className="mt-3 grid grid-cols-1 gap-2">
            {filteredCustomers.map((c) => (
              <Card
                key={rowKey(c)}
                className="flex min-w-0 flex-col gap-3 rounded-[14px] p-4 [overflow-wrap:anywhere] sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="font-medium text-ink-primary">
                    {c.windowStart && <span className="mr-2">{visitTime(c.windowStart)}</span>}
                    {`${c.firstName} ${c.lastName}`}
                  </div>
                  <div className="text-ink-secondary">
                    {[c.address, formatPhone(c.phone)].filter(Boolean).join(" · ")}
                  </div>
                  {c.serviceType && <div className="mt-1 text-ink-secondary">{c.serviceType}</div>}
                </div>
                <ActionSlider
                  // Names the row for screen readers; the time tells two visits apart.
                  label={[`${c.firstName} ${c.lastName}`, visitTime(c.windowStart)].filter(Boolean).join(", ")}
                  className="max-w-full shrink-0"
                  actions={[
                    { key: "assess", label: "Assess", onClick: () => startAssessment(c) },
                    { key: "profile", label: "Profile", onClick: () => { setSelectedCustomer(c); loadTurfProfile(c.id); } },
                    { key: "history", label: "History", onClick: () => { setSelectedCustomer(c); loadHistory(c.id); } },
                  ]}
                />
              </Card>
            ))}
            {customersState === "failed" && (
              <ActionFeedback
                error
                onRetry={() => setCustomersAttempt((n) => n + 1)}
                className="justify-center p-8 text-center"
              >
                Couldn&apos;t load today&apos;s lawn customers.
              </ActionFeedback>
            )}
            {customersState === "loading" && filteredCustomers.length === 0 && (
              <ActionFeedback className="justify-center p-8 text-center">
                Loading today&apos;s lawn customers…
              </ActionFeedback>
            )}
            {customersState === "ready" && filteredCustomers.length === 0 && (
              <ActionFeedback className="justify-center p-8 text-center">
                {cleanedSearch ? "No match." : "No lawn visits left today."}
              </ActionFeedback>
            )}
          </div>{" "}
        </div>
      )}
      {/* STEP 2: Capture Photos */}
      {step === "capture" && selectedCustomer && (
        <div className="mx-auto max-w-[480px]">
          {" "}
          <Card className="mb-4 p-4 text-center">
            {" "}
            <div className="text-ui-body font-medium text-zinc-900">
              {selectedCustomer.firstName} {selectedCustomer.lastName}
            </div>{" "}
            <div className="text-ui-caption text-ink-secondary">
              {selectedCustomer.address}
            </div>{" "}
          </Card>
          <CapturePhotoTips
            open={showPhotoTips}
            onToggle={() => setShowPhotoTips((v) => !v)}
          />
          <div className="mb-4 grid grid-cols-2 gap-2">
            {photos.map((p, i) => (
              <div key={i} className="min-w-0">
                <img
                  src={p.preview}
                  alt={`Photo ${i + 1}`}
                  className="aspect-[4/3] w-full rounded-md border-hairline border-zinc-200 object-cover"
                />
                <Button
                  onClick={() => removePhoto(i)}
                  variant="ghost"
                  aria-label={`Remove photo ${i + 1}`}
                  className="w-full"
                >
                  Remove
                </Button>
              </div>
            ))}
            {photos.length < MAX_PHOTOS && (
              <Button
                onClick={() => fileRef.current?.click()}
                className="aspect-[4/3] h-auto flex-col"
              >
                <Plus size={22} aria-hidden="true" />
                Add Photo
              </Button>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            capture="environment"
            multiple
            onChange={handlePhotoCapture}
            className="hidden"
          />
          <StepNotice notice={notice} />
          <Button
            onClick={handleAnalyze}
            disabled={photos.length === 0}
            className="w-full"
          >
            Analyze {photos.length} Photo{photos.length !== 1 ? "s" : ""} with
            AI
          </Button>{" "}
        </div>
      )}
      {/* STEP 3: Analyzing */}
      {step === "analyzing" && (
        <ActionFeedback className="justify-center p-10 text-center">
          Analyzing photos…
        </ActionFeedback>
      )}
      {/* STEP 4: Review Scores */}
      {step === "review" && result && (
        <div className="mx-auto max-w-[520px]">
          {" "}
          <Card className="mb-4 p-4">
            {" "}
            <h2 className="mb-3 text-18 font-medium text-zinc-900">
              AI Scorecard — {selectedCustomer.firstName}{" "}
              {selectedCustomer.lastName}
            </h2>
            <DivergenceNote flags={result.divergenceFlags} />
            {/* A metric the AI scored is shown as read. A metric the AI left
                blank gets an entry so the tech can fill it (see fillTechScore). */}
            <div className="grid grid-cols-2 gap-2">
              {[
                // Tech review stays granular so a blank underlying signal
                // (disease/thatch) can still be filled to complete Stress
                // derivation. Customers see the four consolidated categories
                // on the report.
                { key: "turf_density", label: "Turf Density" },
                { key: "weed_suppression", label: "Weed Suppression" },
                { key: "color_health", label: "Color Health" },
                { key: "fungus_control", label: "Fungus Control" },
                { key: "thatch_level", label: "Thatch Level" },
                // Score scale 2: Condition is its own rating, never derived.
                ...(readsScale2(result)
                  ? [{ key: "stress_damage", label: "Condition" }]
                  : []),
              ].map((m) => {
                const aiVal = lawnScores.lawnScoreValue(
                  (result.adjustedScores || result.displayScores)?.[m.key],
                );
                const flag = (result.divergenceFlags || []).find(
                  (f) => f.metric === m.key,
                );
                const read = (
                  <>
                    <div className="font-medium text-ink-primary">{m.label}</div>
                    {aiVal == null ? (
                      <>
                        <Input
                          type="number"
                          min={0}
                          max={100}
                          value={techScores?.[m.key] ?? ""}
                          aria-label={`Enter ${m.label}`}
                          disabled={locked}
                          placeholder="0-100"
                          onChange={(e) => fillTechScore(m.key, e.target.value)}
                          className="mt-1"
                        />
                        <div className="mt-1 text-ink-secondary">AI left this blank</div>
                      </>
                    ) : (
                      <div className={cn("u-nums text-22 font-medium", scoreTone(aiVal))}>
                        {aiVal}%
                      </div>
                    )}
                    {flag && (
                      <div className="mt-1">
                        Claude {flag.claude}% · Gemini {flag.gemini}%
                      </div>
                    )}
                  </>
                );
                // Not a Card: dark mode paints a card's surface over the tint.
                return flag ? (
                  <div key={m.key} className="waves-tint-warn min-w-0 rounded-[14px] border p-3">
                    {read}
                  </div>
                ) : (
                  <Card key={m.key} className="min-w-0 p-3">{read}</Card>
                );
              })}
            </div>
            <Card className="mt-3 p-3">
              <div className="mb-2 text-ui-body font-medium text-zinc-900">
                Irrigation check
              </div>
              <div className="grid gap-2.5">
                <Field label="Inches per week">
                  <Input
                    type="number"
                    min="0"
                    max="5"
                    step="0.25"
                    value={protocolChecks.irrigation_inches_per_week ?? ""}
                    onChange={(e) =>
                      setProtocolChecks((prev) => ({
                        ...prev,
                        irrigation_inches_per_week: e.target.value,
                      }))
                    }
                    placeholder="1.00"
                    disabled={locked}
                  />
                </Field>
              </div>
              <Field label="Irrigation notes" className="mt-2.5">
                <Textarea
                  value={protocolChecks.protocol_field_notes || ""}
                  onChange={(e) =>
                    setProtocolChecks((prev) => ({
                      ...prev,
                      protocol_field_notes: e.target.value,
                    }))
                  }
                  placeholder="Dry spots, overwatering, runoff, broken heads, or customer controller notes"
                  rows={2}
                  disabled={locked}
                />
              </Field>
            </Card>
            <LawnVisitReview
              visitAssessment={result.visitAssessment}
              value={visitReview}
              onChange={setVisitReview}
              disabled={locked}
            />
            {/* Observations */}
            {!result.visitAssessment && result.observations && (
              <Card className="mt-3 p-3 text-ui-body text-ink-secondary">
                {" "}
                <div className="mb-1 text-ui-body font-medium text-zinc-900">
                  AI Observations
                </div>
                {result.observations}
              </Card>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2 text-ink-secondary">
              Season: <Badge tone="neutral">{result.season}</Badge>
              {result.isBaseline && (
                <Badge tone="warn">This is the baseline assessment</Badge>
              )}
            </div>
          </Card>
          <StepNotice notice={notice} />
          {/* No visit today (the office's customer list): the confirm route texts
              the customer their lawn report, since no visit text will follow. */}
          {!selectedCustomer.serviceId && (
            <div role="note" className="waves-tint-warn mb-3 rounded-[10px] border p-3 text-ui-body">
              No visit today: Confirm also texts the customer their lawn report.
            </div>
          )}
          {assessmentConfirmed ? (
            <Button onClick={finishAssessment} className="w-full">
              Done
            </Button>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Button onClick={handleConfirm} disabled={confirming}>
                {confirming ? "Confirming..." : "Confirm Scores"}
              </Button>
              <Button
                onClick={() => { setNotice(null); setStep("capture"); }}
                disabled={confirming}
              >
                Retake
              </Button>
            </div>
          )}
        </div>
      )}
      {/* HISTORY VIEW */}
      {step === "history" && (
        <div>
          {" "}
          <h2 className="mb-3 text-18 font-medium text-zinc-900">
            {selectedCustomer.firstName} {selectedCustomer.lastName} —
            Assessment History
          </h2>
          {!history?.length ? (
            <ActionFeedback className="justify-center p-10 text-center">
              {history ? "No assessments yet" : "Loading…"}
            </ActionFeedback>
          ) : (
            history.map((a, i) => (
              <Card key={a.id || i} className="mb-2 p-4">
                {" "}
                <div className="mb-2 flex items-center justify-between">
                  {" "}
                  <div className="flex flex-wrap items-center gap-2">
                    {" "}
                    <span className="text-ui-body font-medium text-zinc-900">
                      {/* A DATE column arrives as UTC midnight; read it as
                          its calendar day, not an instant (10/30 showed 10/29). */}
                      {formatETDateOnly(a.service_date, { month: "numeric", day: "numeric", year: "numeric" })}
                    </span>{" "}
                    <Badge tone="neutral">{a.season}</Badge>
                    {a.is_baseline && <Badge tone="warn">Baseline</Badge>}
                    {!a.confirmed_by_tech && <Badge tone="neutral">Not confirmed</Badge>}
                  </div>{" "}
                </div>{" "}
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-6 md:gap-3">
                  {[
                    ["Turf", a.turf_density],
                    ["Weed", a.weed_suppression],
                    ["Color", a.color_health],
                    ["Fungus", a.fungus_control],
                    ["Thatch", a.thatch_level],
                    // Score scale 2 rates Condition on its own; scale 1 derived it.
                    ...(Number(a.score_scale) === 2 ? [["Condition", a.stress_damage]] : []),
                  ].map(([label, raw]) => {
                    // A metric nobody scored is "—", never a red 0%.
                    const val = lawnScores.lawnScoreValue(raw);
                    return (
                    <div key={label} className="min-w-0 text-center">
                      {" "}
                      <div
                        className={cn(
                          "u-nums font-medium md:text-16",
                          val == null ? "text-ink-secondary" : scoreTone(val),
                        )}
                      >
                        {val == null ? (
                          <>
                            <span aria-hidden="true">—</span>
                            <span className="sr-only">Not scored</span>
                          </>
                        ) : `${val}%`}
                      </div>{" "}
                      <div className="truncate text-ui-caption text-ink-secondary">
                        {label}
                      </div>{" "}
                    </div>
                    );
                  })}
                </div>
                {a.observations && (
                  <div className="mt-2 text-ui-caption text-ink-secondary">
                    {a.observations}
                  </div>
                )}
              </Card>
            ))
          )}
        </div>
      )}
      {/* TURF PROFILE VIEW — minimal form for the WaveGuard plan engine inputs */}
      {step === "profile" && (
        <div className="mx-auto max-w-[520px]">
          {" "}
          <h2 className="mb-3 text-18 font-medium text-zinc-900">
            {selectedCustomer.firstName} {selectedCustomer.lastName} — Turf
            Profile
          </h2>
          {profileLoading ? (
            <ActionFeedback className="justify-center p-10 text-center">
              Loading…
            </ActionFeedback>
          ) : (
            <Card className="p-4">
              {/* Selects */}
              {[
                ["grass_type", "Grass type", TURF_PROFILE_OPTIONS.grass_type],
                [
                  "sun_exposure",
                  "Sun exposure",
                  TURF_PROFILE_OPTIONS.sun_exposure,
                ],
                [
                  "irrigation_type",
                  "Irrigation",
                  TURF_PROFILE_OPTIONS.irrigation_type,
                ],
              ].map(([key, label, opts]) => (
                <Field key={key} label={label} className="mb-3">
                  <Select
                    value={turfProfile[key] || ""}
                    // Reviewing the grass without changing it (Bahia → Bahia
                    // move) must still count as a review — a native select
                    // fires no change event when the shown value is re-picked
                    // (codex #3565 gh-r46), so focusing the field marks it
                    // reviewed; a value with no review stays unconfirmed.
                    onFocus={() => {
                      if (key === "grass_type" && (turfProfile[key] || ""))
                        setGrassTouched(true);
                    }}
                    onChange={(e) => {
                      if (key === "grass_type") setGrassTouched(true);
                      updateProfileField(key, e.target.value);
                    }}
                  >
                    {" "}
                    <option value="">—</option>
                    {opts.map((o) => (
                      <option key={o} value={o}>
                        {optionLabel(o)}
                      </option>
                    ))}
                  </Select>
                </Field>
              ))}
              {/* Text/numeric inputs */}
              {[
                ["track_key", "Track key (e.g. st_augustine)", "text"],
                ["cultivar", "Cultivar (e.g. Floratam, Palmetto)", "text"],
                ["lawn_sqft", "Lawn area (sqft)", "number"],
                [
                  "irrigation_inches_per_week",
                  "Irrigation inches / week",
                  "number",
                ],
                ["municipality", "Municipality (e.g. North Port)", "text"],
                ["county", "County (e.g. Sarasota)", "text"],
                ["soil_test_date", "Last soil test date", "date"],
                ["soil_ph", "Soil pH (0–14)", "number"],
                [
                  "annual_n_budget_target",
                  "Annual N budget (lb / 1,000 sqft)",
                  "number",
                ],
              ].map(([key, label, type]) => (
                <Field
                  key={key}
                  label={label}
                  className="mb-3"
                  help={
                    key === "county"
                      ? "Sets the watering-restriction jurisdiction. After an address change, re-enter it here to confirm it for the new home."
                      : key === "lawn_sqft" && lawnSqftReadOnly
                        ? "Managed by the office."
                        : undefined
                  }
                >
                  <Input
                    type={type}
                    readOnly={key === "lawn_sqft" && lawnSqftReadOnly}
                    disabled={key === "lawn_sqft" && lawnSqftReadOnly}
                    step={
                      type === "number" &&
                      (key === "soil_ph" || key === "annual_n_budget_target")
                        ? "0.1"
                        : key === "irrigation_inches_per_week"
                          ? "0.25"
                          : undefined
                    }
                    value={turfProfile[key] ?? ""}
                    onChange={(e) => {
                      if (key === "county") setCountyTouched(true);
                      updateProfileField(key, e.target.value);
                    }}
                  />
                </Field>
              ))}
              {/* Boolean history flags */}
              <fieldset className="mb-3 mt-2 grid gap-2 border-0 p-0">
                <legend className="mb-1 text-ui-body font-medium text-zinc-900">
                  Known pressure history
                </legend>
                {[
                  ["known_chinch_history", "Chinch bug history"],
                  ["known_disease_history", "Disease history"],
                  ["known_drought_stress", "Drought stress history"],
                ].map(([key, label]) => (
                  <Checkbox
                    key={key}
                    label={label}
                    checked={!!turfProfile[key]}
                    onChange={(e) => updateProfileField(key, e.target.checked)}
                  />
                ))}
              </fieldset>
              {bermudaRemovalAvailable && (bermudaRemovalEligibleGrass || turfProfile.bermuda_removal === true) && (
                  <div className="mb-3">
                    <Checkbox
                      label="Bermuda removal add-on (April and June spot spray)"
                      checked={turfProfile.bermuda_removal === true}
                      disabled={bermudaRemovalSaving || !turfProfile.id}
                      // Turning it ON is only for St. Augustine and Zoysia; an already-enabled switch on any
                      // other grass stays visible so an admin can turn it OFF (the server allows that).
                      onChange={(e) => { if (!e.target.checked || bermudaRemovalEligibleGrass) saveBermudaRemoval(e.target.checked); }}
                    />
                    <div className="mt-1 text-ui-caption text-ink-secondary">
                      {!turfProfile.id
                        ? "Save the turf profile first."
                        : bermudaRemovalEligibleGrass
                          ? "Saves at once. St. Augustine and Zoysia only."
                          : "On for a grass this add-on does not cover. Turn it off."}
                    </div>
                  </div>
                )}
              <StepNotice notice={notice} />
              <Button
                onClick={saveTurfProfile}
                disabled={profileSaving}
                className="mt-3 w-full"
              >
                {profileSaving ? "Saving…" : "Save Turf Profile"}
              </Button>
            </Card>
          )}
        </div>
      )}
    </UiSurface>
  );
}
