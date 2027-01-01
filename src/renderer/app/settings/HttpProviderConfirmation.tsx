// 仅在本机添加非回环 HTTP 提供商时展示。只接收已校验的地址，不接触 API Key。
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";

export interface HttpConfirmation {
  action: "discover" | "save";
  baseURL: string;
  trigger: HTMLButtonElement;
}

/** 默认聚焦取消。关闭时把焦点交还给原按钮，不影响外层设置对话框。 */
export function HttpProviderConfirmation({ pending, onCancel, onConfirm }: {
  pending: HttpConfirmation;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const discover = pending.action === "discover";
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent className="motion-reduce:animate-none" onCloseAutoFocus={(event) => {
        event.preventDefault();
        pending.trigger.focus();
      }}>
        <AlertDialogHeader>
          <AlertDialogTitle>允许通过 HTTP 明文传输？</AlertDialogTitle>
          <AlertDialogDescription className="text-foreground/85">
            <span dir="ltr" className="mb-3 block max-h-28 overflow-auto rounded-lg bg-surface p-2 font-mono text-ui-sm break-all text-foreground">
              {pending.baseURL}
            </span>
            {discover ? "获取模型会立即向此地址发送 API Key。" : "保存后，HCode 会在使用此提供商时向此地址发送 API Key。"}
            密钥、对话和工具返回的文件内容可能被窃取或篡改。请仅在可信内网中使用 HTTP，建议优先使用 HTTPS。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="[&_button:focus-visible]:underline [&_button:focus-visible]:underline-offset-4">
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {discover ? "确认风险并获取模型" : "确认风险并保存"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
