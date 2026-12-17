// 回放 Codex 生图事件，验证实时增量、历史恢复和远程原图访问。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REMOTE_MEDIA_PATH } from "../../../shared/remoteControl.js";
import { RemoteMedia, RemoteMediaNotFound } from "../../remoteControl/remoteMedia.js";
import { CodexRowProjector, projectCodexTurns } from "../codex/codexProjector.js";
import { ofKind, RowsMirror } from "./helpers.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const image = { id: "img-1", type: "imageGeneration", status: "completed", result: png, savedPath: "/tmp/image one.png" };
const answer = { id: "answer", type: "agentMessage", text: "效果图见上方" };
const turn = { id: "turn", status: "completed" as const, items: [image, answer] };

describe("Codex 图片消息", () => {
  it("开始和完成更新同一行，重放完成通知也只有一张图片", () => {
    const projector = new CodexRowProjector();
    const mirror = new RowsMirror(projector);
    projector.beginLocalTurn("画图", 1);
    projector.itemStarted({ ...image, status: "inProgress", result: null }, 2);
    const pending = ofKind(mirror.flush(), "assistantText")[0];
    expect(pending).toMatchObject({ state: "streaming", generatedImage: {} });
    projector.itemCompleted(image, 3);
    projector.itemCompleted(image, 4);
    projector.finishTurn(turn, 5);
    expect(ofKind(mirror.flush(), "assistantText")).toMatchObject([{
      rowId: pending!.rowId, state: "complete", generatedImage: { ref: "data:image/png;base64," + png },
    }]);
    expect(mirror.rows).toEqual(projector.snapshot());
  });

  it("恢复进行中的图片时沿用图片开始时间，排除本轮之前的等待", () => {
    const rows = projectCodexTurns([{ ...turn, status: "inProgress", startedAt: 10, items: [
      { ...image, status: "inProgress", result: null, startedAtMs: 45_000 },
    ] }]).snapshot();
    expect(ofKind(rows, "assistantText")[0]).toMatchObject({ state: "streaming", createdAt: 45_000 });
  });

  it("只移除同轮同路径的 Markdown 内嵌图，保留文字、链接、代码和后续轮次", () => {
    const link = "![预览](file:///tmp/image%20one.png)";
    const keep = "[下载](/tmp/image%20one.png) ![另一张](/tmp/b.png) `" + link + "`";
    const rows = projectCodexTurns([
      { ...turn, items: [image, { ...answer, text: link + keep }] },
      { ...turn, id: "later", items: [{ ...answer, id: "later-answer", text: link }] },
    ]).snapshot();
    expect(ofKind(rows, "assistantText").slice(-2).map(row => row.text)).toEqual([keep, link]);
  });

  it("只从生成目录恢复缺少结果的图片，拒绝越界软链接，原文件丢失时仍能回放内嵌结果", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-image-"));
    vi.stubEnv("CODEX_HOME", home);
    try {
      const directory = join(home, "generated_images");
      mkdirSync(directory);
      const file = join(directory, "saved.png");
      const link = join(directory, "link.png");
      const outside = join(home, "outside.png");
      writeFileSync(file, Buffer.from(png, "base64"));
      writeFileSync(outside, Buffer.from(png, "base64"));
      symlinkSync(outside, link);
      const rows = projectCodexTurns([{ ...turn, items: [
        { ...image, result: null, savedPath: file },
        { ...image, id: "outside", result: null, savedPath: link },
        { ...image, id: "deleted", savedPath: join(directory, "gone.png") },
      ] }]).snapshot();
      const ref = "data:image/png;base64," + png;
      expect(ofKind(rows, "assistantText")).toMatchObject([
        { state: "complete", generatedImage: { ref, savedPath: realpathSync(file) } },
        { state: "failed" },
        { state: "complete", generatedImage: { ref, savedPath: undefined } },
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("失败、中断和无效结果都不会永久显示加载中", () => {
    const rows = projectCodexTurns([{ ...turn, status: "interrupted", items: [
      { ...image, status: "failed", failure: { message: "生成失败原因" } },
      { ...image, id: "invalid", result: "invalid", savedPath: "/etc/hosts" },
      { ...image, id: "pending", status: "inProgress", result: null },
    ] }]).snapshot();
    expect(ofKind(rows, "assistantText")).toMatchObject([
      { state: "failed", text: expect.stringContaining("生成失败原因") },
      { state: "failed" }, { state: "interrupted" },
    ]);
  });

  it("远程只传签名引用，历史内容更换后拒绝旧引用", async () => {
    const rows = projectCodexTurns([turn]).snapshot();
    const media = new RemoteMedia(async () => rows, () => []);
    const remote = media.mapRows(rows, { sessionKey: "test" });
    expect(JSON.stringify(remote)).not.toContain(png);
    expect(JSON.stringify(remote)).not.toContain(image.savedPath);
    const ref = ofKind(remote, "assistantText")[0]?.generatedImage?.ref;
    expect(ref?.startsWith(REMOTE_MEDIA_PATH)).toBe(true);
    const token = ref!.slice(REMOTE_MEDIA_PATH.length);
    expect(await media.read(token)).toEqual({ body: Buffer.from(png, "base64"), type: "image/png" });
    const local = ofKind(rows, "assistantText")[0]!;
    local.generatedImage = { ref: "data:image/png;base64,AAAA" };
    await expect(media.read(token)).rejects.toThrow(RemoteMediaNotFound);
    rows.length = 0;
    await expect(media.read(token)).rejects.toThrow(RemoteMediaNotFound);
  });
});
