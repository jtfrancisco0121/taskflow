# Demo script (about 4 minutes)

A walkthrough of Taskflow on a freshly seeded local stack. `frontend/e2e/demo-script.spec.ts` runs the same steps in a
browser (`E2E_DEMO=1`, see the end of this page), so the script stays true.

## Before you start

```bash
docker compose -f deploy/compose.yaml up -d --wait
(cd backend && SPRING_PROFILES_ACTIVE=dev ./mvnw spring-boot:run)   # terminal 2
(cd frontend && npm ci && npm run dev)                              # terminal 3
node scripts/seed/demo.mjs                                          # once; a second run creates nothing
```

The seed builds the **Demo** Workspace: three Spaces (Product, Engineering, Marketing) with Folders and Lists, about 300
tasks with assignees, due dates, tags, subtasks and comments, two custom fields on Product, task dependencies in
Sprint 12 (some tasks blocked), the "Done to QA" automation with three runs, notifications in the owner's inbox, and a
service account called "Demo agent". A separate "Load Test" Space holds the 5,000-task List.

Open <http://localhost:5173> and sign in as `demo-owner@example.com` / `demo-password-2026` (demo data only, for a
local stack: never use it on a shared or public deployment).

## 1. The shell and the List (45 s)

1. The sidebar shows the Workspace tree: **Product > Backlog**, **Product > Roadmap > Q1 launch**, and so on. Open
   **Product > Backlog**.
2. The List groups tasks by status. Each row shows priority, assignee, due date, tags and the two custom fields
   (Story points, Customer tier, labelled "from Product" in the task detail because they are defined on the Space).
3. Point at the theme switcher in the sidebar footer: Light, Aurora (dark) and System.

## 2. Keyboard path (60 s)

1. Press **?**: the shortcut sheet lists every key. Press **Escape**.
2. Click the first row, then press **j** and **k** to move down and up.
3. Press **x** on two rows: the bulk actions bar appears. Click **Clear**.
4. On a row, press **s** (status), **p** (priority), **a** (assignees) and **d** (due date): each opens its popover
   editor on that row. Pick a value, or press **Escape**.
5. Press **Cmd+K** (Ctrl+K on Windows and Linux) and type `inbox`: the palette opens any screen, switches the theme
   ("Theme: Aurora") and finds tasks by title. Press **Escape**.
6. Press **Enter** on a row to open the task; the **×** in its corner closes it.

## 3. Views and dependencies (45 s)

1. Back in the sidebar, open **Engineering > Sprints > Sprint 12**.
2. Rows with a **Blocked** badge wait on an unfinished task. Open "Review search index (Sprint 12 #2)": its
   dependencies list the task it is waiting on.
3. Close it and switch to the **Board** tab. Drag a card to another column: every open browser sees the move live.
   **+ View** adds a Table or Calendar view over the same tasks.

## 4. Automations and the inbox (30 s)

1. In **Product > Backlog**, open **Automations**: the "Done to QA" rule shows its last run. Click **History** to see
   the three runs.
2. Open the **Inbox** (sidebar or Cmd+K): the owner has notices from the rule ("A task is ready for QA") and status
   changes made by Ana Silva, each tagged with who or what made it.

## 5. An agent creates a task live (60 s)

1. Open **Settings > Agent access** (Cmd+K, "service accounts"). "Demo agent" is listed. Select it and click
   **Create key**: the key (`tf_sk_...`) is shown once. Copy it.
2. In a terminal, connect an MCP client with the URL from the setup panel and the key:

   ```bash
   claude mcp add --transport http taskflow http://localhost:5173/api/v1/mcp --header "Authorization: Bearer tf_sk_..."
   ```

3. Ask the agent: "In the Demo workspace, create a high-priority task 'Triage the onboarding bugs' in Product >
   Backlog." It calls `list_locations` and then `create_task`.
4. The task appears in the open Backlog List without a reload, and its Activity tab says it was created by
   "Demo agent".
5. Revoke the key on the Agent access screen when you are done.

## Checking the script

With the seeded stack running (the backend and the seed as above), from the repository root:

```bash
E2E_DEMO=1 bash scripts/e2e-local.sh e2e/demo-script.spec.ts
```

It signs in as the demo owner and walks steps 1 to 5. Step 5 drives the agent part over the MCP endpoint with a key it
creates and revokes again. Without `E2E_DEMO=1` the spec is skipped, so the normal e2e run needs no seed.
