/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Windows 测试桌面仅按写作机验证时刻签发本轮客户端证书，不落盘私钥。
 */
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { guard, verifierTime } from "./lab.ts";
import { publicCert } from "./live-link.ts";
import { actors, type Actor } from "./fixture.ts";

export function clientIdentity(actor: Actor, sample: string) {
  guard(actors.includes(actor));
  const verifier = verifierTime(sample);
  const cmd = `$ErrorActionPreference='Stop'
$rsa=[System.Security.Cryptography.RSACng]::new(2048)
$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=nm-test-client-${actor}',$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$now=[DateTimeOffset]::FromUnixTimeMilliseconds(${verifier})
$c=$req.CreateSelfSigned($now.AddMinutes(-1),$now.AddHours(1))
[Console]::WriteLine([Convert]::ToBase64String($c.RawData))
[Console]::WriteLine([Convert]::ToBase64String($c.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'')))
$c.Dispose()
$rsa.Dispose()`;
  const result = spawnSync(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", cmd],
    { timeout: 20000, windowsHide: true, encoding: "utf8" }
  );
  guard(result.status === 0);
  const [pub, pfx, ...rest] = result.stdout.trim().split(/\r?\n/u);
  guard(pub && pfx && !rest.length);
  const cert = publicCert.parse(new X509Certificate(Buffer.from(pub, "base64")).toString().trim());
  const bundle = Buffer.from(pfx, "base64");
  createSecureContext({ pfx: bundle, passphrase: "" });
  return { cert, bundle };
}
