// admin-ui-standard: v1
import "./customer-directory.css";
import CallBridgeLink from "./CallBridgeLink";
import CustomerHealthGrade from "./CustomerHealthGrade";
import TierShield, { WAVEGUARD_TIERS } from "./TierShield";
import DidYouMean, { isApproximateRow } from "./DidYouMean";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, Mail, MessageSquare, MoreHorizontal, Phone, UserRound } from "lucide-react";
import { Button, buttonStyles, Table, THead, TBody, TR, TH, TD } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";
import { canMessageCustomer, useCustomerSms } from "./customer360/CustomerSmsPanel";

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

// The phone row names the street and city only; the link still maps the full address.
function splitStreetAndCity(address) {
  const parts = String(address || "").split(",").map((part) => part.trim());
  if (parts.length < 3 || parts.some((part) => !part)) return null;
  const stateZip = parts[parts.length - 1];
  if (!/^[A-Za-z]{2}\s+\d{5}(?:-\d{4})?$/.test(stateZip)) return null;
  return {
    street: parts.slice(0, -2).join(", "),
    city: parts[parts.length - 2],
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
  const parts = splitStreetAndCity(address);
  return parts ? <span>{parts.street}<span className="directory-city">, {parts.city}</span></span> : <span>{address}</span>;
}

function renderAttention(overdueCount, compact) {
  if (!(overdueCount > 0)) return compact ? null : <span>—</span>;
  const label = `${overdueCount} overdue invoice${overdueCount === 1 ? "" : "s"}`;
  return <span className="text-alert-fg">{compact && <AlertTriangle size={14} aria-hidden="true" />}{label}</span>;
}

// The phone row shows the next visit as a small calendar page beside the shield.
function NextVisitDate({ date }) {
  if (!date) return null;
  const label = `Next visit ${formatETDateOnly(date, { month: "short", day: "numeric" })}`;
  return <span role="img" aria-label={label} title={label} className="directory-date u-nums">
    <span>{formatETDateOnly(date, { month: "short" })}</span>
    <strong>{formatETDateOnly(date, { day: "numeric" })}</strong>
  </span>;
}

// What a glance at the name tells: the score, the WaveGuard tier and, on a phone, the next visit.
function CustomerMarks({ customer, showDate }) {
  return <>
    <CustomerHealthGrade score={customer.healthScore} />
    <TierShield tier={resolveTier(customer.tier)} size={28} />
    {showDate && <NextVisitDate date={customer.nextServiceDate} />}
  </>;
}

function CustomerDirectoryCells({ customer, visible, compact, propertyId }) {
  const address = customer.address;
  const maskedPhone = propertyId ? maskedPhoneLastFour(customer.phone) : null;
  return <>
    {visible.has("property") && <TD id={propertyId} data-label="Property" className="customer-directory-property">
      {address ? <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`} target="_blank" rel="noopener noreferrer" aria-label={address} className="u-focus-ring">{renderAddressContent(address, compact)}</a> : "No address on file"}
      {maskedPhone && <span className="directory-phone"><Phone size={14} aria-hidden="true" />{maskedPhone}</span>}
    </TD>}
    {visible.has("nextService") && <TD data-label="Next service">
      {customer.nextServiceDate && formatETDateOnly(customer.nextServiceDate, { month: "short", day: "numeric" })}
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

export default function CustomerDirectoryTable({ customers, onOpen, onEmail, canEdit, sortBy, sortDir, onSort, visibleColumns = ["customer", "property", "nextService", "attention", "actions"], compact = false }) {
  const root = useRef(null);
  const tableId = useId();
  const openCustomerSms = useCustomerSms();
  const handleMessage = (customer) => {
    openCustomerSms?.(
      { id: customer.id, firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone },
      { layout: "sheet" },
    );
  };
  const visible = new Set(visibleColumns);
  const showDateIcon = compact && visible.delete("nextService");
  const visibleColumnCount = 2 + ["property", "nextService", "attention"].filter((column) => visible.has(column)).length;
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
    // on nothing — the menu actions did nothing on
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
        {visible.has("nextService") && <TH data-column="nextService">Next service</TH>}
        {visible.has("attention") && <TH data-column="attention">Attention</TH>}
        <TH data-column="actions"><span className="sr-only">Actions</span></TH>
      </TR></THead>
      <TBody>{customers.map((customer, at) => {
        const name = formatCustomerName(customer);
        const firstName = customer.firstName?.trim() || name;
        const propertyId = visible.has("property") && duplicateNames?.has(normalizeCustomerName(name))
          ? `${tableId}-property-${at}` : undefined;
        const canMessage = Boolean(customer.phone && canMessageCustomer(customer, canEdit));
        return <Fragment key={customer.id}>
          {isApproximateRow(customer) && !isApproximateRow(customers[at - 1]) && <TR className="customer-directory-did-you-mean"><TD colSpan={visibleColumnCount} className="p-0"><DidYouMean /></TD></TR>}
          <TR className="customer-directory-record" data-place-id={customer.id}>
            <TD className="customer-directory-identity">
              <div className="flex items-center gap-2">
                <button type="button" className="customer-directory-name u-focus-ring" aria-describedby={propertyId} onClick={() => onOpen(customer.id)} aria-label={`Open ${name} customer profile`}>{name}</button>
                <CustomerMarks customer={customer} showDate={showDateIcon} />
              </div>
              {customer.profileLabel && customer.profileLabel !== "Primary" && <span>{customer.profileLabel}</span>}
            </TD>
            <CustomerDirectoryCells customer={customer} visible={visible} compact={compact} propertyId={propertyId} />
            <TD className="customer-directory-actions">
              <DirectoryActions name={name} compact={compact} descriptionId={propertyId}>
                {/* The call bridge is owner-only: no call item for a technician. */}
                {canEdit && <CallBridgeLink phone={customer.phone} customerName={name} customerIdHint={customer.id} aria-label={`Call ${name}`} styledButton stopPropagation={false} className={buttonStyles({ variant: "ghost", className: "ui-menu-action" })}><Phone size={16} className="shrink-0" /><span className="truncate">Call {firstName}</span></CallBridgeLink>}
                {canMessage && <Button variant="ghost" className="ui-menu-action" aria-label={`Message ${name}`} onClick={() => handleMessage(customer)}><MessageSquare size={16} className="shrink-0" /><span className="truncate">Message {firstName}</span></Button>}
                {canEdit && customer.email && <Button variant="ghost" className="ui-menu-action" aria-label={`Email ${name}`} onClick={() => onEmail(customer.email)}><Mail size={16} className="shrink-0" /><span className="truncate">Email {firstName}</span></Button>}
                <Button variant="ghost" className="ui-menu-action" onClick={() => onOpen(customer.id)}><UserRound size={16} className="shrink-0" />Open profile</Button>
              </DirectoryActions>
            </TD>
          </TR>
        </Fragment>;
      })}</TBody>
    </Table>
  </section>;
}
