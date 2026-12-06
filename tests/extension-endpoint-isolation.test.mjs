import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";

const panel = "http://localhost:15001";
const first = "http://localhost:15002/v1";
const second = "http://127.0.0.1:15003/v1";
const bundle = path.resolve(process.env.PANELSHIFT_TEST_BUNDLE || "extension-dist");

const gate = () => Promise.withResolvers();

async function fixture(t, { heldModels, heldPermission, heldTranslation, heldStorage } = {}) {
  // Real side-panel bundle in Chromium; no real Chrome grants, image reads,
  // OCR model or API calls. Every URL is intercepted before network access.
  const browser = await chromium.launch({
    ...(process.env.PANELSHIFT_TEST_CHROMIUM && {
      executablePath: process.env.PANELSHIFT_TEST_CHROMIUM,
    }),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2600);
  const calls = [];
  const modelsArrived = gate();
  const permissionArrived = gate();
  const translationArrived = gate();
  const oldTranslationAborted = gate();
  page.on("requestfailed", (request) => {
    if (request.url() === first + "/chat/completions") oldTranslationAborted.resolve(request.failure()?.errorText);
  });
  const modelsSent = gate();
  await page.exposeFunction("testStorage", () => heldStorage?.promise);
  await page.exposeFunction("testPermission", async () => {
    if (heldPermission && await page.evaluate(() => window.holdTestPermission)) {
      permissionArrived.resolve();
      return heldPermission.promise;
    }
    return true;
  });
  await page.addInitScript(({ first }) => {
    if (window !== window.top) return;
    const listeners = new Set();
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADElEQVQI12Ng+M/wHwAEAQH/4FfmAAAAAElFTkSuQmCC";
    window.chrome = {
      storage: { local: {
        get: async () => {
          await window.testStorage();
          return { panelshiftApiSettings: { baseUrl: first, apiKey: "synthetic-old", model: "" } };
        },
        set: async (value) => { window.savedTestSettings = value.panelshiftApiSettings; },
      } },
      runtime: {
        onMessage: {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
        sendMessage: async () => ({ ok: true, dataUrl, byteLength: 84 }),
      },
      tabs: {
        onActivated: { addListener() {}, removeListener() {} },
        query: async () => [{ id: 1 }],
        sendMessage: async () => ({ ok: true, pageInstanceId: "test-page" }),
      },
      permissions: { request: () => window.testPermission() },
    };
    window.selectTestImage = () => {
      for (const listener of listeners) listener({
        type: "PANELSHIFT_IMAGE_SELECTED",
        selection: {
          pageInstanceId: "test-page", imageId: "test-image", mediaRevision: 1,
          url: dataUrl, alt: "Fixture image", hostname: "localhost",
          naturalWidth: 200, naturalHeight: 200, displayWidth: 200, displayHeight: 200,
        },
      }, { tab: { id: 1 } });
    };
  }, { first });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    switch (url.origin) {
      case panel:
        if (url.pathname === "/ocr-sandbox.html") {
          await route.fulfill({ contentType: "text/html", body: `<script>
            window.addEventListener("message", ({data}) => {
              if (data.type === "PING") parent.postMessage({channel:"panelshift-ocr",type:"READY"}, "*");
              if (data.type === "RUN") parent.postMessage({
                channel:"panelshift-ocr",type:"RESULT",requestId:data.requestId,
                items:[{poly:[[10,10],[140,10],[140,45],[10,45]],text:"Synthetic OCR text",score:0.98}],
              }, "*");
            });
          </script>` });
          return;
        }
        try {
          const contentType = url.pathname.endsWith(".js") ? "text/javascript"
            : url.pathname.endsWith(".html") ? "text/html" : undefined;
          await route.fulfill({ body: await readFile(path.join(bundle, url.pathname)), contentType });
        } catch {
          await route.fulfill({ status: 404 });
        }
        return;
      case new URL(first).origin:
      case new URL(second).origin: {
        const headers = {
          "access-control-allow-origin": panel,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
        };
        if (request.method() === "OPTIONS") {
          await route.fulfill({ status: 204, headers });
          return;
        }
        calls.push({ url: url.href, key: request.headers().authorization, body: request.postData() });
        const old = url.origin === new URL(first).origin;
        if (url.pathname.endsWith("/models")) {
          if (old && heldModels) {
            modelsArrived.resolve();
            await heldModels.promise;
          }
          await route.fulfill({ headers, json: { data: [{ id: old ? "old-model" : "new-model" }] } }).catch(() => {});
          if (old) modelsSent.resolve();
        } else {
          if (old && heldTranslation) {
            translationArrived.resolve();
            await heldTranslation.promise;
          }
          await route.fulfill({ headers, json: {
            choices: [{ message: { content: JSON.stringify([{ translation: old ? "舊譯文" : "新譯文" }]) } }],
          } }).catch(() => {});
        }
        return;
      }
      default:
        await route.abort();
    }
  });
  await page.goto(panel + "/sidepanel.html");
  await page.getByRole("main").getByRole("button", { name: "選取頁面圖片", exact: true }).click();
  await page.getByText("請在網頁上點選圖片").waitFor();
  await page.evaluate(() => window.selectTestImage());
  await page.getByLabel("翻譯引擎").selectOption("openai");
  const base = page.getByLabel("Base URL", { exact: true });
  const key = page.getByLabel("API Key（本機服務可留白）");
  const model = page.getByLabel("Model", { exact: true });
  const models = () => page.getByRole("button", { name: "測試連線並載入模型" }).click();
  const translate = () => page.getByRole("button", { name: /辨識並翻譯/ }).click();
  if (!heldStorage) {
    await page.waitForFunction(() => document.querySelector('input[type="password"]')?.value === "synthetic-old");
  }
  return { page, base, key, model, models, translate, calls, modelsArrived, modelsSent, permissionArrived, translationArrived, oldTranslationAborted };
}

