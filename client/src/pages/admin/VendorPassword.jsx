// admin-ui-standard: v1
// One saved vendor password. It is asked for on a tap, kept only while this row is on screen, and hidden after 30 seconds.
import { useCallback, useEffect, useRef, useState } from "react";
import { PasswordEye } from "../../components/admin/PasswordBox";
import { adminFetch } from "./inventoryCompactHelpers";

const HIDE_AFTER_MS = 30_000;

// Safari copies only inside the tap itself, so it is handed the answer still on its way.
async function copyWhenReady(password, stillOpen) {
  try {
    const blob = password.then((text) => new Blob([text], { type: "text/plain" }));
    blob.catch(() => {});
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
  } catch {
    const text = await password; // a refusal from the server is the reason to show
    if (!stillOpen()) throw new Error("This row was closed."); // never over something copied since
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      throw new Error("Copy was blocked. Tap the eye and copy it by hand.");
    }
  }
}

export function VendorPassword({ vendor, showToast }) {
  const [shown, setShown] = useState(null);
  const [busy, setBusy] = useState(false);
  // An answer counts only for the latest tap, on a row that is still open.
  const turn = useRef(0);
  const drop = useCallback(() => {
    turn.current += 1;
    setShown(null);
    setBusy(false);
  }, []);
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) drop(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      turn.current += 1;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [drop]);
  useEffect(() => {
    if (shown === null) return undefined;
    const timer = setTimeout(drop, HIDE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [shown, drop]);

  if (!vendor.hasPassword) return "No password saved";
  const dots = <span aria-hidden="true">••••••••</span>;
  if (!vendor.canRevealPassword) return dots;

  const ask = async () => {
    const mine = turn.current;
    const { password } = await adminFetch(`/admin/inventory/vendors/${vendor.id}/reveal-password`, { method: "POST" });
    if (mine !== turn.current) throw new Error("This row was closed.");
    return password;
  };
  const use = async (work) => {
    turn.current += 1;
    const mine = turn.current;
    const stillOpen = () => mine === turn.current;
    setBusy(true);
    try {
      await work(shown === null ? ask() : Promise.resolve(shown), stillOpen);
    } catch (e) {
      if (stillOpen()) showToast(`Failed: ${e.message}`);
    } finally {
      if (stillOpen()) setBusy(false);
    }
  };
  const show = () => use(async (password) => setShown(await password));
  const copy = () => use(async (password, stillOpen) => {
    await copyWhenReady(password, stillOpen);
    showToast("Password copied");
  });
  return (
    <span className="flex items-center justify-end">
      {shown === null ? dots : <span translate="no" className="min-w-0" style={{ whiteSpace: "break-spaces" }}>{shown}</span>}
      <PasswordEye className="u-focus-ring" shown={shown !== null} disabled={busy} onClick={shown === null ? show : drop} />
      <button type="button" disabled={busy} onClick={copy} aria-label="Copy password"
        className="u-focus-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-end border-0 bg-transparent p-0 text-14 text-ink-primary underline underline-offset-2">
        Copy
      </button>
    </span>
  );
}
