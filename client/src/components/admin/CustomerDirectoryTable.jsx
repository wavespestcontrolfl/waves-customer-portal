import "./customer-directory.css";
import CustomerHealthGrade from "./CustomerHealthGrade";
import DidYouMean, { isApproximateRow } from "./DidYouMean";
import { Fragment, useEffect, useRef } from "react";
import { ArrowDown, ArrowUp, MoreHorizontal, Phone, MessageSquare, PenLine, Trash2 } from "lucide-react";
import { Button, Table, THead, TBody, TR, TH, TD } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";
import { canMessageCustomer, useCustomerSms } from "./customer360/CustomerSmsPanel";

export default function CustomerDirectoryTable({ customers, onOpen, onEdit, onDelete, onCall, onMessage, canEdit, sortBy, sortDir, onSort, editingId, editor, visibleColumns = ["customer", "property", "tier", "nextService", "attention", "actions"] }) {
  const root = useRef(null);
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

  return <section ref={root} className="customer-directory-table" aria-label="Customer results">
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
        const name = [customer.firstName, customer.lastName].filter(Boolean).join(" ") || "Unnamed customer";
        const address = customer.address;
        const tier = ["Bronze", "Silver", "Gold", "Platinum"].find((label) => label.toLowerCase() === String(customer.tier || "").trim().toLowerCase());
        return <Fragment key={customer.id}>
          {isApproximateRow(customer) && !isApproximateRow(customers[at - 1]) && <TR className="customer-directory-did-you-mean"><TD colSpan={visibleColumnCount} className="p-0"><DidYouMean /></TD></TR>}
          <TR className="customer-directory-record" data-place-id={customer.id} data-place-name={name}>
            <TD className="customer-directory-identity">
              <div className="flex items-center gap-2">
                <button type="button" className="customer-directory-name u-focus-ring" onClick={() => onOpen(customer.id)} aria-label={`Open ${name} customer profile`}>{name}</button>
                <CustomerHealthGrade score={customer.healthScore} />
              </div>
              {customer.profileLabel && customer.profileLabel !== "Primary" && <span>{customer.profileLabel}</span>}
            </TD>
            {visible.has("property") && <TD data-label="Property" className="customer-directory-property">{address ? <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`} target="_blank" rel="noopener noreferrer" className="u-focus-ring">{address}</a> : "No address on file"}</TD>}
            {visible.has("tier") && <TD data-label="WaveGuard Tier">{tier}</TD>}
            {visible.has("nextService") && <TD data-label="Next service">{customer.nextServiceDate ? formatETDateOnly(customer.nextServiceDate, { month: "short", day: "numeric" }) : "Not scheduled"}</TD>}
            {visible.has("attention") && <TD data-label="Attention" className="customer-directory-attention">
              {customer.overdueInvoiceCount > 0 && <span className="text-alert-fg">{customer.overdueInvoiceCount} overdue invoice{customer.overdueInvoiceCount === 1 ? "" : "s"}</span>}
              {!(customer.overdueInvoiceCount > 0) && <span>—</span>}
            </TD>}
            <TD className="customer-directory-actions">
              <details onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault(); event.currentTarget.open = false;
                  event.currentTarget.querySelector("summary")?.focus();
                }
              }}>
                <summary aria-label={`Actions for ${name}`}><MoreHorizontal size={20} /></summary>
                <div className="ui-action-menu" onClick={(event) => {
                  if (event.target.closest("button,a")) {
                    const menu = event.currentTarget.closest("details"); menu.open = false;
                    menu.querySelector("summary")?.focus();
                  }
                }}>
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
                </div>
              </details>
            </TD>
          </TR>
          {editingId === customer.id && <TR className="customer-directory-editor"><TD colSpan={visibleColumnCount}>{editor}</TD></TR>}
        </Fragment>;
      })}</TBody>
    </Table>
  </section>;
}