test("API controls wait for a delayed saved-settings read", { timeout: 12000 }, async (t) => {
  const heldStorage = gate();
  const { page, base, key, models, calls } = await fixture(t, { heldStorage });
  t.after(() => heldStorage.resolve());
  assert.equal(await base.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "測試連線並載入模型" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: /辨識並翻譯/ }).isDisabled(), true);
  heldStorage.resolve();
  await base.fill(second);
  await models();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.equal(await key.inputValue(), "");
  assert.deepEqual(calls, [{ url: second + "/models", key: undefined, body: null }]);
});

test("endpoint change never sends or persists the old key under the new URL", { timeout: 12000 }, async (t) => {
  const { page, base, key, model, models, calls } = await fixture(t);
  await base.fill(first + "/");
  assert.equal(await key.inputValue(), "synthetic-old");
  await base.fill(second);
  await models();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.deepEqual(calls, [{ url: second + "/models", key: undefined, body: null }]);
  assert.equal(await key.inputValue(), "");
  assert.equal(await model.inputValue(), "new-model");
  await page.getByRole("button", { name: "儲存設定" }).click();
  assert.deepEqual(await page.evaluate(() => window.savedTestSettings), {
    baseUrl: second, apiKey: "", model: "new-model",
  });
  if (process.env.PANELSHIFT_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.PANELSHIFT_TEST_SCREENSHOT });
  }
});

test("a different path on the same origin is a different API endpoint", { timeout: 12000 }, async (t) => {
  const { page, base, key, model, models, calls } = await fixture(t);
  await model.fill("old-model");
  await base.fill(first + "/another-tenant");
  await models();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.deepEqual(calls, [{ url: first + "/another-tenant/models", key: undefined, body: null }]);
  assert.equal(await key.inputValue(), "");
});

test("old Models response cannot refill suggestions or status", { timeout: 12000 }, async (t) => {
  const heldModels = gate();
  const { page, base, model, models, modelsArrived, modelsSent } = await fixture(t, { heldModels });
  t.after(() => heldModels.resolve());
  await models();
  await modelsArrived.promise;
  await base.fill(second);
  await model.fill("manual-new");
  heldModels.resolve();
  await modelsSent.promise;
  await models();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.equal(await model.inputValue(), "manual-new");
  assert.deepEqual(await page.locator("datalist option").evaluateAll((items) => items.map((item) => item.value)), ["new-model"]);
});

test("changing endpoint during a pending translation grant prevents the old POST", { timeout: 12000 }, async (t) => {
  const heldPermission = gate();
  const { page, base, key, model, translate, calls, permissionArrived } = await fixture(t, { heldPermission });
  t.after(() => heldPermission.resolve(false));
  await model.fill("old-model");
  await page.evaluate(() => { window.holdTestPermission = true; });
  await translate();
  await permissionArrived.promise;
  await page.getByText("正在翻譯辨識文字").waitFor();
  await base.fill(second);
  await page.evaluate(() => { window.holdTestPermission = false; });
  await key.fill("synthetic-new");
  await model.fill("new-model");
  heldPermission.resolve(true);
  await translate();
  await page.getByLabel("繁體中文").waitFor();
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "新譯文");
  assert.deepEqual(calls.map(({ url, key }) => ({ url, key })), [{
    url: second + "/chat/completions", key: "Bearer synthetic-new",
  }]);
  assert.match(calls[0].body, /Synthetic OCR text/);
});

test("an already-sent translation cannot replace output after endpoint switch", { timeout: 12000 }, async (t) => {
  const heldTranslation = gate();
  const { page, base, key, model, translate, calls, translationArrived, oldTranslationAborted } = await fixture(t, { heldTranslation });
  t.after(() => heldTranslation.resolve());
  await model.fill("old-model");
  await translate();
  await translationArrived.promise;
  await base.fill(second);
  await key.fill("synthetic-new");
  await model.fill("new-model");
  await translate();
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "新譯文");
  heldTranslation.resolve();
  assert.match(await oldTranslationAborted.promise, /aborted/i);
  assert.equal(await page.getByLabel("繁體中文").inputValue(), "新譯文");
  assert.deepEqual(calls.map(({ url, key }) => ({ url, key })), [
    { url: first + "/chat/completions", key: "Bearer synthetic-old" },
    { url: second + "/chat/completions", key: "Bearer synthetic-new" },
  ]);
});

test("typing a model during a still-current Models request wins", { timeout: 12000 }, async (t) => {
  const heldModels = gate();
  const { page, model, models, modelsArrived } = await fixture(t, { heldModels });
  t.after(() => heldModels.resolve());
  await models();
  await modelsArrived.promise;
  await model.fill("manual-model");
  heldModels.resolve();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.equal(await model.inputValue(), "manual-model");
  assert.deepEqual(await page.locator("datalist option").evaluateAll((items) => items.map((item) => item.value)), ["old-model"]);
});

test("a retired Models permission grant does not send its old request", { timeout: 12000 }, async (t) => {
  const heldPermission = gate();
  const { page, base, models, calls, permissionArrived } = await fixture(t, { heldPermission });
  t.after(() => heldPermission.resolve(false));
  await page.evaluate(() => { window.holdTestPermission = true; });
  await models();
  await permissionArrived.promise;
  await base.fill(second);
  await page.evaluate(() => { window.holdTestPermission = false; });
  heldPermission.resolve(true);
  await models();
  await page.getByText("連線成功", { exact: true }).waitFor();
  assert.deepEqual(calls, [{ url: second + "/models", key: undefined, body: null }]);
});
