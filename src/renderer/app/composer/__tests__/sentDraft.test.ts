// 验证发送确认晚于输入框卸载时的草稿归属，以及浏览器限制提示词历史存储时的行为。
import { afterEach, expect, it, vi } from "vitest";
import { persistPromptHistoryEntries, readPromptHistoryEntries } from "@/lib/promptHistoryStorage.js";
import { bindComposer, clearSentDraft, drafts, fileDrafts, imageDrafts } from "../drafts";
import { loadDraft, saveDraft } from "../persist";

const viewId = "view";
const key = "p:/project";
const sent = {
  text: "看看这张图",
  images: [{ mimeType: "image/png", data: "YWJj" }],
  files: [{ path: "/tmp/a", name: "a", mimeType: "text/plain", size: 1 }],
};

function cacheDraft() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
    removeItem: (name: string) => storage.delete(name),
  });
  drafts.set(viewId, sent.text);
  imageDrafts.set(viewId, sent.images);
  fileDrafts.set(viewId, sent.files);
  saveDraft(key, sent.text, sent.files);
}

afterEach(() => {
  drafts.clear();
  imageDrafts.clear();
  fileDrafts.clear();
  vi.unstubAllGlobals();
});

it("切走后收到成功回执，回到原会话或刷新都不恢复已发图文和文件", () => {
  cacheDraft();
  clearSentDraft({ viewId }, key, sent);
  expect(drafts.get(viewId)).toBe("");
  expect(imageDrafts.get(viewId)).toEqual([]);
  expect(fileDrafts.get(viewId)).toEqual([]);
  expect(loadDraft(key)).toEqual({ text: "", files: [] });
});

it("确认只消费已发的内容，保留发送期间改写的文字和后加的附件", () => {
  cacheDraft();
  const nextImage = { mimeType: "image/jpeg", data: "ZGVm" };
  drafts.set(viewId, "下一条");
  imageDrafts.set(viewId, [...sent.images, nextImage]);
  saveDraft(key, "下一条", sent.files);
  clearSentDraft({ viewId }, key, sent);
  expect(drafts.get(viewId)).toBe("下一条");
  expect(imageDrafts.get(viewId)).toEqual([nextImage]);
  expect(loadDraft(key)).toEqual({ text: "下一条", files: [] });
});

it("同一项目其他新会话已覆盖存储时不误删它的草稿", () => {
  cacheDraft();
  saveDraft(key, "另一条草稿", []);
  clearSentDraft({ viewId }, key, sent);
  expect(loadDraft(key)).toEqual({ text: "另一条草稿", files: [] });
});

it("历史存储受限不能中断已成功的发送", () => {
  const storage = {
    getItem() { throw new DOMException("不可读", "SecurityError"); },
    setItem() { throw new DOMException("已满", "QuotaExceededError"); },
  };
  expect(() => persistPromptHistoryEntries("/project", [sent.text], storage)).not.toThrow();
  expect(readPromptHistoryEntries("/project", storage)).toEqual([]);
});

it("切回后由新挂载的输入框处理回执，对比组切列时也能收到", () => {
  const source = { viewId, compareId: "group" };
  const original = vi.fn();
  const unmount = bindComposer(source, original);
  unmount();
  const current = vi.fn();
  const release = bindComposer({ ...source, viewId: "another-column" }, current);
  try {
    clearSentDraft(source, null, sent);
    expect(original).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledExactlyOnceWith(sent);
  } finally {
    release();
  }
});

it("原会话已关闭时迟到的回执不重建缓存", () => {
  clearSentDraft({ viewId }, key, sent);
  expect(drafts.has(viewId)).toBe(false);
  expect(imageDrafts.has(viewId)).toBe(false);
  expect(fileDrafts.has(viewId)).toBe(false);
});
