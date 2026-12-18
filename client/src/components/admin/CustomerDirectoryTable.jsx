import "./customer-directory.css";
import CustomerHealthGrade from "./CustomerHealthGrade";
import DidYouMean, { isApproximateRow } from "./DidYouMean";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, CalendarDays, MapPin, MessageSquare, MoreHorizontal, PenLine, Phone, ShieldCheck, Trash2 } from "lucide-react";
import { Button, Table, THead, TBody, TR, TH, TD } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";
import { canMessageCustomer, useCustomerSms } from "./customer360/CustomerSmsPanel";

const WAVEGUARD_TIERS = ["Bronze", "Silver", "Gold", "Platinum"];

function formatCustomerName(customer) {
  return [customer.firstName, customer.lastName].filter(Boolean).join(" ") || "Unnamed customer";
}

function normalizeCustomerName(name) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function findDuplicateNames(customers) {
  const seen = new Set();
  const duplicates = new Set();
  for (const customer of customers) {
    const key = normalizeCustomerName(formatCustomerName(customer));
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
  }
  return duplicates;
}

function splitAddressLocality(address) {
  const parts = String(address || "").split(",").map((part) => part.trim());
  if (parts.length < 3 || parts.some((part) => !part)) return null;
  const stateZip = parts[parts.length - 1];
  if (!/^[A-Za-z]{2}\s+\d{5}(?:-\d{4})?$/.test(stateZip)) return null;
  return {
    street: parts.slice(0, -2).join(", "),
    locality: `${parts[parts.length - 2]}, ${stateZip}`,
  };
}

