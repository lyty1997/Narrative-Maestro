/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理员预设和准备向导共同使用的 OpenSSH 专用账号限制。
 */

import { CLI_GATE, SshPublicKeySchema } from "@narrative-maestro/shared";

export const keysFile = "/etc/narrative-maestro/authorized_keys";
export const account = "nm-writer";
export const sessionRestrictions = [
  "AuthenticationMethods publickey",
  "PubkeyAuthentication yes",
  "PubkeyAcceptedAlgorithms ssh-ed25519",
  "PasswordAuthentication no",
  "KbdInteractiveAuthentication no",
  "ExposeAuthInfo yes",
  "AuthorizedKeysFile " + keysFile,
  "AuthorizedKeysCommand none",
  "ForceCommand " + CLI_GATE,
  "PermitTTY no",
  "PermitTunnel no",
  "PermitUserRC no",
  "DisableForwarding yes",
  "AllowTcpForwarding no",
  "AllowStreamLocalForwarding no",
  "AllowAgentForwarding no",
  "X11Forwarding no",
  "PermitOpen none",
  "PermitListen none",
  "MaxSessions 1",
  "ClientAliveInterval 5",
  "ClientAliveCountMax 2"
] as const;
export const matchWriter = [
  "Match User " + account,
  ...sessionRestrictions.map((option) => "    " + option),
  "Match all",
  ""
].join("\n");
export function authorizedKey(key: string): string {
  return 'restrict,command="' + CLI_GATE + '" ' + SshPublicKeySchema.parse(key) + "\n";
}
