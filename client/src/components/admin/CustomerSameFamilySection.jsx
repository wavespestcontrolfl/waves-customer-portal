// admin-ui-standard: v1
import { useEffect, useState } from "react";
import AdminLink from "./AdminLink";
import { ActionFeedback, Button, SearchInput, useConfirmDialog } from "../ui";
import { adminFetch } from "../../utils/admin-fetch";

// "Same family" link between customer profiles (owner 2026-11-04). Staff group
// profiles so the 10% Multi-Home Discount counts them as one family.
// GET/POST/DELETE /admin/customers/:id/multi-home-family are requireAdmin, so
// the parent panel mounts this only for an admin; a technician sees nothing.
// Linking sends nothing and changes no price.

function customerName(c) {
  return [c.firstName, c.lastName].filter(Boolean).join(" ") || c.companyName || "Unnamed customer";
}

const LIVE_STAGES = new Set(["active_customer", "won", "at_risk"]);

function pickerBadges(c) {
  const notes = [];
  if (c.active === false) notes.push("Inactive");
  else if (c.pipelineStage && !LIVE_STAGES.has(c.pipelineStage)) notes.push(c.pipelineStage.replace(/_/g, " "));
  return notes.length ? ` [${notes.join(" · ")}]` : "";
}

function LinkPicker({ query, onQuery, searchFailed, results, picked, onPick, busy, onCancel, onLink }) {
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div className="text-14 text-ink-secondary">
        Profiles linked here count as one family for the 10% Multi-Home Discount. Linking sends nothing and changes no price.
      </div>
      <SearchInput aria-label="Search customers" value={query} onChange={(e) => onQuery(e.target.value)} />
      {searchFailed && <div className="text-14 text-alert-fg">The search did not load. Type again to retry.</div>}
      {Array.isArray(results) && results.length === 0 && (
        <div className="text-14 text-ink-secondary">No customer matches.</div>
      )}
      {Array.isArray(results) && results.length > 0 && (
        <ul className="flex flex-col gap-1 list-none m-0 p-0">
          {results.map((c) => (
            <li key={c.id}>
              <Button
                aria-pressed={picked?.id === c.id}
                onClick={() => onPick(c)}
                className="w-full !justify-start text-left"
              >
                {customerName(c)}{c.address ? ` · ${c.address}` : ""}{pickerBadges(c)}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="primary" className="w-full" disabled={!picked || busy} onClick={onLink}>{busy ? "Linking…" : "Link"}</Button>
      </div>
    </div>
  );
}

function FamilyMemberRow({ member }) {
  return (
    <div className="py-2" data-testid="same-family-member">
      <div className="text-14 text-zinc-900 break-words">
        <AdminLink href={`/admin/customers/${encodeURIComponent(member.id)}`} className="underline decoration-zinc-300 hover:decoration-zinc-900 text-zinc-900">
          {member.name}
        </AdminLink>
      </div>
      {member.address && <div className="text-14 text-ink-secondary break-words">{member.address}</div>}
      {!member.active && <div className="text-14 text-ink-secondary">Inactive profile (does not count until active)</div>}
      {member.active && member.qualifies === false && (
        <div className="text-14 text-ink-secondary">Not in an active customer stage (does not count toward the 10% discount)</div>
      )}
    </div>
  );
}

// Who is in this profile's family, and the Unlink control. A profile can be in
// a family with no other member on file (after a merge or a delete); it still
// gets Unlink so staff can clear it.
function FamilyMembers({ familyId, others, linking, busy, onUnlink }) {
  if (!familyId) {
    return linking ? null : <div className="text-14 text-ink-secondary">Not linked to another profile.</div>;
  }
  return (
    <div className="divide-y divide-zinc-200">
      {others.length === 0 && (
        <div className="py-2 text-14 text-ink-secondary" data-testid="same-family-alone">
          In a family, but no other profile in it is still on file (merged or deleted). Unlink to clear it, then link again.
        </div>
      )}
      {others.map((m) => <FamilyMemberRow key={m.id} member={m} />)}
      <div className="py-2"><Button variant="ghost" disabled={busy} onClick={onUnlink}>{busy ? "Working…" : "Unlink"}</Button></div>
    </div>
  );
}

export default function CustomerSameFamilySection({ customerId, refreshToken = "" }) {
  const [members, setMembers] = useState([]);
  const [familyId, setFamilyId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState("");
  const [confirm, confirmDialog] = useConfirmDialog();
  const [linking, setLinking] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(null);
  const [searchFailed, setSearchFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState(null);

  useEffect(() => {
    if (!customerId) return undefined;
    let cancelled = false;
    setLoading(true);
    setLoadErr("");
    setActionErr("");
    setLinking(false);
    adminFetch(`/admin/customers/${customerId}/multi-home-family`)
      .then((d) => {
        if (!cancelled) {
          setMembers(Array.isArray(d?.members) ? d.members : []);
          setFamilyId(d?.familyId || null);
        }
      })
      .catch((e) => {
        if (!cancelled) setLoadErr(e.message || "Could not load the family link");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [customerId, refreshToken, attempt]);

  useEffect(() => {
    const term = query.trim();
    if (!linking || term.length < 2) {
      setResults(null);
      setSearchFailed(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      adminFetch(`/admin/customers?search=${encodeURIComponent(term)}&limit=10&view=compact`)
        .then((data) => {
          if (cancelled) return;
          setResults(Array.isArray(data?.customers) ? data.customers.filter((c) => c.id !== customerId) : []);
          setSearchFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          setResults(null);
          setSearchFailed(true);
        });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [linking, query, customerId]);

  const others = members.filter((m) => !m.isSelf);

  const closeLink = () => {
    setLinking(false);
    setQuery("");
    setResults(null);
    setPicked(null);
  };

  const link = async () => {
    if (!picked || busy) return;
    setBusy(true);
    setActionErr("");
    try {
      const d = await adminFetch(`/admin/customers/${customerId}/multi-home-family`, {
        method: "POST",
        body: JSON.stringify({ otherCustomerId: picked.id }),
      });
      setMembers(Array.isArray(d?.members) ? d.members : []);
      setFamilyId(d?.familyId || null);
      closeLink();
    } catch (err) {
      setActionErr(err.message || "Could not link the profile");
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    if (busy || !(await confirm("Remove this profile from the family?", { title: "Unlink profile", confirmLabel: "Unlink profile" }))) return;
    setBusy(true);
    setActionErr("");
    try {
      const d = await adminFetch(`/admin/customers/${customerId}/multi-home-family`, { method: "DELETE" });
      setMembers(Array.isArray(d?.members) ? d.members : []);
      setFamilyId(d?.familyId || null);
    } catch (err) {
      setActionErr(err.message || "Could not remove the family link");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 pt-3 border-t border-hairline border-zinc-200" data-testid="same-family-section">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-2">
        <div className="text-16 font-semibold text-ink-primary">Same family</div>
        {!linking && !loading && !loadErr && (
          <Button variant="primary" className="w-full sm:w-auto" disabled={busy} onClick={() => { setLinking(true); setActionErr(""); }}>
            Link a profile
          </Button>
        )}
      </div>
      {loading && <div className="text-14 text-ink-secondary">Loading…</div>}
      {loadErr && <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>{loadErr}</ActionFeedback>}

      {!loading && !loadErr && (
        <FamilyMembers
          familyId={familyId}
          others={others}
          linking={linking}
          busy={busy}
          onUnlink={unlink}
        />
      )}

      {linking && (
        <LinkPicker
          query={query}
          onQuery={(value) => { setQuery(value); setPicked(null); }}
          searchFailed={searchFailed}
          results={results}
          picked={picked}
          onPick={setPicked}
          busy={busy}
          onCancel={closeLink}
          onLink={link}
        />
      )}

      {actionErr && (
        <div className="mt-2 px-2 py-2 bg-alert-bg text-alert-fg rounded-xs text-14" role="alert">{actionErr}</div>
      )}
      {confirmDialog}
    </div>
  );
}
