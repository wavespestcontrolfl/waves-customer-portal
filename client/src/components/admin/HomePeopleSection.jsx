// admin-ui-standard: v1
// People at this home (services/home-people.js): the other customers tied to this one, then anyone else on file at the
// same address. The role picker ties, changes and unties; a tie never moves a record or changes who gets a message.
import { useEffect, useState } from "react";
import { Badge, Select, UiSurface, cn } from "../ui";
import AdminLink from "./AdminLink";
import { phoneLabel } from "./AccessCodePanels";

const HOME_ROLES = [
  ["owner", "Owner"], ["tenant", "Tenant"], ["household", "Family or household"], ["property_manager", "Property manager"],
  ["realtor", "Realtor"], ["lender", "Lender"], ["past_resident", "Past resident"], ["other", "Other"],
];
const NOT_HERE = "not_here";

const joined = (parts, by) => parts.filter(Boolean).join(by);

// Ties first; a person at the same address with no tie yet comes after, once.
function rowsOf(people, neighbors) {
  const near = new Map(neighbors.map((n) => [n.id, n]));
  const addressOf = (n) => n && joined([joined([n.address?.line1, n.address?.line2], ", ") || "Address on file", n.matchedVia === "property" && "secondary property"], " · ");
  const tied = people.map((p) => ({ ...p, id: p.customerId, where: p.address || addressOf(near.get(p.customerId)) }));
  const known = new Set(tied.map((p) => p.id));
  const others = neighbors.filter((n) => !known.has(n.id)).map((n) => ({
    id: n.id, name: joined([n.firstName, n.lastName], " ") || "(no name)", phone: n.phone, stage: n.pipelineStage, where: addressOf(n), role: "",
  }));
  return [...tied, ...others];
}

function Person({ person, stageLabels, saving, canEdit, onRole, onOpen }) {
  const name = person.role && !person.isHome ? `Home of ${person.name}` : person.name;
  const content = (
    <>
      <span className="flex items-center gap-2 text-14 font-medium text-ink-primary">{name}{person.setByAgent && <Badge>Agent</Badge>}</span>
      <span className="block truncate text-14 text-ink-secondary">
        {joined([person.phone && phoneLabel(person.phone), stageLabels[person.stage] || person.stage], " · ") || "No contact on file"}
      </span>
      {person.where && <span className="block truncate text-14 text-ink-secondary">{person.where}</span>}
    </>
  );
  const className = "block min-w-0 text-left u-focus-ring";
  return (
    <li className="grid gap-2 rounded-md border-hairline border-zinc-200 bg-surface-sunken p-3">
      {onOpen
        ? <button data-ui-text-action type="button" className={className} onClick={() => onOpen(person.id)}>{content}</button>
        : <AdminLink className={cn(className, "no-underline")} href={`/admin/customers?customerId=${encodeURIComponent(person.id)}`}>{content}</AdminLink>}
      {canEdit && <Select aria-label={`Role: ${name}`} value={person.role} disabled={saving} onChange={(event) => onRole(person, event.target.value)}>
        {!person.role && <option value="" disabled>Role</option>}
        {HOME_ROLES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        {person.role && <option value={NOT_HERE}>Not at this home</option>}
      </Select>}
    </li>
  );
}

// Ties are the office's (the route is admin only): without `canEdit` only the others at the address are listed, as before.
/** The same roles as one step on the Duplicates page. `run` is the page's own action runner. */
export function TieToHome({ home, person, disabled, run }) {
  const [who, whose] = [person, home].map((c) => joined([c.first_name, c.last_name], " ") || "(no name)");
  const tie = (role) => run({
    key: `${person.id}:tie`, endpoint: `/admin/home-people/${home.id}/${person.id}`, method: "PUT", body: { role },
    successText: `${who} is tied to the home of ${whose}`,
  });
  return (
    <Select aria-label={`Tie ${who} to the home of ${whose}`} className="md:w-auto" disabled={disabled} value="" onChange={(event) => tie(event.target.value)}>
      <option value="" disabled>Tie to home</option>
      {HOME_ROLES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </Select>
  );
}

export default function HomePeopleSection({ customerId, neighbors = [], canEdit, request, stageLabels = {}, onSelectCustomer }) {
  const [people, setPeople] = useState(null); // null until read: nothing can be changed before the ties are known
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!canEdit) return undefined;
    let current = true;
    request(`/admin/home-people/${customerId}`)
      .then((data) => { if (current) setPeople(data.people || []); })
      .catch((err) => { if (current) setError(err.message || "Could not load the people at this home"); });
    return () => { current = false; };
  }, [customerId, canEdit, request]);

  // The home's record stays the home's: a role changed from the other person's screen keeps its direction.
  const changeRole = async (person, role) => {
    const [homeId, personId] = person.role && !person.isHome ? [person.id, customerId] : [customerId, person.id];
    let saved = false;
    setSaving(true);
    setError("");
    try {
      const options = role === NOT_HERE ? { method: "DELETE" } : { method: "PUT", body: JSON.stringify({ role }) };
      await request(`/admin/home-people/${homeId}/${personId}`, options);
      saved = true;
      setPeople((await request(`/admin/home-people/${customerId}`)).people || []);
    } catch (err) {
      if (saved) setPeople(null);
      setError(saved ? "Saved, but the list did not load again. Reload the page." : err.message || "Not saved");
    } finally {
      setSaving(false);
    }
  };

  const rows = rowsOf(people || [], neighbors);
  if (!rows.length && !error) return null;
  return (
    <UiSurface density="comfortable" className="mb-4 border-b border-hairline border-zinc-200 pb-3" data-testid="home-people">
      <h3 className="c360-section-heading mb-2 text-16 font-semibold text-ink-primary">People at this home</h3>
      {error && <p role="alert" className="mb-2 text-14 text-alert-fg">{error}</p>}
      <ul className="m-0 grid list-none grid-cols-1 gap-2 p-0 sm:grid-cols-2">
        {rows.map((person) => <Person key={person.id} person={person} stageLabels={stageLabels} saving={saving || !people} canEdit={canEdit} onRole={changeRole} onOpen={onSelectCustomer} />)}
      </ul>
    </UiSurface>
  );
}
