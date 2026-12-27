// 管理输入框草稿与视图缓存、浏览器存储的同步。消息是否成功由发送方判定。
import { useLayoutEffect, useRef, useState } from "react";
import type { Conversation } from "../store/appStore";
import { bindComposer, clearSentDraft, drafts, fileDrafts, imageDrafts, remainingAttachments } from "./drafts";
import { draftKey, loadDraft, saveDraft } from "./persist";

/** 内存优先，重启后恢复文字和普通文件。提交确认只移除发送时的内容。 */
export function useComposerDraft(conversation: Conversation) {
  const { viewId, compareId } = conversation;
  const key = draftKey(conversation);
  const [text, setText] = useState(() => drafts.get(viewId) ?? loadDraft(key).text);
  const [images, setImages] = useState(() => imageDrafts.get(viewId) ?? []);
  const [files, setFiles] = useState(() => fileDrafts.get(viewId) ?? loadDraft(key).files);
  const previousKey = useRef(key);

  // 在视图可见前同步并绑定回执，避免切换时旧组件的异步更新丢失。
  useLayoutEffect(() => {
    drafts.set(viewId, text);
    imageDrafts.set(viewId, images);
    fileDrafts.set(viewId, files);
  }, [viewId, text, images, files]);

  useLayoutEffect(() => {
    if (previousKey.current && previousKey.current !== key) saveDraft(previousKey.current, "", []);
    previousKey.current = key;
    if (key) saveDraft(key, text, files);
  }, [key, text, files]);

  useLayoutEffect(() => bindComposer({ viewId, compareId }, sent => {
    setText(current => current === sent.text ? "" : current);
    setImages(current => remainingAttachments(current, sent.images));
    setFiles(current => remainingAttachments(current, sent.files));
  }), [viewId, compareId]);

  // 首次发送期间项目键可能已迁移到会话键，按最后实际写入的位置清理。
  const clearSubmitted = () => clearSentDraft({ viewId, compareId }, previousKey.current, { text, images, files });
  return { text, setText, images, setImages, files, setFiles, clearSubmitted };
}
