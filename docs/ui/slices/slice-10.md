# Slice 10 report: portfolio polish

Slice 10 closes the UI overhaul (UI-PRD section 8 item 5). It changes `scripts/`, `docs/`, `README.md` and one e2e
spec: no app code, no API, no schema, no new dependency. Risk: medium.

## Design note

- **Demo workspace** (`scripts/seed/demo.mjs`, `data.mjs`): the seed now also adds, each found again by a stable name
  or relation before it is created: five dependencies in Engineering > Sprints > Sprint 12 (three tasks blocked, one
  waiting on a completed task, one "linked to"); three Backlog tasks completed by the first member, so the existing
  "Done to QA" rule has runs and the owner's inbox has notifications (the rule now notifies the owner too); and the
  service account "Demo agent" (no key, because a key is shown once: the demo creates one live). Dependency adds send
  the task's current ETag (`If-Match`), as the API requires.
- **README**: a Screenshots section (List, Board, Table, Calendar, task detail, automations, inbox, agent access; Light
  and Aurora side by side, images under `docs/screenshots/`, taken by the theme evidence spec) and a Design decisions
  section summarising architecture section 6 with links to the decision records (PRD success metric 5).
- **Demo script** (`docs/demo-script.md`): a 4-minute walkthrough, covering the keyboard path (?, j/k, x, s/p/a/d, Enter,
  Cmd+K) and an MCP agent creating a task live. `frontend/e2e/demo-script.spec.ts` checks every step against a seeded
  stack; it runs only with `E2E_DEMO=1`, so the normal e2e run (no seed) skips it.
- Not in this slice: `legacy-bridge.css` still serves auth, locations, workspace setup and the rich-text editor.
  Retiring it means restyling those screens, which no slice owns yet (see "Open").

## Acceptance criteria and their tests

| #   | Criterion                                                                                  | Test                                                                                            |
| --- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| 1   | The dependencies sit in a seeded List, one per pair, at least two blocked and one resolved | `scripts/seed/demo.test.mjs` "slice 10: the dependencies ..." and "blockedIndexes ..."          |
| 2   | A re-run adds no dependency that exists (by relation and other task)                       | `demo.test.mjs` "hasDependency ..."; live seed run 2 `dependency 0 / 5`                         |
| 3   | The rule-run tasks are in the rule's Space and start unfinished, so the rule runs          | `demo.test.mjs` "the automation-run tasks ..."; live: 3 runs SUCCEEDED, owner inbox 9 notices   |
| 4   | The seed run twice creates nothing the second time                                         | live: run 1 "Total created this run: 10005", run 2 "Total created this run: 0" (fresh database) |
| 5   | The README shows Light and Aurora for each of the 8 listed screens, from committed images  | `scripts/readme.test.mjs` "every listed screen ..."                                             |
| 6   | Every README image and relative link resolves                                              | `readme.test.mjs` "every image and relative link ..."                                           |
| 7   | The README has a Design decisions section linking the architecture and the decisions       | `readme.test.mjs` "the design decisions section ..."                                            |
| 8   | The demo script covers the keyboard path and the agent step                                | `readme.test.mjs` "the demo script walks ..."                                                   |
| 9   | Every demo-script step works against a freshly seeded stack                                | `e2e/demo-script.spec.ts` with `E2E_DEMO=1`                                                     |

## Evidence (targeted, builder's run)

- `node --test scripts/seed/demo.test.mjs scripts/readme.test.mjs`: 17/17, exit 0. With main's README the README test
  fails 3 of 5 (exit 1).
- Seed on a fresh database, twice: exit 0 and exit 0; the second run creates 0.
- `E2E_DEMO=1 bash scripts/e2e-local.sh e2e/demo-script.spec.ts`: 1 passed, exit 0. Without `E2E_DEMO`: 1 skipped, exit 0.
- `bash scripts/e2e-local.sh e2e/theme-screens.spec.ts`: 5 passed, exit 0 (the README images come from this run).
- `npm run lint` exit 0, `npm run typecheck` exit 0.
- Bundle: 452.7 KiB -> 452.7 KiB JS/CSS gzip after merging main 006e7fd (0.0 KiB), fonts 289.0 KiB unchanged: no app code changed.

## Screenshots

The README's Screenshots table is this slice's before/after: the README had no screenshots before.
Light and Aurora, side by side: `docs/screenshots/{list,board,table,calendar,task-modal,rule-card,inbox-demo,sa-keys}-{light,dark}.png`.

## Open

- Retiring `legacy-bridge.css` (auth/SignIn, SignUp; locations/LocationIcon, MoveDialog, WorkspaceHomePage;
  workspace/SetupPage, WorkspaceRedirect; shared/richtext) needs its own slice.
- Review r1 (SHIP, 4 minors) fixes: the demo password is marked demo-only and local-only (README, demo script; `readme.test.mjs`). The Inbox shots come from the seeded demo (`inbox-demo-*.png`, written by `demo-script.spec.ts`). A re-seed adds the owner to an older "Done to QA" rule (`ownerNotifiedActions`, `demo.test.mjs`; live: 1 updated, then 0). The E2E_DEMO opt-in is unchanged.
