// 复用会话直连也不能扩大调用面。图片引用仅供原登录向原对话提交一次。
import { expect, it, vi } from "vitest";
import { VisionStaging, readResource } from "../sessionResources.js";

const owner = { sid: "session-a", nodeId: "node-a" };
const params = { sessionKey: "chat", projectPath: "/project" };
const images = [{ name: "shot.png", data: "YWJj", mimeType: "image/png" }];

it("视觉输入绑定节点、登录、操作和对话，不能跨草稿或重复消费", () => {
  const staging = new VisionStaging();
  const id = staging.save(owner, "chat:send", params, images);
  for (const other of [{ ...owner, sid: "other" }, { ...owner, nodeId: "other" }]) {
    expect(() => staging.take(other, id, "chat:send", params)).toThrow();
  }
  expect(() => staging.take(owner, id, "chat:steer", params)).toThrow();
  expect(() => staging.take(owner, id, "chat:send", { ...params, sessionKey: "other" })).toThrow();
  expect(staging.take(owner, id, "chat:send", params)).toEqual(images);
  expect(() => staging.take(owner, id, "chat:send", params)).toThrow();
});

it("拒绝扩大调用面、恶意格式和失效图片", async () => {
  const staging = new VisionStaging();
  const dispatch = vi.fn();
  const resource = vi.fn();
  for (const channel of ["chat:send", "permission:respond", "fs:stageAttachment", "fs:createHtmlPreview"]) {
    await expect(readResource({ op: "read", channel, args: [] }, owner, { dispatch, resource })).rejects.toThrow();
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(() => staging.save(owner, "chat:send", params, [{ mimeType: "text/html", data: "YWJj" }])).toThrow();
  const id = staging.save(owner, "chat:send", params, images);
  staging.clear(owner.sid);
  expect(() => staging.take(owner, id, "chat:send", params)).toThrow();
});
