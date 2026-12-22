// admin-ui-standard: v1
import { useId } from "react";
import { Tabs, TabList, Tab } from "../ui";

export const CUSTOMER_WORKSPACE_SECTIONS = [
  { key: "overview", label: "Summary" },
  { key: "comms", label: "Activity" },
  { key: "billing", label: "Billing", needsBilling: true },
  { key: "property", label: "Property" },
  { key: "contacts", label: "Contacts" },
  { key: "contracts", label: "Documents", officeOnly: true },
];

// A technician who handles billing (useCanHandleBilling) also gets Billing, with payments and refunds only.
export const customerSectionsFor = ({ isAdmin, canBill }) => CUSTOMER_WORKSPACE_SECTIONS.filter((section) => isAdmin || !(section.officeOnly || (section.needsBilling && !canBill)));

export default function Customer360Sections({ active, onChange, contentId, sections }) {
  const id = useId();
  return <nav className="c360-section-navigation" aria-label="Customer sections">
    <Tabs value={active} onValueChange={onChange} variant="section" className="min-w-0 w-full">
      <TabList scrollable aria-label="Customer sections">
        {sections.map((section) => <Tab key={section.key} value={section.key} id={`${id}-${section.key}`} aria-controls={contentId}>{section.label}</Tab>)}
      </TabList>
    </Tabs>
  </nav>;
}
