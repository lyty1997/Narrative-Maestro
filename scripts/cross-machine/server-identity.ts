/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 Windows 验证端的 UTC 样本签发隔离批次的短期服务端证书，私钥只经匿名管道传递。
 */
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { guard, verifierTime } from "./lab.ts";
import { publicCert, trial } from "./live-link.ts";

// 164 预装的 cryptography 支持显式起止时间。隔离解释器不导入用户包或工作目录。
const issue = `
import datetime as dt, ipaddress, sys
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as enc
from cryptography.hazmat.primitives.asymmetric import rsa
key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "nm-" + sys.argv[1])])
when = dt.datetime.fromtimestamp(int(sys.argv[3]) // 1000, dt.timezone.utc)
leaf = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(when - dt.timedelta(minutes=1)).not_valid_after(when + dt.timedelta(hours=1))
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(sys.argv[2]))]),False)
        .sign(key, hashes.SHA256()))
sys.stdout.buffer.write(key.private_bytes(enc.Encoding.PEM, enc.PrivateFormat.PKCS8, enc.NoEncryption()))
sys.stdout.buffer.write(leaf.public_bytes(enc.Encoding.PEM))
`;
export function serverIdentity(run: string, writer: string, verifier: string): { cert: string; key: string } {
  verifierTime(verifier);
  const out = spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", issue, trial.parse(run), z.ipv4().parse(writer), verifier],
    { encoding: "utf8", timeout: 15000, maxBuffer: 16384 }
  );
  guard(out.status === 0);
  const idx = out.stdout.indexOf("-----BEGIN CERTIFICATE-----");
  guard(idx > 0);
  return { cert: publicCert.parse(out.stdout.slice(idx).trim()), key: out.stdout.slice(0, idx) };
}
