/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：构造仅含临时测试公钥和虚构名称的双端申请，供严格导入和受限连接共用。
 */

import { assistants } from "../../packages/core/src/pairing/endpoint.ts";
import { generateKeyPairSync } from "node:crypto";
import { createUuidV7, type SshDevice } from "@narrative-maestro/shared";
import {
  deviceAnswer,
  deviceRequest,
  sshFingerprint,
  entriesFor
} from "../../packages/core/src/services/cli-device.ts";
export function ephemeral() {
  const raw = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  return (
    "ssh-ed25519 " +
    Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]).toString("base64")
  );
}
export function sampleDevice(hello_public_key?: string, shared = false) {
  const request_id = createUuidV7();
  const entry_id = createUuidV7();
  const request = deviceRequest(
    JSON.stringify({
      v: 2,
      request_id,
      device_name: "临时电脑",
      ssh_public_key: ephemeral(),
      entries: shared
        ? assistants.map((assistant) => ({
            assistant,
            entry_id: assistant === "antigravity" ? entry_id : createUuidV7()
          }))
        : [{ entry_id, assistant: "antigravity" }],
      hello_public_key
    })
  );
  const answer = deviceAnswer(
    JSON.stringify({
      v: 2,
      request_id,
      request_sha256: request.sha256,
      device_id: createUuidV7(),
      writer_name: "试验书房",
      host: "127.0.0.1",
      port: 23456,
      host_key: ephemeral(),
      account: "nm-writer"
    }),
    request
  );
  const device: SshDevice = {
    deviceId: answer.data.device_id,
    fingerprint: sshFingerprint(request.data.ssh_public_key),
    entries: entriesFor(request.data),
    enrollment: { request: request.raw, answer: answer.raw }
  };
  const fields = { v: 2, request_id, request_sha256: request.sha256, answer_sha256: answer.sha256 };
  return {
    device,
    request,
    answer,
    entry_id,
    test: { ...fields, op: "device.test" },
    activate: { ...fields, op: "device.activate" }
  };
}
