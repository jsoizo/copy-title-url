import { afterEach, expect, test, vi } from "vitest";
import { extractTitle, writeClipboard } from "../lib/page";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("extractTitle は空白だけの要素と不正なセレクタを飛ばし、次のセレクタを試す", () => {
  const elements: Record<string, { textContent: string }> = {
    ".empty": { textContent: "  \n" },
    ".fullwidth": { textContent: "\u3000" },
    h1: { textContent: " Title " },
  };
  const querySelector = (selector: string) => {
    if (selector === "a[=") throw new SyntaxError("invalid selector");
    return elements[selector] ?? null;
  };
  vi.stubGlobal("document", { title: "Doc", querySelector });
  expect(extractTitle(["a[=", ".missing", ".empty", "h1"])).toEqual({ element: " Title ", document: "Doc" });
  expect(extractTitle([".fullwidth", "h1"])).toEqual({ element: "\u3000", document: "Doc" });
  expect(extractTitle([".missing"])).toEqual({ element: null, document: "Doc" });
});

function clipboardFallback({ intercepted = false, throws = false } = {}) {
  const window = new EventTarget();
  let clipboard = "unchanged";
  const dispatchCopy = () => {
    const event = Object.assign(new Event("copy", { cancelable: true }), {
      clipboardData: {
        setData(_type: string, value: string) {
          clipboard = value;
        },
      },
    });
    window.dispatchEvent(event);
    return event;
  };
  const execCommand = vi.fn(() => {
    if (throws) throw new Error("copy unavailable");
    clipboard = "site copy listener replaced text";
    if (!intercepted) dispatchCopy();
    return true;
  });
  vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("denied")) } });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", { execCommand });
  return { execCommand, dispatchCopy, readClipboard: () => clipboard };
}

test("writeClipboard は Clipboard API で指定したテキストを書き込む", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await expect(writeClipboard("text")).resolves.toBe(true);
  expect(writeText).toHaveBeenCalledWith("text");
});

test("writeClipboard の再試行ではページの copy ハンドラに上書きされない", async () => {
  const fallback = clipboardFallback();
  await expect(writeClipboard("text")).resolves.toBe(true);
  expect(fallback.execCommand).toHaveBeenCalledWith("copy");
  expect(fallback.readClipboard()).toBe("text");
  expect(fallback.dispatchCopy().defaultPrevented).toBe(false);
});

test("writeClipboard は copy イベントを横取りされたら失敗を返す", async () => {
  clipboardFallback({ intercepted: true });
  await expect(writeClipboard("text")).resolves.toBe(false);
});

test("writeClipboard は再試行中に例外が出ても後のコピーを妨げない", async () => {
  const fallback = clipboardFallback({ throws: true });
  await expect(writeClipboard("text")).rejects.toThrow("copy unavailable");
  expect(fallback.dispatchCopy().defaultPrevented).toBe(false);
  expect(fallback.readClipboard()).toBe("unchanged");
});
