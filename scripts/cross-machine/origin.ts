/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在独立 Linux 本机以真实网页操作发码，限定每个账号的浏览器和配对窗口生命周期。
 */
import { networkInterfaces, userInfo } from "node:os";
import { readFileSync } from "node:fs";
import { digest } from "../native/package.ts";
import { launchOriginBrowser } from "./origin-browser.ts";
import { inventory, owner, guard, verifyLease, type Inventory, type Owner } from "./lab.ts";
import { originCodes } from "./pages.ts";
import { verifyDataset, type Actor, codes } from "./fixture.ts";

export function verifyOriginHost(
  lab: Inventory,
  identity: { instance: string; user: string; addresses: string[]; publicKey: string }
) {
  const key = identity.publicKey.trim().split(/\s+/u).slice(0, 2).join(" ");
  guard(
    identity.instance === lab.linux.instance.replaceAll("-", "") &&
      identity.user === lab.linux.user &&
      identity.addresses.includes(lab.writer) &&
      key.startsWith("ssh-ed25519 ") &&
      digest(key) === lab.hostKey
  );
}

export async function prepareOrigin(
  input: Inventory,
  claim: Owner,
  actor: Actor,
  observed: unknown,
  data: unknown,
  port: number,
  login: { readonly password: string; readonly activation: string }
) {
  const pinned = inventory.parse(input);
  const o = owner.parse(claim);
  guard(process.platform === "linux");
  verifyOriginHost(pinned, {
    instance: readFileSync("/etc/machine-id", "utf8").trim(),
    user: userInfo().username,
    addresses: Object.values(networkInterfaces()).flatMap((rows) =>
      (rows ?? []).filter((x) => !x.internal).map((x) => x.address)
    ),
    publicKey: readFileSync("/etc/ssh/ssh_host_ed25519_key.pub", "utf8")
  });
  guard(pinned.slot === o.slot && pinned.version === o.version && pinned.packages[o.build] === o.sha256);
  verifyLease(o, observed);
  const user = verifyDataset(o, data)[actor];
  guard(port === 13480 && login.password.length >= 15 && /^[A-Za-z0-9_-]{22}$/u.test(login.activation));
  const browser = await launchOriginBrowser();
  try {
    const context = await browser.newContext({ acceptDownloads: false });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const source = "http://localhost:" + String(port);
    const input = codes.parse(await originCodes(page, source, user, login, pinned.writer));
    let taken = false;
    return {
      take(run: string, key: Actor) {
        guard(!taken && run === o.run && key === actor && new URL(page.url()).origin === source);
        taken = true;
        return input;
      },
      async close() {
        try {
          const cancel = page.getByRole("button", { name: "取消配对", exact: true });
          if (await cancel.isVisible()) {
            await cancel.click();
            await cancel.waitFor({ state: "hidden" });
          }
        } finally {
          await browser.close();
        }
      }
    };
  } catch {
    await browser.close();
    throw Error("原站发码未完成");
  }
}
