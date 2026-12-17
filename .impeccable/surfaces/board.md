# Board surface brief

## Scope and mode

- Surface: Deva desktop board subsystem, renderer plus dev-mock only.
- Mode: Operate. The visitor is a daily desktop developer using a workboard to decide, inspect, filter, group, progress, and close work items.
- In scope: project navigation, all-items board, cancel side route, category-filtered board, category collection grid and full detail, item check panel and full detail, archive list and read-only details, filter popover, add-existing and create dialogs.
- Out of scope: whole-site rebrand, mobile design system, main process, preload, shared protocol, real storage migration, backend behavior, new dependencies, and changes to the existing data model.

## Audience and job

The user is a daily desktop developer handling requirements, Bugs, categories, child items, and feature entries. The surface must let the user scan the current workflow, distinguish navigation from filtering, open complete records without losing context, and preserve decision, submission, acceptance, activity, comment, and closeout quality-gate evidence.

## Approved structure

- The collapsible sidebar owns project navigation and category navigation. Search, requirement/Bug choice, work-item filters, and create actions live in the main toolbar. Active conditions remain visible near the results.
- The all-items view has four equal quality-stage positions from `BOARD_COLUMN_ORDER`: `clarify`, `clarified`, `planned`, `building`. Cancelled items are reached through a permanently visible counted side route, separate from the four workflow positions.
- On a wide window, selecting an item opens a non-modal right inspection panel and keeps the board usable for continuous selection. The panel preserves the minimum readable board width; when that cannot fit, use a full detail page. Long or complex work is opened in the full page. Both containers share the same detail behavior.
- Category navigation consistently opens the category collection/detail context. The category collection has its own category search. Its full page defaults to child items and can switch between list and board views while retaining category context. A category has no work-item status or closeout semantics.
- The item first view presents identity and ownership, title, current stage and necessary attributes, description content with the feature checklist composed into the reading area. The source remains `card.features`; the view does not migrate features into Markdown or body storage.
- Archive separates completed and trash routes. Rows enter read-only inspection; restore and reopen are explicit actions. Wide details reuse the inspection panel and deep reading reuses the full detail page.
- Existing-item and new-item creation share one `Modal` shell. Existing-item creation keeps search, multi-select, a persistent selected count, and internal candidate scrolling. Reassigning an item states the source category before commit. New-item creation keeps type fixed at creation and preserves partial-success and attach-failure outcomes.

## Direction contract

### THESIS

A workboard for continuous inspection: the main area is reserved for the four actual work stages, while categories, cancellation, filtering, and full records have explicit routes around that flow. It refuses the category-default arrangement where navigation, filtering, and object actions compete in one sidebar or where a category is presented as an oversized work item.

### OWN-WORLD

Use the established Deva desktop UI world: existing system font stack, semantic light/dark tokens, restrained single accent, familiar `.btn`, `.cf-input`, `.cf-seg`, anchored popovers, and `Modal`. Density comes from aligned work surfaces, stable reading tracks, and compact metadata rather than decorative color or a second component language. The world contributes type, palette, density, and one signature move only: continuous selection from the board into a right inspection panel. Navigation, controls, and states remain standard desktop app affordances.

### STORY

The visitor understands where work is in the four quality stages, which category or filters scope the result, and which record is selected. They scan the board, select an item for a quick inspection, open the full record when needed, return to the originating context, and use explicit actions for cancellation, restore, reopen, creation, reassignment, and closeout. Category progress is a derived overview of settled child items, not a category workflow state.

### FIRST VIEWPORT

The desktop shell opens with project and category navigation at left and a main toolbar above the result. The toolbar contains search, requirement/Bug choice, filters, and create actions, with active conditions beside the result. The all-items result gives the four quality stages equal readable presence; a counted cancelled route remains visible without taking a workflow column. Selecting a work item opens a non-modal right inspection panel only when the remaining board still meets the readable-width condition; otherwise the full detail route opens. Native title-bar button避让 remains intact.

### FORM

Approved code-led Operate structure, pinned by the user-approved board redesign plan; no concept-seed direction roll is used. The structure is the chosen form: sidebar navigation plus main toolbar, four-stage board, counted cancel side route, category collection/full page, item inspection/full page, and unified modal actions. Seed reference: none (pinned).

### FINISH

unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Invariants retained from existing product decisions

- `cardType: 'category' | 'item'` is explicit and fixed at creation. Category is not a requirement and never occupies a workflow column.
- Category progress uses only `categoryProgress()`. `total` includes all child items; `done` and `dropped` count as settled. Zero children display `未拆解`; 100% is not category closeout and must not write `closedAt`.
- `RendererColumn` keeps `cancel` as a side terminal route. Do not add a shared column or reinterpret cancel as a fifth stage.
- Feature entries keep stable IDs and per-entry `todo` / `done` / `dropped` states. A dropped feature must be restored before it can become done.
- Preserve decision, submission, acceptance, activity, comments, and closeout quality gates. Do not invent a successful gate result from a visual state.
- Keep existing title-bar avoidance, light/dark theme behavior, semantic tokens, and component behavior. Preserve current description edit cancellation and delayed-callback protections when sharing detail content.

