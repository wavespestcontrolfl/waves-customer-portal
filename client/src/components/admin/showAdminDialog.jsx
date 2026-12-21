// admin-ui-standard: v1
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";

// Quick actions can outlive their menu. Give those dialogs a temporary host
// and remove it as soon as the user answers or dismisses the question.
function AdminQuestion({ message, options, resolve }) {
  const { ask, dialog } = useAdminDialogs();
  useEffect(() => { void ask(message, options).then(resolve); }, [ask, message, options, resolve]);
  return dialog;
}

export async function showAdminDialog(message, options) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    return await new Promise((resolve) => {
      root.render(<AdminQuestion message={message} options={options} resolve={resolve} />);
    });
  } finally {
    root.unmount();
    host.remove();
  }
}
