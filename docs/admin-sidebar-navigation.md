# Admin navigation

Use the [navigation registry](../client/src/config/adminNavigation.js) for destinations, aliases, routes, roles and feature flags. The sidebar, phone tabs, Menu, pins and page search all use it. Apply permissions before rendering any of them. Keep server authorization and route guards in place.

## Desktop

[AdminWorkspaceNavigation](../client/src/components/admin/AdminWorkspaceNavigation.jsx) keeps Daily open. It lists Schedule, Messages, Quotes, Customers, Agents and Dashboard as access permits. For the owner's login, Agents opens on Needs you and also has Checking; other admins see neither tab (owner 2026-12-30). `/admin/approvals` redirects to Needs you. Manage contains four collapsible groups, Money, Field, Growth and Company. Omit empty groups.

- Quotes opens the leads view at `/admin/pipeline?tab=leads`. Show Leads and Estimates in one section row. Keep Quotes selected for `?tab=estimates`. Old `leadsTab` links open Leads, on the lead they name when they name one.
- Forms lives under Field at `/admin/projects`. Search still finds it under “State Forms” and “Reports”. Preserve `projectId` when opening an individual record.
- Show the current link with `aria-current="page"`. Expand its group on navigation without saving that automatic expansion. Remember manual changes per verified account on this browser.

## Phone

| Login or mode | Bottom tabs in order |
| --- | --- |
| Admin | Schedule, Messages, Quotes, Customers, Menu |
| Technician, or admin in Field view | Schedule, Messages, Customers, Inventory, Menu |

[Menu](../client/src/pages/admin/MorePage.jsx) opens at `/admin/more`. Build the directory from the permitted destinations left after removing the current tabs. Use the desktop groups, Money, Field, Growth and Company, with each page under the same group as on desktop. Agents and Settings share one row of direct System links below them. Hide empty groups. Keep pins separate.

The Today page is removed, and its old links open Schedule. In Field view an admin sees what a technician sees: the same tabs, menu and landing page, and the server answers the phone's requests as it answers a technician, so prices and office records are not sent. Stops and numbers are the admin's own. A strip on every page goes back to admin. The account's stored role never changes. Verify restricted content with a technician login.

Settings opens directly at `/admin/settings`. Menu also holds the device preferences for dark mode and, for admins, Field view.

## Ask Waves

The Ask Waves box sits at the top of every admin page, for every login, so the sidebar and the phone top bar have no Ask button. Its plus (photos) and mic buttons show only while the box is in use. The answer opens under the box and pushes the page down.

## Search and pins

Search pages or Cmd/Ctrl+K opens [Search Waves](../client/src/components/admin/AdminPageFinder.jsx). Match permitted page names and aliases locally. Record searches can query the API for people, visits or quotes according to access. Opening search or typing a query must never submit a question to Ask Waves.

- Arrow Down enters the results. Arrows, Home and End move between links. Enter in the search field opens the first matching page. Preserve normal modified link clicks.
- Keep the focused result above the phone keyboard. Escape dismisses the top layer. Return focus to the original opener. Ask Waves in the finder closes it and puts the cursor in the Ask Waves box, which keeps an unsent question.
- Allow up to three pins per verified account on this browser. Show them in the sidebar, Menu and unfiltered page search. Recheck access when reading saved IDs. Unpinning frees a slot.
- Use the shared navigation preference helpers. Version 2 discards obsolete expansion state and retains valid pins. Handle blocked or corrupt storage without exposing another account's preferences.

## Moving between pages

The frame (menu, phone bars, bell) stays mounted across `/admin` pages. Sign-in, password, two-step and report preview pages stand alone (`isAdminShellPath`). In `App.jsx`, `RoutesErrorBoundary` keeps the frame and `AdminPageBoundary` mounts a new page for each pathname, so a page still starts fresh and a crash stays inside the frame.

- Each move checks the login again behind the open page (`useStaffSession`). A 401 signs out, a 403 closes the page, and a changed role changes the menu. No answer leaves a verified login on its page.
- Anything the frame opens over a page (the bell panel, the codes drawer) must close itself on a pathname change.
- The Ask Waves box starts fresh on each page and keeps only unsent text. Photos and a question already sent do not carry over.

## Changing navigation

Update the registry and its tests together. Preserve existing deep links, usage sources and tab reporting. Check the [UI contract](design/admin-ui-consistency-contract.md) and run the [admin browser checks](development.md#admin-ui-checks) for both roles.