## First skeleton completion conditions

- Navigation, toolbar, four workflow positions, counted cancel route, category collection/detail route, item inspection/full route, archive routes, filter popover, and unified creation modal are reachable with real mock actions.
- The skeleton proves structure and context transitions before visual refinement. It does not introduce a second data model or move `card.features` into description storage.
- Every primary interaction has an explicit loading, empty, long-content, error, duplicate-submit, partial-success, or concurrent-update boundary where applicable.
- Returning from an item, category, archive detail, popover, or modal restores the originating project, view, query/filter context, selected item, tab, and list position as specified by the implementation plan.
- Wide and narrow behavior is explicit: inspection panel only when board readability remains; otherwise full page. Four workflow positions remain present when a category filter yields one populated stage or no result.
- Category empty-child and filter-empty states are distinct. Category grid search is independent from work-item search; switching views preserves the relevant work-item query/filter context and never leaves an inert search field.
- Skeleton copy uses one product vocabulary: requirement, Bug, category, child item, feature, stage, decision, submission, acceptance, activity, comment, archive, trash, cancelled. Buttons name actions; status text names states.

## Boundary matrix

### Empty

New project, empty stage, zero-child category, no category candidates, no search result, empty description, empty archive, and empty comments each keep a usable next action or a clearly readable no-result state. `0/0` is not used for category progress; zero children say `未拆解`. A category with no children is not treated as a workflow empty column.

### Long

Long titles, many labels, long description content, code or tables, many child items, many candidates, and 28 or more comments must remain readable. Child lists use a controlled content region so they do not push description, decisions, activity, or comments beyond the route. Text can be opened in the full detail view when the inspection panel is insufficient.

### Error

A true loading failure is distinct from an empty result. Description save failure keeps the edit buffer. Create success followed by attach failure shows the created ID and retries only the attach. Batch add keeps successes and identifies failed items, clears busy state, and never claims rollback or retries the entire batch. Archive errors remain visible with a recovery action.

### Duplicate

Repeated clicks do not create duplicate records or attachments. Switching selected items does not mix tabs or detail content. Repeated back actions preserve context. Same-title records remain distinguishable by stable ID. Modal submit is guarded while busy, with the result visible after completion.

### Concurrent

If another action changes category ownership while candidates are open, the submit result identifies the item that is no longer attachable. Partial success is retained and successful items are not re-added. Description editing must not overwrite per-feature updates. Category progress remains based on the complete child set, independent of the current result subset.

### Return and interaction safety

Every entry returns to its originating project, view, query/filter, selected record, tab, and scroll/list position where that context exists. Keyboard focus is visible; modal focus is trapped and restored to the opener; Escape closes transient UI without committing. Drag/drop, comments, tags, and inline controls must not accidentally open the detail route. Native window buttons retain their avoidance area.

## UX writing strategy

- Position: a daily desktop workboard for developers who need to inspect and move real requirements and Bugs while keeping quality evidence. The primary job is to decide what to handle next and preserve the record of why it moved.
- Users know requirements, Bugs, stages, categories, child items, commits, acceptance, comments, and archive concepts. Explain only the product-specific distinction between category navigation, work-item filtering, and derived category progress.
- Tone: direct and calm; use concrete object names and action verbs. Keep buttons as verb plus object, titles as nouns, and errors as the specific failed action plus the next available recovery.
- Object vocabulary: requirement, Bug, category, child item, feature, stage, decision, submission, acceptance, activity, comment, archive, trash, cancelled item. Do not call a category a large requirement or call derived progress closeout.
- Action vocabulary: search requirements, filter work items, open category, open detail, add child items, create requirement, create Bug, move item, cancel item, restore item, reopen item, save description, retry attach, close out through the existing quality gate.
- Status vocabulary: clarification, clarified, planned, building, cancelled, draft, done, dropped, unsettled, settled, loading, failed, empty. Keep action labels separate from status labels.
- Per screen, show the information required for the next decision. Use controls for standard actions, avoid explanatory narration, and put consequences beside irreversible or cross-category actions.

## Unresolved or explicitly deferred

- Exact responsive breakpoints are derived from measured board readability during implementation; do not reuse the old `900px` or `1100px` values as contracts.
- Exact visual spacing and card geometry are implementation decisions within the existing token system; the old `260px` progress width is not a contract.
- Title editing remains unchanged unless separately approved; this brief does not add it.
- Real backend and protocol support remain frozen until the frontend and mock screens are confirmed by the user.
