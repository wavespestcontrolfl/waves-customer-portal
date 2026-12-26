// admin-ui-standard: v1
import React from "react";
import { useNavigate } from "react-router-dom";
import { FileText } from "lucide-react";
import AdminCommandHeader from "./AdminCommandHeader";
import { getAdminUser } from "../../lib/adminAuth";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";

// Documents is one menu page over three addresses, so saved links keep working.
const SECTIONS = [
  { key: "forms", label: "Forms", path: "/admin/projects" },
  { key: "lawn", label: "Lawn", path: "/admin/lawn-assessments?tab=field" },
  { key: "prospects", label: "Prospects", path: "/admin/lawn-assessments?tab=funnel", adminOnly: true },
  { key: "contracts", label: "Contracts", path: "/admin/contracts", adminOnly: true },
];

// An unknown role keeps the admin layout; the server still guards the data.
function sectionsForRole() {
  const role = getAdminUser()?.role;
  return role && role !== "admin" ? SECTIONS.filter(({ adminOnly }) => !adminOnly) : SECTIONS;
}

export default function DocumentsHeader({ section, ...headerProps }) {
  const navigate = useNavigate();
  const openSection = (key) => {
    if (key === section || !confirmLeaveIfGuarded()) return;
    navigate(SECTIONS.find((item) => item.key === key).path);
  };
  return (
    <AdminCommandHeader
      swipe
      {...headerProps}
      title="Documents"
      icon={FileText}
      sections={sectionsForRole()}
      activeKey={section}
      onSectionChange={openSection}
    />
  );
}
