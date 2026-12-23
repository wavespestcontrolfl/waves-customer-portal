import useOptionalNavigate, { isPlainPrimaryClick, navigateSpaOrFallback, opensInApp } from '../../hooks/useOptionalNavigate';

// A link to another staff page that opens without reloading the app. It stays a
// real link, so a new tab and a copied address still work. `confirmLeave`: an
// editor's own unsaved-changes question, answered before the link opens.
export default function AdminLink({ href, onClick, confirmLeave, ...props }) {
  const navigate = useOptionalNavigate();
  const go = () => navigateSpaOrFallback(opensInApp(href) ? navigate : null, href, (url) => window.location.assign(url));
  const follow = async (event) => {
    onClick?.(event);
    if (event.defaultPrevented || !isPlainPrimaryClick(event)) return;
    if (confirmLeave) {
      event.preventDefault();
      if (await confirmLeave()) go();
    } else if (navigate && opensInApp(href)) {
      event.preventDefault();
      navigate(href);
    }
  };
  return <a href={href} onClick={follow} {...props} />;
}
