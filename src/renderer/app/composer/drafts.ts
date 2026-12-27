// 按视图保留未发送的输入。远程提交可能晚于输入框卸载，回执仍归发起发送的草稿。
import type { FileInput, ImageInput } from "@hcode/shared/types";
import type { Conversation } from "../store/appStore";
import { tabKeyOf } from "../store/tabModel";
import { loadDraft, saveDraft } from "./persist";

export const drafts = new Map<string, string>();
export const imageDrafts = new Map<string, ImageInput[]>();
export const fileDrafts = new Map<string, FileInput[]>();

export interface ComposerDraft {
  text: string;
  images: ImageInput[];
  files: FileInput[];
}

type DraftOwner = Pick<Conversation, "viewId" | "compareId">;
const mountedComposers = new Map<string, (sent: ComposerDraft) => void>();

/** 切走再回来时由新输入框接收原请求的确认，避免更新已卸载的组件。 */
export function bindComposer(owner: DraftOwner, onSent: (sent: ComposerDraft) => void) {
  // 对比组切换当前列时共用同一个输入框。
  const tabKey = tabKeyOf(owner);
  mountedComposers.set(tabKey, onSent);
  return () => { mountedComposers.delete(tabKey); };
}

/** 新增的附件可能与已发附件同名，按对象身份移除本次提交的那一批。 */
export function remainingAttachments<Attachment>(current: Attachment[], sent: Attachment[]) {
  if (!sent.length) return current;
  return current.filter(item => !sent.includes(item));
}

/** 仅在主机确认成功后调用。已关闭的视图不再创建草稿。 */
export function clearSentDraft(owner: DraftOwner, key: string | null, sent: ComposerDraft) {
  const onSent = mountedComposers.get(tabKeyOf(owner));
  if (onSent) {
    onSent(sent);
    return;
  }
  const { viewId } = owner;
  const text = drafts.get(viewId);
  if (text === undefined) return;
  const files = fileDrafts.get(viewId) ?? [];
  const nextText = text === sent.text ? "" : text;
  const nextFiles = remainingAttachments(files, sent.files);
  drafts.set(viewId, nextText);
  imageDrafts.set(viewId, remainingAttachments(imageDrafts.get(viewId) ?? [], sent.images));
  fileDrafts.set(viewId, nextFiles);

  // 新会话按项目共用存储键。原视图在后台时，别的草稿可能已经接管该键。
  if (!key) return;
  const saved = loadDraft(key);
  if (saved.text === text && JSON.stringify(saved.files) === JSON.stringify(files)) {
    saveDraft(key, nextText, nextFiles);
  }
}
