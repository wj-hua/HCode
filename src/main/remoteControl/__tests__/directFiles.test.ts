// 云文件能力、单文件许可及暂停重连的主机边界。
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DirectFiles, directCapability } from "../directFiles.js";
import { CloudRelayTunnel } from "../cloudTunnel.js";
import { DEFAULT_SETTINGS } from "../../../shared/types.js";
import * as directPeer from "../directPeer.js";
import { control, DIRECT_BLOCK, DIRECT_STUN, DirectInbox, packBlock, sendBlocks } from "../../../shared/directTransfer.js";

let root: string;
let project: string;
let service: DirectFiles;
const owner = { nodeId: "mac", sid: "current" };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hcode-direct-"));
  project = join(root, "project");
  await mkdir(project);
  service = new DirectFiles({ projectPaths: () => [project], attachmentsDir: join(root, "attachments"), sessionState: () => undefined }, () => true);
});
afterEach(async () => {
  service.close();
  await rm(root, { recursive: true, force: true });
});

it("旧配置、SSH、未绑定和伪造前缀均不能启用直传", () => {
  const config = { ...DEFAULT_SETTINGS.remoteControl, enabled: true, cloudNodeId: "mac" };
  const headers = { "x-forwarded-prefix": "/n/mac", "x-hcode-cloud-proof": "spoof" };
  const tunnel = new CloudRelayTunnel(() => {});
  expect(tunnel.ownsRequest(headers, "mac")).toBe(false);
  expect(directCapability(config, true, process.execPath)).toBeUndefined();
  expect(directCapability({ ...config, mode: "ssh" }, true, process.execPath)).toBeUndefined();
  expect(directCapability({ ...config, mode: "cloud" }, false, process.execPath)).toBeUndefined();
  expect(directCapability({ ...config, mode: "cloud", cloudNodeId: "" }, true, process.execPath)).toBeUndefined();
  const cloud = { ...config, mode: "cloud" as const };
  expect(directCapability(cloud, true, process.execPath)).toMatchObject({ nodeId: "mac", stun: DIRECT_STUN, stunLookup: true });
  expect(directCapability({ ...cloud, directStun: DIRECT_STUN }, true, process.execPath)?.stunLookup).toBeUndefined();
  expect(directCapability({ ...cloud, directStun: "turn:invalid" }, true, process.execPath)?.stunLookup).toBeUndefined();
  expect(directCapability({ ...cloud, directStun: "203.0.113.8" }, true, process.execPath)?.stun).toBe("stun:203.0.113.8:3478");
});

it("单文件许可拒绝跨项目、符号链接外逃、跨会话及跨节点", async () => {
  const path = join(project, "result.bin");
  const outside = join(root, "private");
  await writeFile(outside, "private");
  await symlink(outside, path);
  const request = { action: "prepare", direction: "download", project, path };
  await expect(service.request(owner, request, "")).rejects.toThrow();
  await rm(path);
  await writeFile(path, "abc");
  const permit = await service.request(owner, request, "");
  expect(permit.size).toBe(3);
  for (const other of [{ ...owner, sid: "another" }, { ...owner, nodeId: "other" }]) {
    await expect(service.request(other, { action: "cancel", id: permit.id }, "")).rejects.toThrow();
  }
  await service.request(owner, { action: "cancel", id: permit.id }, "");
  expect(await readFile(path, "utf8")).toBe("abc");
});

it("拒绝非法文件名、未知项目及超额上传", async () => {
  const request = { action: "prepare", direction: "upload", project, name: "test", size: 1 };
  for (const fields of [{ name: "../file" }, { project: root }, { size: -1 }, { size: 2 ** 45 }]) {
    await expect(service.request(owner, { ...request, ...fields }, "")).rejects.toThrow();
  }
});

it("已取消及已登出的任务不能重新使用，未完成的附件不可用于发送", async () => {
  const request = { action: "prepare", direction: "upload", project, name: "file.bin", size: 4096 };
  const permit = await service.request(owner, request, "");
  const partial = join(root, "direct-partial", String(permit.id));
  const final = join(root, "attachments", String(permit.id) + "-file.bin");
  expect(await readFile(partial)).toHaveLength(0);
  await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
  await service.request(owner, { action: "cancel", id: permit.id }, "");
  await expect(readFile(partial)).rejects.toMatchObject({ code: "ENOENT" });
  const another = await service.request(owner, request, "");
  service.revoke(owner.sid);
  await expect(service.request(owner, { action: "connect", id: another.id }, "")).rejects.toThrow("许可无效");
});

