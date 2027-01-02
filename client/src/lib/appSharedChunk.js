// Build time: keeps file names still when unrelated code changes.
//
// A built file holds the names of the files it imports, so a new name travels up to everything that imports it. The
// entry file holds the name of every page, so it gets a new name in every release. It also held the code the pages
// share with it (the login, the buttons, the table parts), so 299 files imported it, and a release that changed one
// Inventory file renamed 350 of 617 files: every phone downloaded Schedule, Quotes and the menu again. The shared code
// now has its own file, app-shared, and nothing imports the entry. That file changes only when its own code does.
const APP_SHARED = 'app-shared';
const APP_STYLES = 'app-styles';

function staticClosure(roots, getModuleInfo) {
  const seen = new Set(roots);
  const queue = [...seen];
  while (queue.length) {
    for (const id of getModuleInfo(queue.pop())?.importedIds || []) {
      if (!seen.has(id)) { seen.add(id); queue.push(id); }
    }
  }
  return seen;
}

// What the entry loads at once (`atStart`), and the part of it a page loaded later also needs (`shared`).
export function startModules(entryId, getModuleInfo) {
  const atStart = staticClosure([entryId], getModuleInfo);
  const reached = new Set(atStart);
  const pages = new Set();
  const queue = [...reached];
  while (queue.length) {
    const info = getModuleInfo(queue.pop());
    for (const id of info?.dynamicallyImportedIds || []) pages.add(id);
    for (const id of [...(info?.importedIds || []), ...(info?.dynamicallyImportedIds || [])]) {
      if (!reached.has(id)) { reached.add(id); queue.push(id); }
    }
  }
  const later = staticClosure(pages, getModuleInfo);
  return { atStart, shared: new Set([...atStart].filter((id) => later.has(id))) };
}

// The file a module goes to, or null for the build's own choice. The start's styles go in one file, which keeps the order
// main.jsx imports them in: in files of their own, the order would follow which pages share them.
export function startFileOf(id, { atStart, shared }) {
  if (/\.css$/.test(id)) return atStart.has(id) ? APP_STYLES : null;
  return shared.has(id) ? APP_SHARED : null;
}

// The build's group for them (vite.config.js). Nothing these modules import is outside the set but React, whose group comes
// first, so no import needs to be pulled in with them.
export function appSharedGroup(entryId) {
  let start = null;
  return {
    name: (id, graph) => {
      start ??= startModules(entryId, (moduleId) => graph.getModuleInfo(moduleId));
      return startFileOf(id, start);
    },
    priority: 1,
    includeDependenciesRecursively: false,
  };
}
