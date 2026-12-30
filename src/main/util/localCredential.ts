// 本机授权令牌的生成与比对。令牌只存在于调用方内存，本模块不保存、不记录。
import { randomBytes, timingSafeEqual } from "node:crypto";

const TOKEN_BYTES = 32;

export function issueToken() {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** 签发的令牌均为 ASCII。先比字节数，再做常数时间比较。 */
export function matchesToken(input: string, expected: string) {
  const actual = Buffer.from(input);
  const target = Buffer.from(expected);
  return actual.length === target.length && timingSafeEqual(actual, target);
}
