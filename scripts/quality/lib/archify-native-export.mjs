/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过可信 Archify Viewer 的原生导出链路生成并校验文档 canonical PNG。
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARCHIFY_ROOT, nativePngExpectation, pngDimensions } from "./archify.mjs";

/**
 * @typedef {Readonly<{
 *   send: (
 *     method: string,
 *     params: Readonly<Record<string, unknown>>,
 *     sessionId: string,
 *     timeout: number
 *   ) => Promise<unknown>;
 * }>} CdpClient
 */

/**
 * @typedef {{
 *   cdp: CdpClient;
 *   sessionPromise: Promise<string>;
 *   inspect: (options: Readonly<{
 *     artifactPath: string;
 *     width: number;
 *     height: number;
 *     theme: string;
 *   }>) => Promise<unknown>;
 *   close: () => Promise<void>;
 * }} ChromeBrowser
 */

/** @typedef {new (chromePath: string) => ChromeBrowser} ChromeBrowserConstructor */

/**
 * @typedef {Readonly<{
 *   base64: string;
 *   filename: string;
 *   bytes: number;
 *   format: string;
 *   canonical: string;
 *   viewBoxWidth: number;
 *   viewBoxHeight: number;
 *   expectedWidth: number;
 *   expectedHeight: number;
 * }>} NativeExportReceipt
 */

/**
 * @typedef {Readonly<{
 *   bytes: number;
 *   width: number;
 *   height: number;
 *   scale: number;
 *   filename: string;
 *   canonical: true;
 *   theme: string;
 * }>} NativeExportResult
 */

const NATIVE_PNG_EXPRESSION = `(async function () {
  if (!window.Archify || !Archify.exportMenu || typeof Archify.exportMenu.run !== 'function') {
    throw new Error('Archify native export runtime is unavailable.');
  }
  var svg = document.querySelector('.diagram-container svg');
  if (!svg || !svg.viewBox || !svg.viewBox.baseVal) {
    throw new Error('Archify canonical SVG is unavailable.');
  }

  var capturedBlob = null;
  var capturedFilename = '';
  var alertMessage = '';
  var originalCreateObjectURL = URL.createObjectURL;
  var originalAnchorClick = HTMLAnchorElement.prototype.click;
  var originalAlert = window.alert;

  URL.createObjectURL = function (blob) {
    capturedBlob = blob;
    return originalCreateObjectURL.call(URL, blob);
  };
  HTMLAnchorElement.prototype.click = function () {
    capturedFilename = this.download || '';
  };
  window.alert = function (message) {
    alertMessage = String(message || '');
  };

  try {
    await Archify.exportMenu.run('png');
    var root = document.documentElement;
    var exportError = root.getAttribute('data-last-export-error') || alertMessage;
    if (exportError) throw new Error(exportError);
    if (!capturedBlob || capturedBlob.type !== 'image/png' || capturedBlob.size <= 0) {
      throw new Error('Archify native PNG export returned no non-empty PNG blob.');
    }

    var buffer = await capturedBlob.arrayBuffer();
    var bytes = new Uint8Array(buffer);
    var binary = '';
    for (var offset = 0; offset < bytes.length; offset += 32768) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 32768));
    }

    var vb = svg.viewBox.baseVal;
    var scale = 1;
    for (var candidate = 4; candidate >= 1; candidate -= 1) {
      if (vb.width * candidate * vb.height * candidate <= 16 * 1024 * 1024) {
        scale = candidate;
        break;
      }
    }

    return {
      base64: btoa(binary),
      filename: capturedFilename,
      bytes: capturedBlob.size,
      format: root.getAttribute('data-last-export-format') || '',
      canonical: root.getAttribute('data-last-export-canonical') || '',
      viewBoxWidth: vb.width,
      viewBoxHeight: vb.height,
      expectedWidth: Math.trunc(vb.width * scale),
      expectedHeight: Math.trunc(vb.height * scale)
    };
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    HTMLAnchorElement.prototype.click = originalAnchorClick;
    window.alert = originalAlert;
  }
})()`;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {NativeExportReceipt}
 */
