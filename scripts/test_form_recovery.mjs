import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(process.env.FRONTEND_PACKAGE ?? new URL("../../../frontend/package.json", import.meta.url));
const { chromium, expect } = require("@playwright/test");
const base = process.env.FRONTEND_TEST_URL ?? "http://127.0.0.1:15177";
const bundle = await readFile(new URL("../dist/ui/index.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../dist/ui/index.css", import.meta.url), "utf8");
const t = JSON.parse(await readFile(new URL("../frontend/locales/en.json", import.meta.url), "utf8"));
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});

const project = "fixture-form";
const projectId = "fixture-project-id";
const containerId = "b".repeat(64);
const image = "sha256:" + "a".repeat(64);
const platform = { os: "linux", architecture: "amd64" };
const platformCheck = { status: "compatible", host: platform, platforms: [platform] };
const failure = "Fixture launch failed after updating the saved project.";
const initialSource = JSON.stringify({ services: { app: { image, environment: { VALUE: "original" } } } });

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  const checks = [];
  const attempts = [];
  const readJobs = new Set();
  const jobs = new Map();
  let saved = { compose: initialSource, source: initialSource, workspace: false, revision: "old", pending: false, previous: false };
  let inspectedBackup = false;
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/v1/module-assets/containers/index.js", route =>
    route.fulfill({ contentType: "text/javascript", body: bundle }));
  await page.route("**/api/v1/module-assets/containers/index.css", route =>
    route.fulfill({ contentType: "text/css", body: stylesheet }));
  await page.route("**/api/v1/module-api/backup/state", route => {
    inspectedBackup = true;
    return route.fulfill({ json: { plans: [
      { name: "Nightly", sources: [{ kind: "container", path: containerId }] },
      { name: "Other host", sources: [{ kind: "container", path: "unrelated" }] },
    ] } });
  });
  await page.route("**/api/v1/module-api/containers/**", async route => {
    const url = new URL(route.request().url());
    const endpoint = url.pathname.split("/containers/").at(-1);
    if (endpoint === "state") return route.fulfill({ json: {
      engine: { engine: "Docker", compose: "Compose", compatible: true, reachable: true, problem: "" },
      containers: [{
        Id: containerId, Names: ["/fixture-app"], Image: image, State: "running", Status: "Up", Ports: [],
        Labels: { "com.docker.compose.project": project, "com.docker.compose.service": "app", "com.panasms.project-id": projectId },
      }],
      projects: [{ name: project, projectId, services: [{ name: "app", replicas: 1 }], pending: saved.pending, revision: saved.revision }],
      images: [{ Id: image, RepoTags: ["fixture:1"], Size: 1024, platformCheck }],
      networks: [], volumes: [], migration: null,
    } });
    if (endpoint === "inspect") return route.fulfill({
      json: { Created: "2026-12-22T10:00:00Z", State: { Status: "running" } },
    });
    if (endpoint === "images/config") {
      assert.equal(url.searchParams.get("image"), image);
      return route.fulfill({ json: { id: image, platformCheck, ports: [], environment: {}, volumes: [], addresses: [] } });
    }
    if (endpoint === "project") {
      assert.equal(url.searchParams.get("id"), project);
      return route.fulfill({ json: saved });
    }
    if (endpoint === "project/check") {
      const action = route.request().postDataJSON();
      checks.push(action);
      return route.fulfill({ json: {
        token: "plan-" + checks.length,
        services: [{ name: "app", image, ports: [], mounts: [], change: "update" }],
        images: [], containerIds: [containerId], projectId,
      } });
    }
    if (endpoint === "action") {
      const action = route.request().postDataJSON();
      attempts.push(action);
      const failed = attempts.length === 1;
      saved = {
        compose: action.compose, source: action.compose, workspace: false,
        revision: failed ? "failed-revision" : "saved-revision",
        pending: failed, previous: true,
      };
      jobs.set(action.id, {
        id: action.id, action: action.action, target: project, displayName: project,
        status: failed ? "failed" : "succeeded", stage: "Fixture launch",
        created: "2026-12-22T10:01:00Z", error: failed ? failure : undefined,
      });
      return failed ? route.abort("failed") : route.fulfill({ status: 202, json: { id: action.id } });
    }
    if (endpoint === "jobs") {
      const id = url.searchParams.get("id");
      if (!id) return route.fulfill({ json: [...jobs.values()] });
      readJobs.add(id);
      const job = jobs.get(id);
      return job ? route.fulfill({ json: job }) : route.fulfill({ status: 404, json: { error: "Operation not found" } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(`${base}/tests/bespoke-confirmations.html?module=containers&lang=en&theme=light`);
  await page.getByRole("link", { name: "fixture-app", exact: true }).press("Enter");
  await page.getByRole("link", { name: t.configuration, exact: true }).press("Enter");
  const environment = page.locator(".containers-env-details");
  await environment.locator("summary").press("Enter");
  const value = environment.getByRole("textbox", { name: t.value, exact: true });
  const checkButton = page.getByRole("button", { name: t.composeCheck, exact: true });
  const applyButton = page.getByRole("button", { name: t.apply, exact: true }).or(
    page.getByRole("button", { name: t.composeApply, exact: true }),
  );
  const pending = page.getByText(t.pendingLaunch, { exact: true });
  const checkRequest = ({ action, target, revision, compose }, expectedRevision, expectedValue) => {
    assert.equal(action, "project.save");
    assert.equal(target, project);
    assert.equal(revision, expectedRevision);
    assert.equal(JSON.parse(compose).services.app.environment.VALUE, expectedValue);
  };

  await expect(value).toHaveValue("original");
  await value.fill("first-edit");
  await checkButton.press("Enter");
  await expect.poll(() => checks.length).toBe(1);
  checkRequest(checks[0], "old", "first-edit");
  await expect(page.getByText(t.plansAffected.replace("{{names}}", "Nightly"), { exact: true })).toBeVisible();
  assert.ok(inspectedBackup);

  await applyButton.press("Enter");
  await expect.poll(() => attempts.length).toBe(1);
  checkRequest(attempts[0], "old", "first-edit");
  assert.equal(attempts[0].plan, "plan-1");
  await expect.poll(() => readJobs.has(attempts[0].id)).toBe(true);
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
  await expect(pending).toBeVisible();
  await expect(value).toHaveValue("first-edit");
  assert.equal(attempts.length, 1, "an ambiguous action response must not resubmit the operation");

  await page.locator(".container-back").press("Enter");
  const discard = page.getByRole("dialog");
  await expect(discard.getByRole("heading", { name: t.discardTitle, exact: true })).toBeVisible();
  await discard.getByRole("button", { name: t.cancel, exact: true }).press("Enter");
  await expect(value).toHaveValue("first-edit");

  await value.fill("corrected-edit");
  await checkButton.press("Enter");
  await expect.poll(() => checks.length).toBe(2);
  checkRequest(checks[1], "failed-revision", "corrected-edit");
  await applyButton.press("Enter");
  await expect.poll(() => attempts.length).toBe(2);
  checkRequest(attempts[1], "failed-revision", "corrected-edit");
  assert.equal(attempts[1].plan, "plan-2");
  assert.notEqual(attempts[1].id, attempts[0].id);
  await expect.poll(() => readJobs.has(attempts[1].id)).toBe(true);
  await expect(pending).toHaveCount(0);
  await expect(value).toHaveValue("corrected-edit");
  await page.locator(".container-back").press("Enter");
  await expect(discard).toHaveCount(0);
  assert.deepEqual(errors, []);
  process.stdout.write("PASS form recovery after a lost response and failed launch\n");
} finally {
  await browser.close();
}