function maskedPhoneLastFour(phone) {
  const digits = String(phone || "").split(/(?:ext|x|#)/i, 1)[0].replace(/\D/g, "");
  return /^1?\d{10}$/.test(digits) ? `••• ${digits.slice(-4)}` : null;
}

function resolveTier(tier) {
  const normalized = String(tier || "").trim().toLowerCase();
  return WAVEGUARD_TIERS.find((label) => label.toLowerCase() === normalized);
}

function renderAddressContent(address, compact) {
  if (!compact) return address;
  const parts = splitAddressLocality(address);
  return <>
    <MapPin size={16} aria-hidden="true" />
    {parts ? <span><span>{parts.street}</span>{" "}<span className="directory-city">{parts.locality}</span></span> : <span>{address}</span>}
  </>;
}

function renderAttention(overdueCount, compact) {
  if (!(overdueCount > 0)) return compact ? null : <span>—</span>;
  const label = `${overdueCount} overdue invoice${overdueCount === 1 ? "" : "s"}`;
  return <span className="text-alert-fg">{compact && <AlertTriangle size={14} aria-hidden="true" />}{label}</span>;
}

function ServiceDate({ date, compact }) {
  const next = date ? formatETDateOnly(date, { month: "short", day: "numeric" }) : null;
  if (!compact) return next || "Not scheduled";
  return <><CalendarDays size={16} aria-hidden /><span>{next ? `Next ${next}` : "Not scheduled"}</span></>;
}

function CustomerDirectoryCells({ customer, visible, compact, propertyId }) {
  const address = customer.address;
  const maskedPhone = propertyId ? maskedPhoneLastFour(customer.phone) : null;
  const tier = resolveTier(customer.tier);
  return <>
    {visible.has("property") && <TD id={propertyId} data-label="Property" className="customer-directory-property">
      {address ? <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`} target="_blank" rel="noopener noreferrer" aria-label={address} className="u-focus-ring">{renderAddressContent(address, compact)}</a> : "No address on file"}
      {maskedPhone && <span className="directory-phone"><Phone size={14} aria-hidden="true" />{maskedPhone}</span>}
    </TD>}
    {visible.has("tier") && <TD data-label="WaveGuard Tier">
      {tier && (compact ? <><ShieldCheck size={16} aria-hidden="true" /><span>WaveGuard {tier}</span></> : tier)}
    </TD>}
    {visible.has("nextService") && <TD data-label="Next service">
      <ServiceDate date={customer.nextServiceDate} compact={compact} />
    </TD>}
    {visible.has("attention") && <TD data-label="Attention" className="customer-directory-attention">
      {renderAttention(customer.overdueInvoiceCount, compact)}
    </TD>}
  </>;
}

function DirectoryActions({ name, compact, descriptionId, children }) {
  // Avoid mounting the buttons and icons of every closed menu on a phone.
  const [visited, setVisited] = useState(false);
  return (
    <details onToggle={(event) => {
      if (event.currentTarget.open) setVisited(true);
    }} onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault(); event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }
    }}>
      <summary aria-describedby={descriptionId} aria-label={`Actions for ${name}`}><MoreHorizontal size={20} /></summary>
      {(!compact || visited) && <div className="ui-action-menu" onClick={(event) => {
        if (event.target.closest("button,a")) {
          const menu = event.currentTarget.closest("details"); menu.open = false;
          menu.querySelector("summary")?.focus();
        }
      }}>
        {children}
      </div>}
    </details>
  );
}

export default function CustomerDirectoryTable({ customers, onOpen, onEdit, onDelete, onCall, onMessage, canEdit, sortBy, sortDir, onSort, editingId, editor, visibleColumns = ["customer", "property", "tier", "nextService", "attention", "actions"], compact = false }) {
  const root = useRef(null);
  const tableId = useId();
  const openCustomerSms = useCustomerSms();
  const handleMessage = (customer) => {
    if (onMessage) {
      onMessage(customer);
      return;
    }
    openCustomerSms?.(
      { id: customer.id, firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone },
      { layout: "sheet" },
    );
  };
  const visible = new Set(visibleColumns);
  const visibleColumnCount = 2 + ["property", "tier", "nextService", "attention"].filter((column) => visible.has(column)).length;
  const duplicateNames = compact && canEdit ? findDuplicateNames(customers) : null;
  useEffect(() => {
    let pointerTarget = null;
    const endPointer = () => { pointerTarget = null; };
    const closeOutside = (event) => {
      if (event.type === "pointerdown") pointerTarget = event.target;
      root.current?.querySelectorAll("details[open]").forEach((menu) => {
        // WebKit can focus a containing main element on mousedown instead of
        // the button. Keep the menu present until its pending click runs.
        if (event.type === "focusin" && menu.contains(pointerTarget)) return;
        if (!menu.contains(event.target)) menu.open = false;
      });
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    // Hold the pointer target until the tap's click has run, not until
    // pointerup. iOS Safari releases the pointer BEFORE it dispatches the
    // compatibility mousedown that focuses the containing main, so clearing
    // on pointerup let that focusin close the menu and the click then landed
    // on nothing — Open profile / Edit customer / Messages did nothing on
    // phones. A cancelled gesture or a move to the keyboard still clears it.
    document.addEventListener("click", endPointer);
    document.addEventListener("pointercancel", endPointer);
    document.addEventListener("keydown", endPointer);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("click", endPointer);
      document.removeEventListener("pointercancel", endPointer);
      document.removeEventListener("keydown", endPointer);
    };
  }, []);

  return <section ref={root} className="customer-directory-table" data-compact={compact || undefined} aria-label="Customer results">
    <Table layout="records" overflow="visible" className="table-fixed bg-white">
      <THead><TR>
        <TH data-column="customer" aria-sort={sortBy === "lastName" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
          <button type="button" onClick={() => onSort("lastName")} className="customer-directory-sort u-focus-ring">Customer{sortBy === "lastName" && (sortDir === "asc" ? <ArrowUp size={15} /> : <ArrowDown size={15} />)}</button>
        </TH>
        {visible.has("property") && <TH data-column="property">Property</TH>}
        {visible.has("tier") && <TH data-column="tier">WaveGuard Tier</TH>}
        {visible.has("nextService") && <TH data-column="nextService">Next service</TH>}
        {visible.has("attention") && <TH data-column="attention">Attention</TH>}
        <TH data-column="actions"><span className="sr-only">Actions</span></TH>
      </TR></THead>
      <TBody>{customers.map((customer, at) => {
        const name = formatCustomerName(customer);
        const propertyId = visible.has("property") && duplicateNames?.has(normalizeCustomerName(name))
          ? `${tableId}-property-${at}` : undefined;
        return <Fragment key={customer.id}>
          {isApproximateRow(customer) && !isApproximateRow(customers[at - 1]) && <TR className="customer-directory-did-you-mean"><TD colSpan={visibleColumnCount} className="p-0"><DidYouMean /></TD></TR>}
          <TR className="customer-directory-record" data-place-id={customer.id} data-place-name={name}>
            <TD className="customer-directory-identity">
              <div className="flex items-center gap-2">
                <button type="button" className="customer-directory-name u-focus-ring" aria-describedby={propertyId} onClick={() => onOpen(customer.id)} aria-label={`Open ${name} customer profile`}>{name}</button>
                <CustomerHealthGrade score={customer.healthScore} />
              </div>
              {customer.profileLabel && customer.profileLabel !== "Primary" && <span>{customer.profileLabel}</span>}
            </TD>
            <CustomerDirectoryCells customer={customer} visible={visible} compact={compact} propertyId={propertyId} />
            <TD className="customer-directory-actions">
              <DirectoryActions name={name} compact={compact} descriptionId={propertyId}>
                {customer.phone && <>
                  {onCall && <Button variant="ghost" className="ui-menu-action" onClick={() => onCall(customer)}><Phone size={16} />Call via Waves</Button>}
                  {canMessageCustomer(customer, canEdit) && (
                    <Button variant="ghost" className="ui-menu-action" onClick={() => handleMessage(customer)}><MessageSquare size={16} />Messages</Button>
                  )}
                </>}
                {canEdit && <>
                  <Button variant="ghost" className="ui-menu-action" onClick={() => onEdit(customer)}><PenLine size={16} />Edit customer</Button>
                  <Button variant="ghost" className="ui-menu-action text-alert-fg" onClick={() => onDelete(customer.id, name)}><Trash2 size={16} />Delete customer</Button>
                </>}
                <Button variant="ghost" className="ui-menu-action" onClick={() => onOpen(customer.id)}>Open profile</Button>
              </DirectoryActions>
            </TD>
          </TR>
          {editingId === customer.id && <TR className="customer-directory-editor"><TD colSpan={visibleColumnCount}>{editor}</TD></TR>}
        </Fragment>;
      })}</TBody>
    </Table>
  </section>;
}
