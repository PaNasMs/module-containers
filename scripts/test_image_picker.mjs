import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(
  process.env.FRONTEND_PACKAGE ??
    new URL("../../../frontend/package.json", import.meta.url),
);
const { chromium, expect } = require("@playwright/test");
const base = process.env.FRONTEND_TEST_URL ?? "http://127.0.0.1:15177";
const bundle = await readFile(new URL("../dist/ui/index.js", import.meta.url), "utf8");
const stylesheet = await readFile(new URL("../dist/ui/index.css", import.meta.url), "utf8");
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});

const localID = "sha256:" + "a".repeat(64);
const remoteID = "sha256:" + "b".repeat(64);
const privateURL = "https://registry.example.org:5000/team/cache:7";
const privateReference = "registry.example.org:5000/team/cache:7";
const hubURL = "https://hub.docker.com/_/nginx";
const hubReference = "docker.io/library/nginx:latest";
const platform = { os: "linux", architecture: "amd64" };
const platformCheck = { status: "compatible", host: platform, platforms: [platform] };

try {
  for (const [lang, theme, width, scenario] of [
    ["en", "light", 1440, "offline-local"],
    ["en", "dark", 390, "hub"],
    ["ru", "dark", 320, "lost-reply"],
    ["uk", "light", 768, "refused"],
    ["en", "light", 1440, "unknown-job"],
    ["ru", "light", 390, "expired-job"],
    ["en", "dark", 390, "expired-local"],
    ["ru", "dark", 1024, "mongo"],
    ["uk", "light", 320, "config-retry"],
  ]) {
    const input = scenario === "mongo" ? "mongodb/mongodb-community-server:latest" : privateURL;
    const reference = scenario === "mongo" ? "docker.io/" + input : privateReference;
    const t = JSON.parse(await readFile(new URL(`../frontend/locales/${lang}.json`, import.meta.url), "utf8"));
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const pulls = [];
    const creates = [];
    const configReads = [];
    const resolutions = [];
    const errors = [];
    let status = "running";
    let downloaded = false;
    let jobsAvailable = true;
    let downloadsAccepted = 0;
    let term = "";

    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/v1/module-assets/containers/index.js", route =>
      route.fulfill({ contentType: "text/javascript", body: bundle }));
    await page.route("**/api/v1/module-assets/containers/index.css", route =>
      route.fulfill({ contentType: "text/css", body: stylesheet }));
    await page.route("**/api/v1/module-api/containers/**", async route => {
      const url = new URL(route.request().url());
      const endpoint = url.pathname.split("/containers/").at(-1);
      const image = url.searchParams.get("image");
      if (endpoint === "state") return route.fulfill({
        json: {
          engine: {
            engine: "Docker fixture", compose: "Compose fixture", compatible: true,
            reachable: true, problem: "", missing: [], canInstall: false,
            canStart: true, dataRoot: "/fixture/docker",
          },
          containers: [], projects: [], networks: [], volumes: [], migration: null,
          images: [{ Id: localID, RepoTags: ["nginx:latest"], Size: 1024, platformCheck }],
        },
      });
      if (endpoint === "images/search") {
        term = url.searchParams.get("term");
        return scenario === "offline-local"
          ? route.fulfill({ status: 502, json: { error: "Docker Hub is offline" } })
          : route.fulfill({ json: [{ name: "nginx", description: "Web server", is_official: true, star_count: 10 }] });
      }
      if (endpoint === "images/platform") return route.fulfill({ json: platformCheck });
      if (endpoint === "images/tags") return route.fulfill({ json: { tags: ["latest", "alpine"], more: false } });
      if (endpoint === "images/resolve") {
        resolutions.push(image);
        if ([hubURL, "nginx:latest"].includes(image))
          return route.fulfill({ json: { reference: hubReference, id: localID, platformCheck } });
        assert.ok([input, reference].includes(image));
        return route.fulfill({
          json: { reference, ...(downloaded ? { id: remoteID, platformCheck } : {}) },
        });
      }
      if (endpoint === "images/config") {
        assert.match(image, /^sha256:[ab]{64}$/);
        configReads.push(image);
        if (scenario === "config-retry" && configReads.length === 1)
          return route.fulfill({ status: 503, json: {error: "Settings unavailable"} });
        return route.fulfill({
          json: { id: image, platformCheck, ports: [], environment: {}, volumes: [], addresses: [] },
        });
      }
      if (endpoint === "jobs") {
        const id = url.searchParams.get("id");
        if (!id) return route.fulfill({ json: [] });
        assert.equal(id, pulls.at(-1)?.id);
        if (!jobsAvailable) return route.fulfill({ status: 503, json: { error: "Polling unavailable" } });
        if (!downloadsAccepted || (scenario.startsWith("expired-") && downloadsAccepted === 1)) return route.fulfill({ status: 404, json: { error: "Operation not found" } });
        return route.fulfill({ json: {
          id, action: "image.pull", target: reference, status,
          ...(status === "failed" ? { error: "Registry temporarily unavailable" } : {}),
        } });
      }
      if (endpoint === "action/check") return route.fulfill({ json: { problems: [] } });
      if (endpoint === "action") {
        const body = route.request().postDataJSON();
        if (body.action === "image.create") {
          creates.push(body);
          return route.fulfill({ status: 202, json: { id: body.id } });
        }
        assert.equal(body.action, "image.pull");
        assert.equal(body.image, reference);
        assert.equal(body.target, reference);
        assert.equal(body.ifMissing, true);
        assert.match(body.id, /^[a-f0-9]{32}$/);
        pulls.push(body);
        if (scenario === "unknown-job" && pulls.length === 1) return route.abort();
        downloadsAccepted++;
        if (scenario === "lost-reply") {
          jobsAvailable = false;
          return route.abort();
        }
        return route.fulfill({ status: 202, json: { id: body.id } });
      }
      return route.fulfill({ json: {} });
    });

    await page.goto(`${base}/tests/bespoke-confirmations.html?module=containers&lang=${lang}&theme=${theme}&material=solid`);
    await page.getByRole("button", { name: t.addImage, exact: true }).press("Enter");
    const dialog = page.getByRole("dialog");
    const button = name => dialog.getByRole("button", { name, exact: true });
    const image = dialog.getByRole("textbox", { name: t.image, exact: true });
    const name = dialog.getByRole("textbox", { name: t.name, exact: true });
    await name.fill("fixture-container");
    const primary = dialog.locator(".modal-footer .button.primary");
    await expect(primary).toHaveText(t.imageCheck);
    await expect(primary).toBeDisabled();
    await expect(button(t.apply)).toHaveCount(0);

    if (scenario === "offline-local") {
      await image.fill("ngi");
      await expect(dialog.getByText(t.imageSearchError)).toBeVisible();
      await dialog.getByText(t.imageBrowseLocal, { exact: true }).press("Enter");
      await dialog.getByRole("combobox", { name: t.localImage, exact: true }).selectOption(localID);
      await expect(image).toHaveValue("nginx:latest");
      assert.deepEqual(resolutions, []);
    } else if (scenario === "hub") {
      await image.fill("ngi");
      await dialog.getByRole("button", { name: /nginx/ }).press("Enter");
      assert.equal(term, "ngi");
      await expect(image).toHaveValue("nginx:latest");
      for (const invalid of ["https://user:fixture@registry.example.org/web", input + "?key=fixture"]) {
        await image.fill(invalid);
        await image.press("Enter");
        await expect(dialog.getByText(t.imagePrivateAddress)).toBeVisible();
        await expect(image).toHaveAttribute("aria-invalid", "true");
      }
      assert.deepEqual(resolutions, []);
      await image.fill(hubURL);
      await image.press("Enter");
      await expect.poll(() => resolutions).toEqual([hubURL]);
      await expect(dialog.getByText(hubReference, { exact: true })).toBeVisible();
    } else {
      await image.fill(input);
      assert.equal(pulls.length, 0);
      await button(t.imageCheck).press("Enter");
      await expect(dialog.getByText(t.imageNeedsDownload.replace("{{image}}", reference))).toBeVisible();
      assert.equal(pulls.length, 0, "checking a reference must not download it");
      await expect(primary).toHaveText(t.imageDownload);
      await expect(button(t.imageDownload)).toHaveCount(1);
      await primary.press("Enter");
      if (scenario === "mongo" || scenario === "config-retry") {
        await expect(primary).toHaveText(t.imageDownloadBusy);
        await expect(dialog.getByText(t.imageDownloading.replace("{{image}}", reference))).toBeVisible();
      } else if (scenario === "lost-reply") {
        await expect(dialog.getByText(t.imageDownloadUnknown)).toBeVisible();
        await expect(image).toHaveValue(input);
        await expect(name).toHaveValue("fixture-container");
        await expect(button(t.imageRetryDownload)).toHaveCount(0);
        jobsAvailable = true;
        await expect(dialog.getByText(t.imageDownloading.replace("{{image}}", reference))).toBeVisible();
      } else if (scenario.startsWith("expired-")) {
        await expect(dialog.getByText(t.imageJobExpired)).toBeVisible();
        await expect(button(t.imageChooseDifferent)).toBeVisible();
        await expect(primary).toHaveText(t.imageCheck);
        downloaded = scenario === "expired-local";
        await primary.press("Enter");
        await expect(image).toHaveValue(input);
        if (!downloaded) {
          await expect(primary).toHaveText(t.imageDownload);
          assert.equal(pulls.length, 1);
          await primary.press("Enter");
          await expect.poll(() => downloadsAccepted).toBe(2);
          assert.notEqual(pulls[0].id, pulls[1].id);
        }
      } else if (scenario === "refused") {
        await expect(dialog.getByText(t.imageDownloading.replace("{{image}}", reference))).toBeVisible();
        status = "failed";
        await expect(dialog.getByText("Registry temporarily unavailable")).toBeVisible();
        await expect(name).toHaveValue("fixture-container");
        status = "running";
        await button(t.imageRetryDownload).press("Enter");
        await expect.poll(() => downloadsAccepted).toBe(2);
        assert.notEqual(pulls[0].id, pulls[1].id);
      } else {
        await expect(dialog.getByText(t.imageDownloadUnknown)).toBeVisible();
        await button(t.imageRetryDownload).press("Enter");
        await expect.poll(() => downloadsAccepted).toBe(1);
        assert.equal(pulls[0].id, pulls[1].id, "retry after an unknown reply preserves the request ID");
      }
      if (!downloaded) {
        await expect(primary).toBeDisabled();
        await expect(button(t.imageCreate)).toHaveCount(0);
      }
      downloaded = true;
      status = "succeeded";
    }

    if (scenario === "config-retry") {
      await expect(primary).toHaveText(t.retry);
      await expect(button(t.retry)).toHaveCount(1);
      await primary.press("Enter");
    }
    await expect(primary).toHaveText(t.imageCreate);
    await expect(primary).toBeEnabled();
    assert.equal(creates.length, 0);
    if (scenario === "mongo") {
      await expect(dialog.getByRole("heading", { name: t.ports, exact: true })).toBeFocused();
      await name.fill("");
      await expect(primary).toBeDisabled();
      await expect(dialog.getByText(t["server.nameRule"])).toBeVisible();
      await name.fill("fixture-container");
    }
    await expect(name).toHaveValue("fixture-container");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await primary.press("Enter");
    await expect.poll(() => creates.length).toBe(1);
    const isLocal = ["offline-local", "hub"].includes(scenario);
    assert.deepEqual(configReads, scenario === "config-retry" ? [remoteID, remoteID] : [isLocal ? localID : remoteID]);
    assert.equal(creates[0].image, isLocal ? localID : remoteID);
    assert.equal(pulls.length, isLocal ? 0 : ["lost-reply", "mongo", "config-retry", "expired-local"].includes(scenario) ? 1 : 2);
    assert.deepEqual(errors, []);
    console.log(`PASS ${lang}/${theme}/${width} ${scenario}`);
    await page.close();
  }
} finally {
  await browser.close();
}
