/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在 P01 独立安装中复用设备配对和系统浏览器验证，不索取作品授权。
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { authenticate } from "../../native/auth.ts";
import { directory, fileHash, inspect, readRegistration, verifyFiles } from "../../native/files.ts";
import { client, setup } from "../../native/package.ts";
import { endpoint } from "../../../packages/core/src/pairing/endpoint.ts";
import { verifyDesktop } from "./browser.ts";
import { paired } from "./channel.ts";

declare const __P01_SETUP__: string;
declare const __P01_CLIENT__: string;
declare const __P01_HOST__: string;

async function readCode(signal: AbortSignal): Promise<string> {
  const input = process.stdin;
  const cancel = () => input.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  let value = "";
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || value.length + chunk.length > 12) throw Error();
      value += chunk.toString("latin1");
      chunk.fill(0);
    }
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function run(): Promise<number> {
  if (process.platform !== "win32" || !process.env["LOCALAPPDATA"]) return 10;
  const root = join(directory(process.env["LOCALAPPDATA"]), "Narrative Maestro P01");
  const source = directory(dirname(process.execPath));
  const installer = join(source, setup);
  if (!inspect(root)) {
    if (fileHash(installer) !== __P01_SETUP__) return 10;
    execFileSync(installer, [], {
      cwd: source,
      windowsHide: true,
      timeout: 45000,
      input: ["1", root, "4", "", "YES", ""].join("\n"),
      stdio: ["pipe", "ignore", "ignore"]
    });
  }
  const row = readRegistration(root);
  if (row?.entry.assistant !== "external_agent" || row.package.files[client] !== __P01_CLIENT__) return 10;
  verifyFiles(dirname(row.path), row.package);
  const address = endpoint.parse({ host: __P01_HOST__, port: 43627 });
  if (row.entry.target && (row.entry.target.kind !== "ssh" || row.entry.target.host !== address.host))
    return 10;
  if (process.argv[2] === "install") return 0;
  if (process.argv[2] !== "test") return 10;
  if (await authenticate(row, AbortSignal.timeout(100000), false, { address, readCode })) return 11;
  try {
    await verifyDesktop(paired(root));
    return 0;
  } catch {
    return 12;
  }
}
process.exitCode = await run().catch(() => 10);
