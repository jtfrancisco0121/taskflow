// node --test scripts/readme.test.mjs
// Slice 10 guard: the README shows every listed screen in both themes from committed images, its doc links resolve,
// and the demo script keeps the keyboard path and the live agent step.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const readme = readFileSync(path.join(root, "README.md"), "utf8");
const SCREENS = [
  "List",
  "Board",
  "Table",
  "Calendar",
  "Task detail",
  "Automations",
  "Inbox",
  "Agent access",
];

/** The README section that starts at `## <title>`, up to the next `## `. */
const section = (title) =>
  readme.split(/^## /m).find((s) => s.startsWith(`${title}\n`)) ?? "";

test("every listed screen has a Light and an Aurora image, side by side in one row", () => {
  const rows = section("Screenshots")
    .split("\n")
    .filter((line) => line.startsWith("| ") && line.includes("!["));
  assert.deepEqual(
    rows.map((row) => row.split("|")[1].trim()),
    SCREENS,
  );
  for (const row of rows) {
    const images = [...row.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(
      (m) => m[1],
    );
    assert.equal(images.length, 2, row);
    assert.match(images[0], /^docs\/screenshots\/[a-z-]+-light\.png$/);
    assert.equal(images[1], images[0].replace("-light.png", "-dark.png"));
  }
});

test("every image and relative link in the README points at a committed file", () => {
  const targets = [...readme.matchAll(/\]\(([^)#]+)(#[^)]*)?\)/g)]
    .map((m) => m[1])
    .filter((target) => !/^[a-z]+:/.test(target));
  assert.ok(targets.length > 20, `found ${targets.length} links`);
  for (const target of targets)
    assert.ok(existsSync(path.join(root, target)), `missing ${target}`);
});

test("the design decisions section links the architecture and the decision records", () => {
  const decisions = section("Design decisions");
  assert.match(
    decisions,
    /\]\(docs\/architecture\.md#6-key-design-decisions\)/,
  );
  assert.match(decisions, /\]\(docs\/decisions\)/);
  assert.match(
    readFileSync(path.join(root, "docs/architecture.md"), "utf8"),
    /^## 6\. Key design decisions$/m,
  );
});

test("the demo script walks the keyboard path and an agent creating a task", () => {
  const script = readFileSync(path.join(root, "docs/demo-script.md"), "utf8");
  for (const key of [
    "Cmd+K",
    "**j**",
    "**k**",
    "**x**",
    "**s**",
    "**p**",
    "**a**",
    "**d**",
    "**?**",
  ])
    assert.ok(script.includes(key), `mentions ${key}`);
  assert.match(script, /create_task/);
  assert.match(script, /node scripts\/seed\/demo\.mjs/);
  assert.match(
    script,
    /E2E_DEMO=1 bash scripts\/e2e-local\.sh e2e\/demo-script\.spec\.ts/,
  );
});

test("the section reader finds nothing for a missing section (the checks above cannot pass on an empty README part)", () => {
  assert.equal(section("No such section"), "");
});

test("review r1: the demo password is marked demo-only and local-only wherever it is shown", () => {
  for (const file of ["README.md", "docs/demo-script.md"]) {
    const text = readFileSync(path.join(root, file), "utf8");
    const at = text.indexOf("demo-password-2026");
    assert.ok(at >= 0, `${file} shows the demo password`);
    assert.match(
      text.slice(at, at + 300),
      /demo data only.*local/is,
      `${file}: demo-only, local-only note`,
    );
  }
});
