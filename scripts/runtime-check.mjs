#!/usr/bin/env node

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对运行中 API 执行并发请求并校验延迟与成功率阈值。
 */

import { performance } from "node:perf_hooks";

/** @param {string | undefined} value @param {string} fallback */
function localUrl(value, fallback) {
  const url = new URL(value ?? fallback);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("运行时检查地址必须是本机 HTTP 根地址");
  }
  return url.origin;
}
const apiUrl = localUrl(process.env["NM_RUNTIME_API_URL"], "http://127.0.0.1:3002");
const webUrl = localUrl(process.env["NM_RUNTIME_WEB_URL"], "http://127.0.0.1:3000");

/**
 * @typedef {Readonly<{
 *   name: string;
 *   url: string;
 *   requests: number;
 *   concurrency: number;
 *   p95Ms: number;
 * }>} RuntimeCheck
 *
 * @typedef {Readonly<{
 *   checks: readonly RuntimeCheck[];
 * }>} RuntimeProfile
 *
 * @typedef {Readonly<{
 *   ok: boolean;
 *   status: number | string;
 *   durationMs: number;
 * }>} RequestResult
 */

/** @type {Readonly<Record<string, RuntimeProfile>>} */
const PROFILES = {
  smoke: {
    checks: [
      {
        name: "api-healthz",
        url: `${apiUrl}/healthz`,
        requests: 12,
        concurrency: 3,
        p95Ms: 1_000
      },
      { name: "web-home", url: webUrl, requests: 8, concurrency: 2, p95Ms: 2_500 }
    ]
  },
  stability: {
    checks: [
      {
        name: "api-healthz",
        url: `${apiUrl}/healthz`,
        requests: 180,
        concurrency: 6,
        p95Ms: 1_000
      },
      { name: "web-home", url: webUrl, requests: 60, concurrency: 3, p95Ms: 3_500 }
    ]
  },
  load: {
    checks: [
      {
        name: "api-healthz",
        url: `${apiUrl}/healthz`,
        requests: 500,
        concurrency: 25,
        p95Ms: 1_000
      },
      { name: "web-home", url: webUrl, requests: 120, concurrency: 6, p95Ms: 4_000 }
    ]
  }
};

/** @returns {string} */
function parseProfile() {
  const index = process.argv.indexOf("--profile");
  const value = index === -1 ? "smoke" : process.argv[index + 1];
  if (value === undefined || !(value in PROFILES)) {
    throw new Error(`Unknown profile "${value ?? ""}". Expected one of: ${Object.keys(PROFILES).join(", ")}`);
  }
  return value;
}

/**
 * @param {readonly number[]} sortedValues
 * @param {number} percent
 * @returns {number}
 */
function percentile(sortedValues, percent) {
  if (sortedValues.length === 0) {
    return 0;
  }
  const index = Math.ceil((percent / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(index, sortedValues.length - 1))] ?? 0;
}

/**
 * @param {RuntimeCheck} check
 * @returns {Promise<RequestResult>}
 */
async function requestOnce(check) {
  const startedAt = performance.now();
  try {
    const response = await fetch(check.url, {
      headers: {
        "user-agent": "narrative-maestro-ci-runtime-check"
      }
    });
    await response.arrayBuffer();
    return {
      ok: response.ok,
      status: response.status,
      durationMs: performance.now() - startedAt
    };
  } catch (error) {
    return {
      ok: false,
      status: error instanceof Error ? error.message : "unknown error",
      durationMs: performance.now() - startedAt
    };
  }
}

/**
 * @param {RuntimeCheck} check
 * @returns {Promise<void>}
 */
async function runCheck(check) {
  let nextIndex = 0;
  /** @type {RequestResult[]} */
  const results = [];

  async function worker() {
    while (nextIndex < check.requests) {
      nextIndex += 1;
      results.push(await requestOnce(check));
    }
  }

  const workers = Array.from({ length: check.concurrency }, () => worker());
  await Promise.all(workers);

  const durations = results.map((result) => result.durationMs).toSorted((left, right) => left - right);
  const failed = results.filter((result) => !result.ok);
  const p50 = percentile(durations, 50);
  const p95 = percentile(durations, 95);
  const max = durations.at(-1) ?? 0;

  console.log(
    [
      `${check.name}: requests=${results.length}`,
      `failed=${failed.length}`,
      `p50=${p50.toFixed(1)}ms`,
      `p95=${p95.toFixed(1)}ms`,
      `max=${max.toFixed(1)}ms`,
      `threshold_p95=${check.p95Ms}ms`
    ].join(" ")
  );

  if (failed.length > 0) {
    const sample = failed
      .slice(0, 3)
      .map((result) => String(result.status))
      .join(", ");
    throw new Error(`${check.name} had ${failed.length} failed requests. Sample: ${sample}`);
  }
  if (p95 > check.p95Ms) {
    throw new Error(`${check.name} p95 ${p95.toFixed(1)}ms exceeded ${check.p95Ms}ms`);
  }
}

const profileName = parseProfile();
const profile = PROFILES[profileName];
if (profile === undefined) {
  throw new Error(`Unknown profile "${profileName}"`);
}

console.log(`Runtime check profile: ${profileName}`);
for (const check of profile.checks) {
  await runCheck(check);
}
