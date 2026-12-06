import assert from "node:assert/strict";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";
import { COPIER_API_KEY } from "../lib/messages.ts";

const policyFixtureUrl = "https://github.com/example/project/clipboard-policy";
const live = process.argv.includes("--github");
const cases = live
  ? [
      { path: "microsoft/TypeScript/issues/1", label: "Suggestion: 'protected' modifier #1" },
      { path: "cli/cli/pull/9000", label: "proof of concept for flag-level disable auth check #9000" },
      {
        path: "cli/cli/pull/9000/files?diff=split",
        canonicalPath: "cli/cli/pull/9000",
        label: "proof of concept for flag-level disable auth check #9000",
        markdown: true,
      },
      {
        path: "community/community/discussions/12",
        canonicalPath: "orgs/community/discussions/12",
        label: "Feature Request: Blockquote Button #12",
      },
    ]
  : [
      {
        path: "example/project/issues/1",
        html: '<title>Document title</title><h1><span class="markdown-title">Issue heading</span></h1>',
        label: "Issue heading #1",
      },
      {
        path: "example/project/pull/2",
        html: `<title>A different document title</title>
          <div data-telemetry-action="pull_requests.header.region">
            <h1><span data-component="Text">PR heading</span><span class="sr-only"> - #2</span></h1>
          </div>`,
        label: "PR heading #2",
        markdown: true,
      },
      {
        path: "example/project/pull/2/files?diff=split",
        html: `<title>Review changes by author · Pull Request #2 · example/project · GitHub</title>`,
        label: "Review changes #2",
        fallback: true,
        canonicalPath: "example/project/pull/2",
        markdown: true,
      },
    ];

const browser = await puppeteer.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
  enableExtensions: true,
  pipe: true,
});
try {
  const extension = await browser.installExtension(resolve(".output/chrome-mv3"));
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const session = await page.createCDPSession();
  if (!live) {
    await page.setRequestInterception(true);
    page.on("request", request => {
      if (request.url() === policyFixtureUrl) {
        void request.respond({
          contentType: "text/html",
          headers: { "Permissions-Policy": "clipboard-write=()" },
          body: `<input value="example text">
            <script>
              document.addEventListener("copy", event => {
                event.clipboardData.setData("text/plain", "Copied by the page");
                event.preventDefault();
              }, true);
            </script>`,
        });
        return;
      }
      const fixture = cases.find(item => request.url() === `https://github.com/${item.path}`);
      if (fixture) void request.respond({ contentType: "text/html; charset=utf-8", body: fixture.html });
      else void request.abort();
    });
  }
  const reader = await browser.newPage();
  const readerOrigin = "https://clipboard.test";
  await reader.setRequestInterception(true);
  reader.on("request", request => {
    void request.respond({ contentType: "text/html", body: "<title>Clipboard reader</title>" });
  });
  await reader.goto(readerOrigin);
  await browser.setPermission(readerOrigin, { permission: { name: "clipboard-read" }, state: "granted" });
  for (const item of cases) {
    await reader.bringToFront();
    await reader.evaluate(() => navigator.clipboard.writeText("before copy"));
    const url = `https://github.com/${item.path}`;
    const response = await page.goto(url, { waitUntil: "domcontentloaded" });
    assert.equal(response.status(), 200, url);
    if (live) await page.waitForSelector("h1");
    await page.bringToFront();
    const popup = await openPopup(browser, extension, page);
    const { button, expectedToast } = await popup.evaluate((markdown, fallback) => ({
      button: chrome.i18n.getMessage(markdown ? "menuCopyMarkdown" : "menuCopyPlain"),
      expectedToast: chrome.i18n.getMessage(fallback ? "toastCopiedWithFallback" : "toastCopied"),
    }), !!item.markdown, !!item.fallback);
    await popup.locator(`::-p-text(${button})`).click();
    await page.waitForSelector("#copy-title-url-toast");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#copy-title-url-toast" });
    const { node } = await session.send("DOM.describeNode", { nodeId, depth: -1, pierce: true });
    const status = node.shadowRoots[0].children.find(child => child.attributes?.includes("status"));
    assert.equal(status?.children[0]?.nodeValue, expectedToast, url);
    const canonical = `https://github.com/${item.canonicalPath ?? item.path}`;
    const expected = item.markdown ? `[${item.label}](${canonical})` : `${item.label}\n${canonical}`;
    await reader.bringToFront();
    assert.equal(await reader.evaluate(() => navigator.clipboard.readText()), expected, url);
    console.log(`PASS ${url} (${button}, ${expectedToast})`);
  }
  if (!live) {
    await checkRestrictedPage(browser, extension, page, reader);
    await checkInjectedClipboard(browser, extension, page, reader);
  }
} finally {
  await browser.close();
}

async function openPopup(browser, extension, page) {
  await extension.triggerAction(page);
  const popupUrl = `chrome-extension://${extension.id}/popup.html`;
  const target = await browser.waitForTarget(target => target.url() === popupUrl, { timeout: 10000 });
  return target.asPage();
}

async function checkRestrictedPage(browser, extension, page, reader) {
  await reader.evaluate(() => navigator.clipboard.writeText("before restricted page"));
  await page.goto("chrome://version");
  await page.bringToFront();
  const popup = await openPopup(browser, extension, page);
  const message = await popup.evaluate(() => chrome.i18n.getMessage("popupFailed"));
  await popup.click("button");
  const alert = await popup.waitForSelector('[role="alert"]');
  assert.equal(await alert.evaluate(element => element.textContent), message);
  await reader.bringToFront();
  assert.equal(await reader.evaluate(() => navigator.clipboard.readText()), "before restricted page");
  console.log("PASS restricted page shows an error and preserves the clipboard");
}

async function checkInjectedClipboard(browser, extension, page, reader) {
  await page.bringToFront();
  await page.goto(policyFixtureUrl);
  const popup = await openPopup(browser, extension, page);
  await popup.evaluate(() => window.close());
  await page.click("input");
  await page.$eval("input", input => input.setSelectionRange(2, 7, "backward"));
  const [worker] = await extension.workers();
  const expected = "Copied by the extension";
  const copied = await worker.evaluate(async (key, text) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const target = { tabId: tab.id };
    await chrome.scripting.executeScript({ target, files: ["/copier.js"] });
    const [injection] = await chrome.scripting.executeScript({
      target,
      func: (key, text) => globalThis[key].copy(text, { kind: "success", messageKey: "toastCopied" }),
      args: [key, text],
    });
    return injection.result;
  }, COPIER_API_KEY, expected);
  assert.equal(copied, true);
  const selection = await page.$eval("input", input => [
    input === document.activeElement, input.selectionStart, input.selectionEnd, input.selectionDirection,
  ]);
  assert.deepEqual(selection, [true, 2, 7, "backward"]);
  await reader.bringToFront();
  assert.equal(await reader.evaluate(() => navigator.clipboard.readText()), expected);
  console.log("PASS injected copier on a page with a copy listener and clipboard-write disabled");
}
