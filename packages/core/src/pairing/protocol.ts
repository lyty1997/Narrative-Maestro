/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用 OPAQUE 建立一次性配对会话，通过方向分离的标准 JWE 传输设备申请和答复。
 */

import { hkdfSync, randomInt } from "node:crypto";
import { client, server, ready } from "@serenity-kit/opaque";
import { CompactEncrypt, compactDecrypt } from "jose";
import { z } from "zod";
import type { Channel } from "./channel.ts";
import { deviceRequest, deviceAnswer, type Transfer } from "../services/cli-device.ts";
import type { DeviceRequest, DeviceAnswer } from "@narrative-maestro/shared";

const userIdentifier = "narrative-maestro/device-pairing/v1";
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const opaqueField = z.string().min(1).max(4096);
const start = z.strictObject({ startLoginRequest: opaqueField });
const challenge = z.strictObject({ loginResponse: opaqueField });
const finish = z.strictObject({ finishLoginRequest: opaqueField, request: z.string().max(60000) });
const response = z.strictObject({ answer: z.string().max(60000) });
export interface RegistrationRecord {
  serverSetup: string;
  registrationRecord: string;
}
export function normalizeCode(value: string): string {
  const code = value
    .trim()
    .toUpperCase()
    .replace(/^(.{4})[ -]/u, "$1");
  if (code.length !== 8 || !/^[A-HJ-NP-Z2-9]{8}$/u.test(code)) throw new Error("设备码格式不符");
  return code;
}
export async function issueCode(): Promise<{ code: string; record: RegistrationRecord }> {
  await ready;
  const password = Array.from({ length: 8 }, () => alphabet.charAt(randomInt(alphabet.length))).join("");
  const serverSetup = server.createSetup();
  const { registrationRequest, clientRegistrationState } = client.startRegistration({ password });
  const { registrationResponse } = server.createRegistrationResponse({
    serverSetup,
    userIdentifier,
    registrationRequest
  });
  const { registrationRecord } = client.finishRegistration({
    password,
    clientRegistrationState,
    registrationResponse
  });
  return {
    code: password.slice(0, 4) + "-" + password.slice(4),
    record: { serverSetup, registrationRecord }
  };
}

function key(session: string, direction: "request" | "answer"): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", session, userIdentifier, direction, 32));
}
async function seal(raw: string, k: Uint8Array): Promise<string> {
  return new CompactEncrypt(Buffer.from(raw)).setProtectedHeader({ alg: "dir", enc: "A256GCM" }).encrypt(k);
}
async function open(message: string, k: Uint8Array): Promise<Buffer> {
  const { plaintext } = await compactDecrypt(message, k, {
    keyManagementAlgorithms: ["dir"],
    contentEncryptionAlgorithms: ["A256GCM"]
  });
  return Buffer.from(plaintext);
}

export async function requestDevice(
  channel: Channel,
  code: string,
  create: () => Transfer<DeviceRequest>
): Promise<Transfer<DeviceAnswer>> {
  await ready;
  const password = normalizeCode(code);
  const { clientLoginState, startLoginRequest } = client.startLogin({ password });
  await channel.send({ startLoginRequest });
  const { loginResponse } = await channel.read(challenge);
  const login = client.finishLogin({ clientLoginState, loginResponse, password });
  if (!login) throw new Error("无法核验设备码");
  // 仅在确认对端掌握验证码后，才创建本机专用凭据。
  const request = create();
  await channel.send({
    finishLoginRequest: login.finishLoginRequest,
    request: await seal(request.raw, key(login.sessionKey, "request"))
  });
  const { answer } = await channel.read(response);
  return deviceAnswer(await open(answer, key(login.sessionKey, "answer")), request);
}

export async function acceptDevice(
  channel: Channel,
  record: RegistrationRecord,
  register: (request: Transfer<DeviceRequest>) => Promise<Transfer<DeviceAnswer>>
): Promise<void> {
  await ready;
  const { startLoginRequest } = await channel.read(start);
  const { serverLoginState, loginResponse } = server.startLogin({
    ...record,
    userIdentifier,
    startLoginRequest
  });
  await channel.send({ loginResponse });
  const { finishLoginRequest, request } = await channel.read(finish);
  const { sessionKey } = server.finishLogin({ serverLoginState, finishLoginRequest });
  const received = deviceRequest(await open(request, key(sessionKey, "request")));
  const answer = await register(received);
  await channel.send({ answer: await seal(answer.raw, key(sessionKey, "answer")) });
}