function requireNativeReceipt(value) {
  if (!isRecord(value)) throw new Error("Viewer 原生导出没有返回对象回执。");
  const stringFields = ["base64", "filename", "format", "canonical"];
  const numberFields = ["bytes", "viewBoxWidth", "viewBoxHeight", "expectedWidth", "expectedHeight"];
  if (stringFields.some((field) => typeof value[field] !== "string")) {
    throw new Error(`Viewer 原生导出字符串字段无效：${JSON.stringify(value)}`);
  }
  if (numberFields.some((field) => typeof value[field] !== "number" || !Number.isFinite(value[field]))) {
    throw new Error(`Viewer 原生导出数值字段无效：${JSON.stringify(value)}`);
  }
  return /** @type {NativeExportReceipt} */ (value);
}

/**
 * @param {ChromeBrowser} browser
 * @param {string} sessionId
 * @param {string} expression
 * @returns {Promise<unknown>}
 */
async function evaluate(browser, sessionId, expression) {
  const rawResponse = await browser.cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
    60_000
  );
  if (!isRecord(rawResponse)) throw new Error("Runtime.evaluate 没有返回对象。");
  if (rawResponse["exceptionDetails"]) {
    throw new Error(`Runtime.evaluate 失败：${JSON.stringify(rawResponse["exceptionDetails"])}`);
  }
  const result = rawResponse["result"];
  return isRecord(result) ? result["value"] : undefined;
}

/**
 * @returns {Promise<Readonly<{
 *   ChromeVisualBrowser: ChromeBrowserConstructor;
 *   findChrome: () => string | null;
 * }>>}
 */
async function loadVisualRuntime() {
  const moduleUrl = pathToFileURL(resolve(ARCHIFY_ROOT, "bin/visual-check.mjs")).href;
  /** @type {unknown} */
  const imported = await import(moduleUrl);
  if (
    !isRecord(imported) ||
    typeof imported["ChromeVisualBrowser"] !== "function" ||
    typeof imported["findChrome"] !== "function"
  ) {
    throw new Error("Archify visual-check runtime 缺少 ChromeVisualBrowser/findChrome 导出。");
  }
  return {
    ChromeVisualBrowser: /** @type {ChromeBrowserConstructor} */ (imported["ChromeVisualBrowser"]),
    findChrome: /** @type {() => string | null} */ (imported["findChrome"])
  };
}

/**
 * @param {Readonly<{artifactPath: string; outputPath: string; theme?: string}>} options
 * @returns {Promise<NativeExportResult>}
 */
export async function exportNativePng({ artifactPath, outputPath, theme = "light" }) {
  const { ChromeVisualBrowser, findChrome } = await loadVisualRuntime();
  const chrome = findChrome();
  if (!chrome) throw new Error("未找到 Chrome/Chromium，无法执行 Viewer 原生 PNG 导出。");

  const browser = new ChromeVisualBrowser(chrome);
  try {
    await browser.inspect({ artifactPath, width: 1440, height: 900, theme });
    const sessionId = await browser.sessionPromise;
    const receipt = requireNativeReceipt(await evaluate(browser, sessionId, NATIVE_PNG_EXPRESSION));
    if (receipt.format !== "png" || receipt.canonical !== "true") {
      throw new Error(`Viewer 原生导出回执无效：${JSON.stringify(receipt)}`);
    }

    const bytes = Buffer.from(receipt.base64, "base64");
    if (bytes.length !== receipt.bytes) {
      throw new Error(`原生 PNG 字节数与回执不一致：文件 ${bytes.length}，回执 ${receipt.bytes}。`);
    }
    const actual = pngDimensions(bytes);
    const expected = nativePngExpectation(
      `<svg viewBox="0 0 ${receipt.viewBoxWidth} ${receipt.viewBoxHeight}"></svg>`
    );
    if (
      actual.width !== receipt.expectedWidth ||
      actual.height !== receipt.expectedHeight ||
      actual.width !== expected.width ||
      actual.height !== expected.height
    ) {
      throw new Error(
        `原生 PNG 尺寸不一致：实际 ${actual.width}x${actual.height}，` +
          `页面 ${receipt.expectedWidth}x${receipt.expectedHeight}，` +
          `契约 ${expected.width}x${expected.height}。`
      );
    }
    if (!receipt.filename.endsWith(".png")) {
      throw new Error(`Viewer 原生下载文件名不是 PNG：${JSON.stringify(receipt.filename)}`);
    }

    writeFileSync(outputPath, bytes);
    return {
      bytes: bytes.length,
      width: actual.width,
      height: actual.height,
      scale: expected.scale,
      filename: receipt.filename,
      canonical: true,
      theme
    };
  } finally {
    await browser.close();
  }
}
