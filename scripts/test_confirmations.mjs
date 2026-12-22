import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

// Requires the frontend test server and the current containers build; all module API requests are intercepted here.
const require = createRequire(
  process.env.FRONTEND_PACKAGE ??
    new URL("../../../frontend/package.json", import.meta.url),
);
const { chromium, expect } = require("@playwright/test");
const base = process.env.FRONTEND_TEST_URL ?? "http://127.0.0.1:15177";
const bundle = await readFile(
  new URL("../dist/ui/index.js", import.meta.url),
  "utf8",
);
const stylesheet = await readFile(
  new URL("../dist/ui/index.css", import.meta.url),
  "utf8",
);
const labels = Object.fromEntries(
  await Promise.all(
    ["en", "ru", "uk"].map(async (lang) => [
      lang,
      JSON.parse(
        await readFile(
          new URL(`../frontend/locales/${lang}.json`, import.meta.url),
        ),
      ),
    ]),
  ),
);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const actionName = (action, name) =>
  new RegExp(`^${escape(action)}.*${escape(name)}$`);

try {
  for (const lang of ["en", "ru", "uk"]) {
    for (const theme of ["light", "dark"]) {
      for (const material of ["solid", "glass"]) {
        for (const width of [320, 1440]) {
          const page = await browser.newPage({
            viewport: { width, height: 900 },
          });
          const requests = [];
          let diagnostics = 0;
          let phase = "running";
          const errors = [];
          const seenRequests = [];
          const representative =
            lang === "en" &&
            theme === "light" &&
            material === "solid" &&
            width === 1440;
          const testCompose = !representative;
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("request", (request) => seenRequests.push(request.url()));
          await page.route(
            "**/api/v1/module-assets/containers/index.js",
            (route) =>
              route.fulfill({
                contentType: "text/javascript; charset=utf-8",
                body: bundle,
              }),
          );
          await page.route(
            "**/api/v1/module-assets/containers/index.css",
            (route) =>
              route.fulfill({
                contentType: "text/css; charset=utf-8",
                body: stylesheet,
              }),
          );
          await page.route(
            "**/api/v1/module-api/containers/**",
            async (route) => {
              const url = new URL(route.request().url());
              const endpoint = url.pathname.split("/").at(-1);
              if (endpoint === "state")
                return route.fulfill({
                  json: {
                    engine: {
                      engine: "Docker fixture",
                      compose: "Compose fixture",
                      compatible: true,
                      reachable: true,
                      problem: "",
                      missing: [],
                      canInstall: false,
                      canStart: true,
                      dataRoot: "/fixture/docker",
                    },
                    containers: [
                      {
                        Id: "container-running-fixture",
                        Names: [
                          "/Backup worker with a long descriptive target name",
                        ],
                        Image: "fixture-image",
                        State: "running",
                        Status: "Up",
                        Labels: {},
                        Ports: [],
                      },
                      {
                        Id: "container-stopped-fixture",
                        Names: ["/Stopped worker"],
                        Image: "fixture-image",
                        State: "exited",
                        Status: "Exited",
                        Labels: {},
                        Ports: [],
                      },
                    ],
                    projects: testCompose
                      ? [{ name: "example", editor: "compose" }]
                      : [],
                    images: [],
                    networks: [],
                    volumes: [{ Name: "fixture-volume", Driver: "local" }],
                    migration: null,
                  },
                });
              if (endpoint === "console") {
                assert.deepEqual(route.request().postDataJSON(), {
                  id: "container-running-fixture",
                  command: "id",
                });
                diagnostics++;
                return diagnostics === 1
                  ? route.fulfill({ status: 502, json: { error: "Docker offline" } })
                  : route.fulfill({ json: { text: "uid=1000", limited: false } });
              }
              if (endpoint === "project")
                return route.fulfill({
                  json: {
                    source:
                      "services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - ./data:/data:ro\n      - cache:/cache\nvolumes:\n  cache: {}\n",
                    env: "",
                    directory: "",
                    revision: "fixture",
                    previous: true,
                  },
                });
              if (endpoint === "check") {
                const { rollback, refreshImages } = route
                  .request()
                  .postDataJSON();
                assert.ok(!(rollback && refreshImages));
                return route.fulfill({
                  json: {
                    rollback,
                    images: rollback
                      ? [
                          {
                            reference: "sha256:" + "a".repeat(64),
                            status: "compatible",
                          },
                        ]
                      : [],
                    services: [],
                    token: "fixture-plan",
                  },
                });
              }
              if (endpoint === "jobs") {
                if (!testCompose || !requests.length)
                  return route.fulfill({ json: [] });
                if (phase === "offline")
                  return route.fulfill({
                    status: 503,
                    json: { error: "Polling unavailable" },
                  });
                const job = {
                  target: "example",
                  action: "project.apply",
                  id: requests[0].id,
                  status: phase,
                };
                return route.fulfill({
                  json: [{ ...job, id: "another", status: "succeeded" }, job],
                });
              }
              if (endpoint === "action") {
                requests.push(route.request().postDataJSON());
                if (testCompose)
                  return route.fulfill({
                    status: 202,
                    json: { id: requests[0].id },
                  });
                return route.fulfill({ json: {} });
              }
              return route.fulfill({ json: {} });
            },
          );
          await page.route("**/api/v1/manage**", (route) =>
            route.fulfill({
              json: {
                roots: [{ name: "Fixture", path: "/fixture" }],
                folders: [],
              },
            }),
          );
          await page.goto(
            `${base}/tests/bespoke-confirmations.html?module=containers&lang=${lang}&theme=${theme}&material=${material}`,
          );
          const t = labels[lang];
          const dialog = page.getByRole("dialog");
          const longName = "Backup worker with a long descriptive target name";
          const checkAction = async (action) => {
            const box = await action.boundingBox();
            assert.ok(
              box && box.x >= 0 && box.x + box.width <= width,
              `${lang}/${theme}/${material}/${width} action bounds`,
            );
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth,
              ),
              `${lang}/${theme}/${material}/${width} no horizontal overflow`,
            );
            await expect(async () => {
              const hit = await action.evaluate((button) => {
                const rect = button.getBoundingClientRect();
                const element = document.elementFromPoint(
                  rect.x + rect.width / 2,
                  rect.y + rect.height / 2,
                );
                return element === button || button.contains(element);
              });
              expect(hit).toBe(true);
            }).toPass({ timeout: 3000 });
          };

          const runningRow = page
            .getByRole("row")
            .filter({ hasText: longName });
          await runningRow.getByRole("link").press("Enter");
          if (width < 1024) {
            await page.locator(".container-detail-page .section-switcher").press("Enter");
            await dialog.getByRole("button", { name: t.console }).press("Enter");
          } else {
            await page.getByRole("link", { name: t.console }).press("Enter");
          }
          const runCommand = page.getByRole("button", { name: t.runCommand });
          await runCommand.press("Enter");
          await expect(page.getByText("Docker offline")).toBeVisible();
          await runCommand.press("Enter");
          await expect(page.getByText("uid=1000")).toBeVisible();
          await checkAction(runCommand);
          await page.locator(".container-back").press("Enter");
          assert.equal(diagnostics, 2);
          const stopTrigger = runningRow.locator("button").nth(1);
          await expect(stopTrigger).toHaveAttribute(
            "aria-label",
            actionName(t.stop, longName),
          );
          await expect(stopTrigger)
            .toBeVisible({ timeout: 10000 })
            .catch(async (error) => {
              await page.screenshot({
                path: `/tmp/containers-confirmations-${lang}-${width}.png`,
                fullPage: true,
              });
              console.error(
                "Containers fixture debug:",
                lang,
                await page.locator("body").innerText(),
                seenRequests,
                errors,
              );
              throw error;
            });
          await stopTrigger.click();
          await expect(
            dialog.getByRole("heading", { name: actionName(t.stop, longName) }),
          ).toBeVisible();
          await expect(
            dialog.getByText(t.stopHint, { exact: true }),
          ).toBeVisible();
          const stop = dialog.getByRole("button", {
            name: actionName(t.stop, longName),
          });
          await expect(stop).toHaveClass(/primary/);
          await checkAction(stop);
          await expect(
            dialog.getByRole("button", { name: t.cancel, exact: true }),
          ).toBeFocused();
          await dialog
            .getByRole("button", { name: t.cancel, exact: true })
            .click();
          assert.deepEqual(
            requests,
            [],
            "cancelling Stop must not call the action endpoint",
          );

          const restartTrigger = runningRow.locator("button").nth(2);
          await expect(restartTrigger).toHaveAttribute(
            "aria-label",
            actionName(t.restart, longName),
          );
          await restartTrigger.click();
          await expect(
            dialog.getByRole("heading", {
              name: actionName(t.restart, longName),
            }),
          ).toBeVisible();
          await expect(
            dialog.getByText(t.restartHint, { exact: true }),
          ).toBeVisible();
          const restart = dialog.getByRole("button", {
            name: actionName(t.restart, longName),
          });
          await expect(restart).toHaveClass(/primary/);
          await checkAction(restart);
          await expect(
            dialog.getByRole("button", { name: t.cancel, exact: true }),
          ).toBeFocused();
          await dialog
            .getByRole("button", { name: t.cancel, exact: true })
            .click();
          assert.deepEqual(
            requests,
            [],
            "cancelling Restart must not call the action endpoint",
          );

          if (width < 640) {
            await page
              .getByRole("button", { name: new RegExp(escape(t.title)) })
              .click();
            await page
              .getByRole("button", { name: t.volumes, exact: true })
              .click();
          } else
            await page
              .getByRole("tab", { name: t.volumes, exact: true })
              .click();
          const volumeRow = page
            .getByRole("row")
            .filter({ hasText: "fixture-volume" });
          await expect(volumeRow.locator("button").first()).toHaveAttribute(
            "aria-label",
            actionName(t.remove, "fixture-volume"),
          );
          await volumeRow.locator("button").first().click();
          await expect(
            dialog.getByRole("heading", {
              name: actionName(t.remove, "fixture-volume"),
            }),
          ).toBeVisible();
          await expect(
            dialog.getByText(t.volumeWarning, { exact: true }),
          ).toBeVisible();
          const volumeRemove = dialog.getByRole("button", {
            name: actionName(t.remove, "fixture-volume"),
          });
          await expect(volumeRemove).toHaveClass(/danger/);
          await checkAction(volumeRemove);
          await expect(
            dialog.getByRole("button", { name: t.cancel, exact: true }),
          ).toBeFocused();
          await dialog
            .getByRole("button", { name: t.cancel, exact: true })
            .click();
          assert.deepEqual(
            requests,
            [],
            "cancelling volume removal must not call the action endpoint",
          );

          if (width < 640) {
            await page
              .getByRole("button", { name: new RegExp(escape(t.title)) })
              .click();
            await page
              .getByRole("button", { name: t.containers, exact: true })
              .click();
          } else
            await page
              .getByRole("tab", { name: t.containers, exact: true })
              .click();
          const stoppedRow = page
            .getByRole("row")
            .filter({ hasText: "Stopped worker" });
          const removeTrigger = stoppedRow.locator("button").last();
          await expect(removeTrigger).toHaveAttribute(
            "aria-label",
            actionName(t.remove, "Stopped worker"),
          );
          await removeTrigger.click();
          await expect(
            dialog.getByRole("heading", {
              name: actionName(t.remove, "Stopped worker"),
            }),
          ).toBeVisible();
          await expect(
            dialog.getByText(t.containerWarning, { exact: true }),
          ).toBeVisible();
          const containerRemove = dialog.getByRole("button", {
            name: actionName(t.remove, "Stopped worker"),
          });
          await expect(containerRemove).toHaveClass(/danger/);
          await checkAction(containerRemove);
          await expect(
            dialog.getByRole("button", { name: t.cancel, exact: true }),
          ).toBeFocused();
          if (representative) {
            await containerRemove.click();
            await expect.poll(() => requests.length).toBe(1);
            assert.equal(requests[0].action, "container.remove");
            assert.equal(requests[0].target, "container-stopped-fixture");
            assert.equal(requests[0].displayName, "Stopped worker");
            assert.match(requests[0].id, /^[a-f0-9]{32}$/);
          } else {
            await dialog
              .getByRole("button", { name: t.cancel, exact: true })
              .click();
            assert.deepEqual(
              requests,
              [],
              "cancelling container removal must not call the action endpoint",
            );
          }
          if (testCompose) {
            await expect(dialog).toHaveCount(0);
            await expect(removeTrigger).toBeFocused();
            const button = (name) =>
              page.getByRole("button", { name, exact: true });
            await button(t.edit + " · example").press("Enter");
            await button(t.reviewPrevious).press("Enter");
            await expect(page.getByText(t.rollbackHint)).toBeVisible();
            await expect(page.locator(".compose-fields")).toBeHidden();
            await checkAction(button(t.restoreDeployment));
            await button(t.cancel).press("Enter");
            assert.equal(requests.length, 0);
            await page.getByRole("checkbox", { name: t.refreshImages }).check();
            await expect(button(t.reviewPrevious)).toHaveCount(0);
            await button(t.composeBuilder).press("Enter");
            await page
              .getByText(t.composeResources, { exact: true })
              .press("Enter");
            for (const label of [
              t.composeAddService,
              t.composeAddNetwork,
              t.composeAddVolume,
            ]) {
              const input = page.getByRole("textbox", {
                name: label,
                exact: true,
              });
              await input.fill("bad name");
              await expect(input).not.toHaveAttribute("aria-invalid", "true");
              await input.press("Tab");
              await expect(input).toHaveAttribute("aria-invalid", "true");
              await expect(input).toHaveAccessibleDescription(
                t.composeNameRule,
              );
              await expect(
                page.getByText(label, { exact: true }),
              ).toBeVisible();
              await input.fill("constructor");
              await input.press("Tab");
              await expect(button(label)).toBeDisabled();
              await expect(input).toHaveAttribute("aria-invalid", "true");
              await expect(input).toHaveAccessibleDescription(
                t.composeReservedName,
              );
              await input.fill("ok-name");
              await expect(input).not.toHaveAttribute("aria-invalid", "true");
              await expect(button(label)).toBeEnabled();
            }
            const bind = page.getByRole("textbox", {
              name: t.composeSource,
              exact: true,
            });
            await expect(bind).toHaveValue("./data");
            await expect(
              page.getByRole("combobox", {
                name: t.composeSource,
                exact: true,
              }),
            ).toHaveValue("cache");
            await page
              .getByText(t.composeContext, { exact: true })
              .press("Enter");
            for (const field of [
              bind,
              page.getByRole("textbox", {
                name: t.composeDirectory,
                exact: true,
              }),
            ]) {
              const picker = field.locator("..").getByRole("button");
              await picker.press("Enter");
              await dialog
                .locator(".folder-picker-list button")
                .first()
                .press("Enter");
              await expect(
                dialog.locator(".folder-picker-footer button"),
              ).toBeEnabled();
              await dialog
                .locator(".folder-picker-footer button")
                .press("Enter");
              await expect(dialog).toHaveCount(0);
              await expect(field).toHaveValue("/fixture");
              await expect(picker).toBeFocused();
            }
            await bind.fill("../data");
            await button(t.composeCheck).press("Enter");
            await button(t.composeApply).press("Enter");
            const status = page.locator(".compose-editor [role=status]").last();
            await expect(status).toHaveText(t.composeRunning);
            phase = "offline";
            await expect(status).toHaveText(t.composeUnknown);
            await expect(button(t.composeApply)).toHaveCount(0);
            await expect(page.locator(".compose-fields")).toHaveJSProperty(
              "disabled",
              true,
            );
            assert.match(requests[0].id, /^[a-f0-9]{32}$/);
            assert.equal(requests[0].action, "project.apply");
            assert.equal(requests[0].refreshImages, true);
            assert.equal(requests[0].rollback, false);
            assert.equal(requests[0].directory, "/fixture");
            assert.ok(requests[0].compose.includes("../data"));
            assert.ok(requests[0].compose.includes("cache:/cache"));
            phase = "succeeded";
            await expect(page.locator(".container-collection h2")).toHaveText(
              "example",
            );
            assert.equal(
              requests.length,
              1,
              "recovery must only poll the accepted job",
            );
          }
          assert.deepEqual(
            errors,
            [],
            `${lang}/${theme}/${material}/${width} browser errors`,
          );
          console.log(
            `${lang}/${theme}/${material}/${width}: container, volume and service confirmations passed`,
          );
          await page.close();
        }
      }
    }
  }
  console.log(
    "PASS built containers bundle: EN/RU/UK × light/dark × solid/glass × 320/1440, including volume and container removal behavior",
  );
} finally {
  await browser.close();
}
