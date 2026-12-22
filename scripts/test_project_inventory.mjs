import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(process.env.FRONTEND_PACKAGE ?? new URL("../../../frontend/package.json", import.meta.url));
const { chromium, expect } = require("@playwright/test");
const base = process.env.FRONTEND_TEST_URL ?? "http://127.0.0.1:15177";
const bundle = await readFile(new URL("../dist/ui/index.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../dist/ui/index.css", import.meta.url), "utf8");
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});

function container(name, State, project, service, extra = {}) {
  return {
    Id: name,
    Names: ["/" + name],
    Image: "fixture:1",
    State,
    Status: State,
    Labels: project ? {
      "com.docker.compose.project": project,
      "com.docker.compose.service": service,
    } : {},
    Ports: [],
    ...extra,
  };
}

const engine = { engine: "Docker", compose: "Compose", compatible: true, reachable: true, problem: "" };
const web = container("partial-web-1", "running", "partial", "web", { HealthStatus: "unhealthy" });
const restored = container("restored-copy", "exited", "partial", "db");
restored.Labels["com.panasms.restored"] = "true";
const oneOff = container("partial-oneshot", "exited", "partial", "db");
oneOff.Labels["com.docker.compose.oneoff"] = "True";
const conflict = container("another-owner", "running", "blocked", "web");
conflict.Labels["com.panasms.project-id"] = "another-project-id";
const fixture = {
  engine,
  containers: [
    web,
    oneOff,
    restored,
    conflict,
    container("partial-removed", "exited", "partial", "old-service"),
    container("single-web-1", "running", "single", "web", { HealthStatus: "starting" }),
    container("duplicate-web-1", "running", "duplicate", "web", { HealthStatus: "healthy" }),
    container("duplicate-web-2", "running", "duplicate", "web"),
    container("external-web-1", "exited", "external", "web"),
    container("restarting-worker", "restarting"),
    container("paused-worker", "paused"),
    container("oom-worker", "exited", undefined, undefined, { ExitCode: 137, OOMKilled: true }),
  ],
  projects: [
    { name: "partial", revision: "partial-revision", services: [{ name: "web", replicas: 1 }, { name: "db", replicas: 1 }] },
    { name: "single", revision: "single-revision", services: [{ name: "web", replicas: 1 }] },
    { name: "duplicate", services: [{ name: "web", replicas: 1 }] },
    { name: "empty", services: [{ name: "web", replicas: 2 }] },
    { name: "pending", pending: true, services: [{ name: "web", replicas: 1 }] },
    { name: "blocked", projectId: "owner-id", services: [{ name: "web", replicas: 1 }] },
  ],
  images: [],
  networks: [],
  volumes: [],
  migration: null,
};

