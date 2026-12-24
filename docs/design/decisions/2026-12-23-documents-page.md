# 2026-12-23 — Forms, Assessments and Contracts are one Documents page

**Decision:** Documents, under Field, has four sections: Forms, Lawn, Prospects and Contracts. It replaces three menu items. Contracts leaves Company.

**Context:** The owner asked to consolidate forms and assessments so the platform is easier to navigate, and approved this layout. Lawn was the Assessments Field tab and Prospects was its Leads tab, named for the people who send photos through the website because Lawn uses photos too.

**Reasoning:** Each section keeps its own address (`/admin/projects`, `/admin/lawn-assessments`, `/admin/contracts`), so saved links, server routes and the role guard are unchanged. `DocumentsHeader` draws the shared section row. Technicians see Forms and Lawn; Prospects and Contracts stay with the office admin. Compliance stays separate because it holds licenses and application logs. A saved pin for Assessments or Contracts no longer shows.

**Revisit if:** staff look for Contracts under Company.
