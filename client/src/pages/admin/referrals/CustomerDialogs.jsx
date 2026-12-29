// admin-ui-standard: v1
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Select,
} from "../../../components/ui";
import { renderWithDidYouMean } from "../../../components/admin/DidYouMean";
import MoreMatches from "../../../components/admin/MoreMatches";
import { formatPhone } from "../../../lib/formatPhone";

const RESULT = "block min-h-11 w-full cursor-pointer border-0 border-b border-solid border-hairline border-zinc-200 bg-surface-card px-3 py-2 text-left text-14 text-zinc-900 last:border-b-0 hover:bg-surface-hover disabled:opacity-50 u-focus-ring";

// Customer search rows are camelCase (mapCustomerListRow); a missing part must not print "undefined".
export const customerDisplayName = (c) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ");

// `found` is what useCustomerSuggestions answers.
export function CustomerResults({ found, onPick, disabled }) {
  if (found.failed) return <ActionFeedback error className="mt-2">Customers could not be searched. Change the text to try again.</ActionFeedback>;
  if (found.status !== "done") return null;
  if (!found.results.length) return <ActionFeedback className="mt-2">No customers match this search</ActionFeedback>;
  return <div className="mt-2 max-h-60 overflow-y-auto rounded-md border-hairline border-zinc-200">
    {renderWithDidYouMean(found.results, (c) => (
      <button type="button" key={c.id} className={RESULT} disabled={disabled} onClick={() => onPick(c)}>
        {customerDisplayName(c)}{c.phone && <span className="text-ink-secondary"> · {formatPhone(c.phone)}</span>}
      </button>
    ))}
    <MoreMatches {...found.paging} />
  </div>;
}

export function ConvertDialog({ draft, onDraft, search, onSearch, found, onPick, tierRef, pending, error, onConvert, onClose }) {
  return <Dialog open onClose={onClose}>
    <DialogHeader><DialogTitle>Convert referral</DialogTitle></DialogHeader>
    <DialogBody className="space-y-4">
      <p className="m-0">Converting: {draft.name}</p>
      <div>
        <Field label="Friend's customer record">
          <SearchInput aria-label="Friend's customer record" autoFocus value={search} onChange={(e) => onSearch(e.target.value)} />
        </Field>
        <CustomerResults found={found} onPick={onPick} />
      </div>
      <Field label="WaveGuard tier">
        <Select ref={tierRef} value={draft.tier} onChange={(e) => onDraft({ tier: e.target.value })}>
          <option value="">Select tier...</option>
          {["Platinum", "Gold", "Silver", "Bronze", "One-Time"].map((tier) => <option key={tier} value={tier}>{tier}</option>)}
        </Select>
      </Field>
      <Field label="Monthly value ($)">
        <Input type="number" inputMode="decimal" value={draft.monthlyValue} onChange={(e) => onDraft({ monthlyValue: e.target.value })} />
      </Field>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </DialogBody>
    <DialogFooter>
      <Button variant="ghost" onClick={onClose} disabled={pending}>Cancel</Button>
      <Button onClick={onConvert} loading={pending}>Convert</Button>
    </DialogFooter>
  </Dialog>;
}

export function EnrollDialog({ search, onSearch, found, onPick, pending, error, onClose }) {
  return <Dialog open onClose={onClose}>
    <DialogHeader onClose={onClose} closeDisabled={pending}><DialogTitle>Enroll customer</DialogTitle></DialogHeader>
    <DialogBody className="space-y-2">
      <SearchInput aria-label="Search customers to enroll" autoFocus value={search} onChange={(e) => onSearch(e.target.value)} />
      <CustomerResults found={found} disabled={pending} onPick={(c) => onPick(c.id)} />
      {pending && <ActionFeedback>Enrolling...</ActionFeedback>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </DialogBody>
  </Dialog>;
}
