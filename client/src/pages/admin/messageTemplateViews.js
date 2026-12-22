// The second row of Messages > Templates. Each view keeps the address it had when
// it was its own section, so old links still open it; the last four are views of
// the email tab, named by `view` in the address.
const EMAIL_TAB = "email_templates";
export const TEMPLATE_VIEWS = [
  { key: "templates", label: "Text" },
  { key: EMAIL_TAB, label: "Email" },
  { key: "events", label: "Automations" },
  { key: "history", label: "Send history", tab: EMAIL_TAB },
  { key: "issues", label: "Issues", tab: EMAIL_TAB },
  { key: "suppressions", label: "Suppressions", tab: EMAIL_TAB },
  { key: "deliverability", label: "Deliverability", tab: EMAIL_TAB },
];
const tabOf = (view) => view.tab || view.key;

export const isEmailView = (key) => TEMPLATE_VIEWS.some((v) => v.key === key && tabOf(v) === EMAIL_TAB);

// The address of a Messages tab. A template key and a view belong to the screen
// being left, so they do not travel to the next one.
export function messagesHash(currentHash, tab, view) {
  const params = new URLSearchParams(String(currentHash || "").replace(/^#/, ""));
  params.set("tab", tab);
  params.delete("key");
  params.delete("view");
  if (view) params.set("view", view);
  return `#${params}`;
}

// What the Messages header adds while a template screen is open; nothing on the others.
export function templateNavigation(tab, hash, selectTab) {
  const views = TEMPLATE_VIEWS.filter((v) => tabOf(v) === tab);
  if (!views.length) return {};
  const asked = new URLSearchParams(String(hash || "").replace(/^#/, "")).get("view");
  return {
    activeKey: "templates",
    secondarySections: TEMPLATE_VIEWS,
    secondaryActiveKey: (views.find((v) => v.key === asked) || views[0]).key,
    onSecondaryChange: (key) => {
      const next = TEMPLATE_VIEWS.find((v) => v.key === key);
      selectTab(tabOf(next), next.tab && key);
    },
    secondaryAriaLabel: "Template views",
  };
}