try {
  for (const [lang, width, theme] of [["en", 1440, "light"], ["ru", 320, "dark"], ["uk", 390, "light"]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const text = JSON.parse(await readFile(new URL(`../frontend/locales/${lang}.json`, import.meta.url), "utf8"));
    const t = (key, vars = {}) => text[key].replace(/{{(.*?)}}/g, (_, field) => vars[field]);
    const button = (parent, name) => parent.getByRole("button", { name, exact: true });
    const row = (parent, name) => parent.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });
    const project = name => page.getByRole("region", { name: t("project.named", { name }), exact: true });
    const external = name => page.getByRole("region", { name: t("project.externalNamed", { name }), exact: true });
    const requests = [];
    let offline = false;
    await page.route("**/api/v1/module-assets/containers/index.js", route => route.fulfill({ contentType: "text/javascript", body: bundle }));
    await page.route("**/api/v1/module-assets/containers/index.css", route => route.fulfill({ contentType: "text/css", body: stylesheet }));
    await page.route("**/api/v1/module-api/containers/**", async route => {
      const endpoint = new URL(route.request().url()).pathname.split("/").at(-1);
      if (endpoint === "state") return route.fulfill({
        json: offline ? { ...fixture, engine: { ...engine, compatible: false, reachable: false, problem: "Docker disconnected" }, containers: [] } : fixture,
      });
      if (endpoint === "inspect") return route.fulfill({
        json: {
          Created: "2026-12-22T10:00:00Z",
          State: { Status: "running", Health: { Status: "unhealthy", Log: [{ Output: "probe did not answer" }] } },
        },
      });
      if (endpoint === "jobs") return route.fulfill({ json: [] });
      if (endpoint === "action") requests.push(route.request().postDataJSON());
      return route.fulfill({ json: {} });
    });
    await page.goto(`${base}/tests/bespoke-confirmations.html?module=containers&lang=${lang}&theme=${theme}`);

    const partial = project("partial");
    const webRow = row(partial, web.Id);
    const repair = button(partial, t("project.repair", { name: "partial" }));
    await expect(partial.getByText(t("project.partial"), { exact: true })).toBeVisible();
    await expect(partial.getByRole("row").filter({ hasText: t("project.missingReplicas", { count: 1 }) })).toContainText("db");
    await expect(webRow.getByText(t("inventory.unhealthy"))).toBeVisible();
    await expect(button(webRow, text.start + " · " + web.Id)).toBeDisabled();
    await expect(button(webRow, text.remove + " · " + web.Id)).toBeDisabled();
    await expect(partial.getByText(t("inventory.orphan"))).toBeVisible();
    await expect(partial.getByText(t("inventory.oneOff"))).toBeVisible();
    await expect(partial.getByRole("link", { name: restored.Id, exact: true })).toHaveCount(0);
    await expect(row(page, restored.Id).getByText(t("inventory.restored"))).toBeVisible();
    await expect(repair).toBeEnabled();

    await webRow.getByRole("link").press("Enter");
    await expect(page.getByRole("heading", { name: web.Id })).toBeVisible();
    await expect(button(page, text.remove + " · " + web.Id)).toBeDisabled();
    await expect(page.getByText(t("inventory.healthOutput"), { exact: true })).toBeVisible();
    await page.getByText(t("inventory.healthOutput"), { exact: true }).press("Enter");
    await expect(page.getByText("probe did not answer")).toBeVisible();
    await page.locator(".container-back").press("Enter");
    await expect(partial.getByText(t("project.partial"))).toBeVisible();
    if (width < 640) {
      await page.locator(".section-switcher").press("Enter");
      await button(page.getByRole("dialog"), text.containers).press("Enter");
    } else {
      await page.getByRole("tab", { name: text.containers, exact: true }).press("Enter");
    }

    await expect(project("empty").getByText(t("project.missing"), { exact: true })).toBeVisible();
    await expect(project("empty").getByText(t("project.missingReplicas", { count: 2 }))).toBeVisible();
    await expect(button(project("pending"), t("project.retry", { name: "pending" }))).toBeEnabled();
    await expect(button(project("blocked"), t("project.repair", { name: "blocked" }))).toBeDisabled();
    await expect(external("blocked").getByRole("link", { name: conflict.Id, exact: true })).toBeVisible();
    await expect(project("duplicate").getByText(t("project.extra"))).toBeVisible();
    await expect(project("duplicate").getByText(t("inventory.healthy"), { exact: true })).toBeVisible();

    const externalProject = external("external");
    await expect(button(externalProject, text.start + " · external-web-1")).toBeEnabled();
    await expect(button(externalProject, t("project.start", { name: "external" }))).toHaveCount(0);
    await expect(row(page, "oom-worker").getByText(t("inventory.exit", { code: 137 }))).toBeVisible();
    await expect(row(page, "oom-worker").getByText(t("inventory.oom"))).toBeVisible();
    const restarting = row(page, "restarting-worker");
    await expect(button(restarting, text.start + " · restarting-worker")).toBeDisabled();
    await expect(button(restarting, text.stop + " · restarting-worker")).toBeEnabled();
    await expect(button(restarting, text.remove + " · restarting-worker")).toBeDisabled();
    const paused = row(page, "paused-worker");
    await expect(paused.getByText(text.paused, { exact: true })).toBeVisible();
    await expect(button(paused, text.start + " · paused-worker")).toBeDisabled();
    await expect(button(paused, text.remove + " · paused-worker")).toBeDisabled();

    const single = page.getByRole("table", { name: "single", exact: true });
    await expect(single.getByRole("row")).toHaveCount(1);
    await expect(single.getByText(t("inventory.starting"), { exact: true })).toBeVisible();
    const removeLabel = t("project.remove", { name: "single" });
    await button(single, removeLabel).press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: removeLabel, exact: true })).toBeVisible();
    await expect(dialog.getByText(t("project.removeWarning"), { exact: true })).toBeVisible();
    await expect(button(dialog, text.cancel)).toBeFocused();
    await button(dialog, text.cancel).press("Enter");
    assert.equal(requests.length, 0);
    await button(single, removeLabel).press("Enter");
    await button(dialog, removeLabel).press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    assert.deepEqual(
      { ...requests[0], id: undefined },
      { id: undefined, action: "project.remove", target: "single", revision: "single-revision", displayName: "single" },
    );
    await repair.press("Enter");
    await expect.poll(() => requests.length).toBe(2);
    assert.deepEqual(
      { ...requests[1], id: undefined },
      { id: undefined, action: "project.start", target: "partial", revision: "partial-revision", displayName: "partial" },
    );
    await expect(repair).toBeEnabled();

    offline = true;
    await button(page, text.refresh).press("Enter");
    await expect(page.getByText(text.lastKnown, { exact: true })).toBeVisible();
    await expect(webRow.getByText(t("inventory.unhealthy"))).toBeVisible();
    await expect(repair).toBeDisabled();
    await expect(page.getByText(text.empty, { exact: true })).toHaveCount(0);
    offline = false;
    await button(page, text.retry).press("Enter");
    await expect(repair).toBeEnabled();
    assert.equal(requests.length, 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.close();
    process.stdout.write(`PASS project inventory ${lang}/${theme}/${width}\n`);
  }
} finally {
  await browser.close();
}