it("大于 20 MiB 的中继必须逐文件确认，过期通道和其他登录不能写入", async () => {
  const request = { action: "prepare", direction: "upload", project, name: "large.bin", size: 20 * 1024 ** 2 + 1 };
  const { id } = await service.request(owner, request, "");
  const start = { action: "relay", id, offset: 0 };
  await expect(service.request(owner, start, "")).rejects.toThrow("确认");
  const { relayId } = await service.request(owner, { ...start, confirmed: true }, "");
  const block = { id, relayId, offset: 0, data: new Uint8Array() };
  await expect(service.block({ ...owner, sid: "another" }, block)).rejects.toThrow("许可");
  await service.request(owner, { ...start, confirmed: true }, "");
  await expect(service.block(owner, block)).rejects.toThrow("失效");
  const second = await service.request(owner, request, "");
  await expect(service.request(owner, { ...start, id: second.id }, "")).rejects.toThrow("确认");
});

it("中继拒绝损坏和错位的块，只有完整校验后才发布，并可回读丢失的回执", async () => {
  const { id } = await service.request(owner, { action: "prepare", direction: "upload", project, name: "tiny.bin", size: 3 }, "");
  const start = { action: "relay", id, offset: 0 };
  const { relayId } = await service.request(owner, start, "");
  const data = new Uint8Array(35);
  const block = { id, relayId, offset: 0, data };
  await expect(service.block(owner, block)).rejects.toThrow("校验");
  await expect(service.block(owner, { ...block, offset: 1 })).rejects.toThrow();
  data.set([10, 11, 12], 32);
  data.set(new Uint8Array(await crypto.subtle.digest("SHA-256", data.subarray(32))));
  const result = await service.block(owner, block);
  expect(result).toMatchObject({ offset: 3 });
  const status = await service.request(owner, start, "");
  expect(status.offset).toBe(3);
  expect(await readFile(String(status.path))).toEqual(Buffer.from([10, 11, 12]));
});

it("下载只读原版本，授权移除和源文件替换会阻止续传", async () => {
  const path = join(project, "file.bin");
  await writeFile(path, "abc");
  const { id } = await service.request(owner, { action: "prepare", direction: "download", project, path }, "");
  const { relayId } = await service.request(owner, { action: "relay", id, offset: 0 }, "");
  const request = { id, relayId, offset: 0, data: new Uint8Array() };
  await writeFile(path, "changed");
  await expect(service.block(owner, request)).rejects.toThrow("变化");
  service.revoke(owner.sid);
  await expect(service.block(owner, request)).rejects.toThrow("许可");
});

it("直连第二块校验失败时丢弃已在途的第三块，续传只认第一块", async () => {
  const size = DIRECT_BLOCK * 2 + 19;
  const { id } = await service.request(owner, { action: "prepare", direction: "upload", project, name: "test.bin", size }, "");
  const incoming = new DirectInbox(true);
  const replies = new DirectInbox();
  const channel = { send: (bytes: Uint8Array) => incoming.push(bytes), receive: () => replies.receive() };
  const closed = Promise.withResolvers<void>();
  const peer = vi.spyOn(directPeer, "openPeer").mockReturnValue({
    send: bytes => replies.push(bytes), receive: timeout => incoming.receive(timeout),
    connected: () => true, close: () => closed.resolve(),
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    incoming.push(new TextEncoder().encode("answer"));
    incoming.push(new TextEncoder().encode("open:IPv6"));
    await service.request(owner, { action: "connect", id, offer: "local" }, "");
    expect(await control(channel)).toMatchObject({ offset: 0, uploadWindow: 4 });
    const payload = new Uint8Array(size).fill(33);
    let frameNumber = 0;
    const committed = vi.fn();
    await expect(sendBlocks({ ...channel, send(bytes) {
      frameNumber++;
      channel.send(frameNumber === 34 ? new Uint8Array(32) : bytes);
    } }, size, 0, async (offset, length) => payload.subarray(offset, offset + length), committed, 4))
      .rejects.toThrow("对端无法继续传输");
    await closed.promise;
    expect(committed.mock.calls).toEqual([[DIRECT_BLOCK]]);
    expect(warning).toHaveBeenCalledWith("云直传未完成", "Error");
    const resume = await service.request(owner, { action: "relay", id, offset: 0 }, "");
    expect(resume.offset).toBe(DIRECT_BLOCK);
    for (let offset = DIRECT_BLOCK; offset < size; offset += DIRECT_BLOCK) {
      await service.block(owner, { id, offset, relayId: resume.relayId,
        data: await packBlock(payload.subarray(offset, offset + DIRECT_BLOCK)) });
    }
    const final = await service.request(owner, { action: "relay", id, offset: 0 }, "");
    expect((await readFile(String(final.path))).equals(payload)).toBe(true);
  } finally {
    peer.mockRestore();
    warning.mockRestore();
  }
});
