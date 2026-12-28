// 快照中每个模板都应能以现有渠道协议保存，不能收录需要部署占位符或专门授权的入口。
import { expect, it } from "vitest";
import snapshot from "../../../renderer/app/settings/apiPresets.generated.json";
import { parseChannel } from "../api/channels.js";
import type { ChannelDraft } from "../../../shared/apiChannels.js";

it("离线供应商模板端点固定，所有候选模型 ID 均可保存", () => {
  const ids = snapshot.templates.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const template of snapshot.templates) {
    expect(template.baseURL).toMatch(/^https:\/\/[^{}%]+$/);
    expect(parseChannel({ ...template, efforts: [] } as ChannelDraft).models).toEqual(template.models);
  }
  expect(ids).not.toContain("github-copilot");
  expect(ids).not.toContain("amazon-bedrock");
});
it("保留国内外服务区和协议前缀，不能把同一品牌的密钥送往错误区域", () => {
  const locations = Object.fromEntries(snapshot.templates.map((item) => [item.id, item.baseURL]));
  expect(locations).toMatchObject({
    "minimax-cn": "https://api.minimaxi.com/anthropic/v1",
    minimax: "https://api.minimax.io/anthropic/v1",
    "moonshotai-cn": "https://api.moonshot.cn/v1",
    anthropic: "https://api.anthropic.com/v1",
    gemini: "https://generativelanguage.googleapis.com/v1beta",
  });
});
