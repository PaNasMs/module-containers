import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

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
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  headless: true,
  args: ["--no-sandbox"],
});

const id = "a".repeat(64),
  network = "b".repeat(64);
const stack =
  "# preserve\nservices:\n  api:\n    image: nginx:alpine\n    restart: on-failure:3\n    depends_on: [db]\n    environment:\n      DB_URL: mongodb://db:27017/service\n  db:\n    image: mongo:7\n    ports: ['27017:27017']\n";
const candidate = {
  host: "nas-mongo",
  image: "mongodb/mongodb-community-server:latest",
  containerId: id,
  ports: ["27017/tcp"],
  networks: [{ Name: "shared", Id: network }],
};
const binding = {
  host: candidate.host,
  containerId: id,
  network: "shared",
  networkId: network,
  service: "db",
  clients: ["api"],
};
try {
  for (const [lang, width, theme, material] of [
    ["ru", 1440, "light", "solid"],
    ["uk", 320, "dark", "solid"],
    ["en", 390, "light", "glass"],
    ["ru", 768, "dark", "glass"],
    ["uk", 1024, "light", "solid"],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const text = JSON.parse(
      await readFile(
        new URL(`../frontend/locales/${lang}.json`, import.meta.url),
        "utf8",
      ),
    );
    const t = (key, vars = {}) =>
      text[key].replace(/{{(.*?)}}/g, (_, k) => vars[k]);
    const role = (r, name) => page.getByRole(r, { name, exact: true });
    const button = (name) => role("button", name);
    const errors = [],
      checks = [],
      actions = [];
    let stale = false;
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/module-assets/containers/index.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: bundle }),
    );
    await page.route("**/api/v1/module-assets/containers/index.css", (route) =>
      route.fulfill({ contentType: "text/css", body: stylesheet }),
    );
    await page.route("**/api/v1/module-api/containers/**", (route) => {
      const endpoint = new URL(route.request().url()).pathname
        .split("/containers/")
        .at(-1);
      if (endpoint === "state")
        return route.fulfill({
          json: {
            engine: {
              engine: "Docker",
              compose: "Compose",
              compatible: true,
              reachable: true,
            },
            containers: [],
            images: [{ Id: id, RepoTags: ["mongo:7"] }],
            projects: [],
            volumes: [],
            networks: [],
          },
        });
      if (endpoint === "jobs")
        return route.fulfill({
          json: actions.length
            ? [
                {
                  id: "queued",
                  action: "project.apply",
                  target: actions[0].target,
                  status: "failed",
                  error: "Test launch failed",
                },
              ]
            : [],
        });
      if (endpoint === "project")
        return route.fulfill({
          json: {
            source: stack,
            env: "",
            directory: "",
            revision: "saved-after-failure",
            reuse: [
              {
                service: "db",
                containerId: id,
                host: binding.host,
                network: "shared",
                networkId: network,
                clients: ["api"],
              },
            ],
          },
        });
      if (endpoint === "project/check") {
        const request = route.request().postDataJSON();
        checks.push(request);
        if (request.discover)
          return route.fulfill({
            json: {
              clients: ["api", "db"],
              matches: [
                {
                  service: "db",
                  image: "mongo:7",
                  suggested: ["api"],
                  candidates: [
                    { ...candidate, networks: stale ? [] : candidate.networks },
                    {
                      ...candidate,
                      host: "isolated",
                      containerId: "c".repeat(64),
                      networks: null,
                    },
                  ],
                },
              ],
            },
          });
        if (!request.reuse.length)
          return route.fulfill({
            status: 400,
            json: { error: "27017/tcp in use" },
          });
        return route.fulfill({
          json: {
            reuse: request.reuse,
            updated: ["api.DB_URL"],
            images: [{ reference: "nginx:alpine", status: "compatible" }],
            services: [
              { name: "api", image: "nginx:alpine", change: "create" },
            ],
            token: "reviewed",
          },
        });
      }
      if (endpoint === "action") {
        actions.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: { id: "queued" } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(
      `${base}/tests/bespoke-confirmations.html?module=containers&lang=${lang}&theme=${theme}&material=${material}`,
    );
    if (width < 1024) {
      await page.locator(".section-switcher").press("Enter");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: text.projects, exact: true })
        .press("Enter");
    } else await role("tab", text.projects).press("Enter");
    await button(text.composeNew).press("Enter");
    await role("textbox", text.name).fill("my-db-test");
    const policy = role("combobox", text.restartPolicy);
    await expect(policy).toHaveValue("");
    for (const option of ["no", "always", "unless-stopped", "", "on-failure"]) {
      await policy.selectOption(option);
      await expect(policy).toHaveValue(option);
    }
    const retries = role("spinbutton", t("restart.retries"));
    await retries.fill("5");
    await button(text.addPort).click();
    await button(text.addMount).click();
    const geometry = async () => {
      const result = await page.locator(".compose-editor").evaluate((el) => {
        const children = [
          ...el.querySelectorAll("button,input,select,fieldset,summary"),
        ].filter((n) => n.getBoundingClientRect().width);
        return children
          .filter((n) => {
            const r = n.getBoundingClientRect();
            return r.left < -1 || r.right > innerWidth + 1;
          })
          .map((n) => n.tagName + " " + n.textContent.slice(0, 30));
      });
      assert.deepEqual(result, []);
    };
    await geometry();
    const bounds = await page.locator(".compose-services").evaluate((el) =>
      [...el.querySelectorAll("select,button,input")].map((n) => {
        const r = n.getBoundingClientRect();
        return r.top + r.height / 2;
      }),
    );
    assert.ok(
      Math.abs(bounds[0] - bounds[1]) < 2 &&
        Math.abs(bounds[2] - bounds[3]) < 2,
    );
    if (width >= 768) assert.ok(Math.abs(bounds[0] - bounds[2]) < 2);
    if (process.env.COMPOSE_SCREENSHOTS)
      await page.locator(".compose-editor").screenshot({
        path: process.env.COMPOSE_SCREENSHOTS + "/form" + width + ".png",
      });
    await button("YAML").press("Enter");
    const editor = page.locator(".cm-content");
    await expect(editor).toContainText("on-failure:5");
    await editor.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText(
      "x-defaults: &defaults {restart: always}\nservices:\n  app:\n    <<: *defaults\n    image: nginx\n    restart: unless-stopped\n",
    );
    await button(text.composeBuilder).press("Enter");
    await policy.selectOption("");
    await expect(policy).toHaveValue("no");
    await button("YAML").press("Enter");
    await editor.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText(stack);
    await button(text.composeBuilder).press("Enter");
    await expect(retries).toHaveValue("3");
    await button(text.composeCheck).press("Enter");
    const create = role("radio", t("reuse.create"));
    await expect(create).toBeChecked();
    await expect(page.getByText(t("reuse.noNetwork"))).toBeVisible();
    assert.equal(actions.length, 0);
    await button(t("reuse.plan")).click();
    await expect(page.getByText(/27017\/tcp in use/)).toBeVisible();
    const use = role("radio", t("reuse.use", binding));
    await use.focus();
    await use.press("Space");
    await expect(use).toBeFocused();
    const client = role("checkbox", "api");
    await expect(client).toBeChecked();
    await client.uncheck();
    await expect(button(t("reuse.plan"))).toBeDisabled();
    await client.check();
    await geometry();
    if (process.env.COMPOSE_SCREENSHOTS)
      await page.locator(".compose-connections").screenshot({
        path: process.env.COMPOSE_SCREENSHOTS + "/reuse" + width + ".png",
      });
    await button(t("reuse.plan")).press("Enter");
    await expect(
      page.getByText(t("reuse.updated", { keys: "api.DB_URL" })),
    ).toBeVisible();
    await button(t("reuse.change")).press("Enter");
    await expect(use).toBeChecked();
    await button(t("reuse.plan")).press("Enter");
    await expect(button(text.composeLaunch)).toBeEnabled();
    stale = true;
    await role("textbox", text.name).fill("new-db-test");
    await expect(button(text.composeLaunch)).toHaveCount(0);
    await button(text.composeCheck).click();
    await expect(
      page.getByText(t("reuse.stale"), { exact: false }),
    ).toBeVisible();
    await expect(button(t("reuse.plan"))).toBeDisabled();
    await button(t("reuse.clear")).click();
    stale = false;
    await button(text.cancel).click();
    await button(text.composeCheck).click();
    await use.check();
    await button(t("reuse.plan")).click();
    assert.equal(actions.length, 0);
    await button(text.composeLaunch).click();
    await expect.poll(() => actions.length).toBe(1);
    assert.deepEqual(actions[0].reuse, [binding]);
    assert.equal(actions[0].plan, "reviewed");
    assert.equal(actions[0].compose, stack);
    assert.equal(checks[0].discover, true);
    await expect(
      page.getByText("Test launch failed", { exact: true }).first(),
    ).toBeVisible();
    await button(text.composeCheck).click();
    await expect.poll(() => checks.at(-1).revision).toBe("saved-after-failure");
    assert.deepEqual(errors, []);
    console.log(lang, width, theme, material, "passed");
    await page.close();
  }
} finally {
  await browser.close();
}
