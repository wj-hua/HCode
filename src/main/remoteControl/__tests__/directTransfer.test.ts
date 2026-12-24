// 同一组分块协议在浏览器与主机共用，模拟可靠有序消息边界，保留完整读写及校验流程。
import { expect, it } from "vitest";
import { DirectInbox, DIRECT_BLOCK, DIRECT_STUN, checkOffset, parseStun, receiveBlocks, resolveStun, sendBlocks } from "../../../shared/directTransfer.js";
import { checkOffer } from "../directPeer.js";

it("拒绝媒体、中继及非块边界续传", () => {
  const sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
  checkOffer(sdp);
  expect(() => checkOffer(sdp + "a=candidate:test typ relay\r\n")).toThrow();
  expect(() => checkOffer(sdp + "m=video 9 RTP/AVP 0\r\n")).toThrow();
  expect(() => checkOffset(2, 1000)).toThrow();
  expect(() => checkOffset(-1, 1000)).toThrow();
  checkOffset(2 ** 31, 2 ** 31 + 1);
});

it("自定义 STUN 补全协议和端口，拒绝 TURN、凭据及无效端口", () => {
  expect(parseStun(" stun.example.com ")).toBe("stun:stun.example.com:3478");
  expect(parseStun("stun:203.0.113.8:19302")).toBe("stun:203.0.113.8:19302");
  expect(parseStun("[2001:db8::1]:3478")).toBe("stun:[2001:db8::1]:3478");
  for (const invalid of ["turn:example.com", "stuns:example.com", "https://example.com", "user@example.com",
    "example.com:0", "example.com:65536", "example.com?transport=tcp", "2001:db8::1", ""]) {
    expect(parseStun(invalid)).toBeUndefined();
  }
});

it("留空用默认 STUN，损坏的配置不会改连默认服务", () => {
  expect(resolveStun()).toBe(DIRECT_STUN);
  expect(resolveStun(" ")).toBe(DIRECT_STUN);
  expect(resolveStun("example.com:3479")).toBe("stun:example.com:3479");
  expect(resolveStun("turn:example.com")).toBe("");
});

it("从确认块续传并校验不满帧的尾块", async () => {
  const incoming = new DirectInbox();
  const ack = new DirectInbox();
  const bytes = new Uint8Array(2 * DIRECT_BLOCK + 37).fill(95);
  const output = new Uint8Array(bytes.length);
  const confirmed: number[] = [];
  await Promise.all([
    sendBlocks({ send: data => incoming.push(data), receive: () => ack.receive() }, bytes.length, DIRECT_BLOCK,
      async (offset, length) => bytes.subarray(offset, offset + length), offset => confirmed.push(offset)),
    receiveBlocks({ send: data => ack.push(data), receive: () => incoming.receive() }, bytes.length, DIRECT_BLOCK,
      async (offset, data) => { output.set(data, offset); }),
  ]);
  expect(confirmed).toEqual([DIRECT_BLOCK * 2, bytes.length]);
  expect(output[DIRECT_BLOCK - 1]).toBe(0);
  expect(output.subarray(DIRECT_BLOCK).every(value => value === 95)).toBe(true);
});

it("损坏的块不写盘、不确认", async () => {
  const incoming = new DirectInbox();
  incoming.push(new Uint8Array(32));
  incoming.push(new Uint8Array(3));
  const unexpected = () => { throw new Error("不应写入或确认"); };
  await expect(receiveBlocks({ receive: () => incoming.receive(), send: unexpected }, 3, 0, unexpected)).rejects.toThrow("校验失败");
});
