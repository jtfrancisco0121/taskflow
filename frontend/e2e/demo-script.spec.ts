import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { expectNoContrastViolations } from './a11y'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

// docs/demo-script.md, checked step by step against a freshly seeded stack (node scripts/seed/demo.mjs). The seed is
// not part of the normal e2e run, so this spec runs only with E2E_DEMO=1:
//   E2E_DEMO=1 bash scripts/e2e-local.sh e2e/demo-script.spec.ts
// Names come from scripts/seed/data.mjs (taskTitle, DEPENDENCIES, AUTOMATION_RUNS, SERVICE_ACCOUNT).

const OWNER = { email: 'demo-owner@example.com', password: 'demo-password-2026' }

test.skip(!process.env.E2E_DEMO, 'needs the seeded demo Workspace: set E2E_DEMO=1')

type Node = { id: string; name: string; type: string }

async function ownerToken(request: APIRequestContext) {
  const res = await request.post('/api/v1/auth/signin', { data: OWNER })
  expect(res.ok(), `demo owner sign-in: ${res.status()}`).toBe(true)
  return ((await res.json()) as { accessToken: string }).accessToken
}

async function get<T>(request: APIRequestContext, token: string, path: string): Promise<T> {
  const res = await request.get(`/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } })
  expect(res.ok(), `GET ${path}: ${res.status()}`).toBe(true)
  return (await res.json()) as T
}

/** The demo Workspace and the ids of the Lists the script visits, found by name. */
async function demo(request: APIRequestContext, token: string) {
  const workspaces = await get<{ items: Node[] }>(request, token, '/workspaces')
  const ws = workspaces.items.find((w) => w.name === 'Demo')
  expect(ws, 'the seeded Demo Workspace').toBeTruthy()
  const children = async (parentId?: string) =>
    (
      await get<{ items: Node[] }>(
        request,
        token,
        `/workspaces/${ws!.id}/tree${parentId ? `?parentId=${parentId}` : ''}`,
      )
    ).items
  const find = (nodes: Node[], name: string) => {
    const node = nodes.find((n) => n.name === name)
    expect(node, name).toBeTruthy()
    return node!
  }
  const roots = await children()
  const backlog = find(await children(find(roots, 'Product').id), 'Backlog')
  const sprints = find(await children(find(roots, 'Engineering').id), 'Sprints')
  const sprint12 = find(await children(sprints.id), 'Sprint 12')
  return { workspaceId: ws!.id, backlog: backlog.id, sprint12: sprint12.id }
}

const rowOf = (page: Page, title: string) => page.getByRole('row').filter({ hasText: title })
const rowEl = (page: Page, title: string) => rowOf(page, title).locator('[data-task-id]')

test('the demo script works on the seeded Workspace', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000)
  const token = await ownerToken(request)
  const ids = await demo(request, token)

  // Sign in as the demo owner.
  await page.goto('/signin')
  await page.getByLabel('Email').fill(OWNER.email)
  await page.getByLabel('Password').fill(OWNER.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()

  // 1. The shell and the List: Product > Backlog in the tree.
  await expect(page.getByRole('treeitem', { name: 'Product' })).toBeVisible()
  await page.goto(`/w/${ids.workspaceId}/l/${ids.backlog}`)
  await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible()
  const plan = 'Plan pricing page (Backlog #4)'
  await expect(rowOf(page, plan)).toBeVisible()

  // 2. Keyboard path: ?, j/k, x, s/p/a/d, Enter, Cmd+K.
  await rowEl(page, plan).focus()
  await page.keyboard.press('?')
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(sheet).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)

  await rowEl(page, plan).focus()
  await page.keyboard.press('j')
  await expect(rowEl(page, plan)).not.toBeFocused()
  await page.keyboard.press('k')
  await expect(rowEl(page, plan)).toBeFocused()
  await page.keyboard.press('x')
  await expect(page.getByRole('toolbar', { name: 'Bulk actions' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('toolbar', { name: 'Bulk actions' })).toHaveCount(0)

  for (const [key, option] of [
    ['s', 'in progress'],
    ['p', 'Urgent'],
    ['a', 'Ana Silva'],
    ['d', 'Tomorrow'],
  ] as const) {
    await rowEl(page, plan).focus()
    await page.keyboard.press(key)
    await expect(
      page.getByRole('option', { name: option, exact: true }),
      `${key} opens its editor`,
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('option', { name: option, exact: true })).toHaveCount(0)
  }

  await rowEl(page, plan).focus()
  await page.keyboard.press('ControlOrMeta+k')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await page.getByRole('combobox', { name: 'Search commands and tasks' }).fill('inbox')
  await expect(palette.getByRole('option', { name: /Go to Inbox/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette).toHaveCount(0)

  await rowEl(page, plan).focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/t\//)
  await page.getByRole('button', { name: 'Close task panel' }).click()
  await expect(page).not.toHaveURL(/\/t\//)

  // 3. Views and dependencies: Sprint 12 has blocked tasks.
  await page.goto(`/w/${ids.workspaceId}/l/${ids.sprint12}`)
  await expect(page.getByRole('heading', { name: 'Sprint 12', level: 1 })).toBeVisible()
  const blocked = rowOf(page, 'Review search index (Sprint 12 #2)')
  await expect(blocked.getByRole('img', { name: /^Blocked by/ })).toBeVisible()
  expect(await page.getByRole('img', { name: /^Blocked by/ }).count()).toBeGreaterThanOrEqual(2)

  await blocked.getByRole('link', { name: /Review search index/ }).click()
  await expect(
    page.getByRole('list', { name: 'Waiting on' }).getByRole('link', { name: /Sprint 12 #3/ }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Close task panel' }).click()
  await page.getByRole('tab', { name: 'Board' }).click()
  await expect(page.locator('[aria-label="Board"]')).toBeVisible()

  // 4. Automations and the inbox.
  await page.goto(`/w/${ids.workspaceId}/l/${ids.backlog}/automations`)
  await expect(page.getByRole('article', { name: 'Done to QA' })).toBeVisible()
  await page.getByRole('button', { name: 'History' }).click()
  const history = page.getByRole('dialog', { name: 'Run history: Done to QA' })
  // At least the 3 seeded runs: a demo someone already clicked through has more (14yq6g334bn part 4).
  await expect
    .poll(() => history.getByText('Succeeded').count(), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(3)
  await page.keyboard.press('Escape')

  await page.goto(`/w/${ids.workspaceId}/inbox`)
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible()
  await expect(page.getByText('A task is ready for QA').first()).toBeVisible()
  // The README's Inbox row: the seeded inbox in both themes (the theme evidence spec only has an empty one).
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => localStorage.setItem('taskflow:theme', value), theme)
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page.getByText('A task is ready for QA').first()).toBeVisible()
    // unmasked, unlike snap(): the README shows the real times (this shot is copied by hand, so no churn)
    const body = await page.screenshot({ fullPage: true, animations: 'disabled' })
    await testInfo.attach(`inbox-demo-${theme}`, { body, contentType: 'image/png' })
    const dir = process.env.E2E_SCREENSHOTS_DIR
    if (dir) {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, `inbox-demo-${theme}.png`), body)
    }
    await expectNoContrastViolations(page, `inbox-demo-${theme}`)
  }
  await page.evaluate(() => localStorage.removeItem('taskflow:theme'))

  // 5. An agent creates a task live: the Demo agent's key over MCP, the open List shows it without a reload.
  await page.goto(`/w/${ids.workspaceId}/settings/service-accounts`)
  await expect(page.getByText('Demo agent').first()).toBeVisible()
  const auth = { Authorization: `Bearer ${token}` }
  const accounts = await get<{ items: Node[] }>(
    request,
    token,
    `/workspaces/${ids.workspaceId}/service-accounts`,
  )
  const agent = accounts.items.find((a) => a.name === 'Demo agent')!
  const keysPath = `/api/v1/workspaces/${ids.workspaceId}/service-accounts/${agent.id}/api-keys`
  const created = await request.post(keysPath, { headers: auth, data: { name: 'demo-script e2e' } })
  expect(created.ok()).toBe(true)
  const { key, secret } = (await created.json()) as { key: { id: string }; secret: string }
  let taskId: string | undefined
  try {
    await page.goto(`/w/${ids.workspaceId}/l/${ids.backlog}`)
    await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible()
    const table = page.getByRole('table', { name: 'Tasks' })
    await expect(table).toBeVisible()
    const before = Number(await table.getAttribute('aria-rowcount'))
    const title = `Triage the onboarding bugs ${Date.now()}`
    const mcp = await request.post('/api/v1/mcp', {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json, text/event-stream' },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { listId: ids.backlog, title, priority: 'HIGH' },
        },
      },
    })
    expect(mcp.ok()).toBe(true)
    const body = (await mcp.json()) as {
      result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> }
    }
    expect(body.result?.isError ?? false, JSON.stringify(body)).toBe(false)
    // create_task answers with the task as JSON text: its id, to trash it at the end.
    taskId = (JSON.parse(body.result?.content?.[0]?.text ?? '{}') as { id?: string }).id
    expect(taskId, JSON.stringify(body)).toBeTruthy()
    // the open List gains the row live (the rows are virtualized, so the count says it, not the row itself)
    await expect(table).toHaveAttribute('aria-rowcount', String(before + 1), { timeout: 15_000 })
    await page.getByRole('button', { name: 'Command palette' }).click()
    await page.getByRole('combobox', { name: 'Search commands and tasks' }).fill(title)
    await page
      .getByRole('dialog', { name: 'Command palette' })
      .getByRole('option', { name: new RegExp(title) })
      .click()
    await page.getByRole('tab', { name: 'Activity' }).click()
    await expect(page.getByText('Demo agent').first()).toBeVisible()
  } finally {
    // Leave the demo as it was: the task goes to the trash and the test key is revoked, and each result is checked
    // (soft, so a failure above stays the reported one; 14yq6g334bn part 4).
    if (taskId) {
      // Trashing needs the task's current version (If-Match): read its ETag first.
      const current = await request.get(`/api/v1/tasks/${taskId}`, { headers: auth })
      const trashed = await request.delete(`/api/v1/tasks/${taskId}`, {
        headers: { ...auth, 'If-Match': current.headers()['etag'] ?? '' },
      })
      expect.soft(trashed.ok(), `trash the demo-script task: ${trashed.status()}`).toBe(true)
    }
    const revoked = await request.delete(`${keysPath}/${key.id}`, { headers: auth })
    expect.soft(revoked.ok(), `revoke the demo-script key: ${revoked.status()}`).toBe(true)
  }
})
