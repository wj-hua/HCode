// 验证远程端带图片发送和插话时的上传进度流转：不提前误切 running、支持取消恢复草稿、插话附带进度。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSteerResult } from "@hcode/shared/types";
import type { RemoteSubmitProgress } from "../remoteBridge";

const { invoke, invokeWithProgress } = vi.hoisted(() => ({
  invoke: vi.fn(),
  invokeWithProgress: vi.fn(),
}));

vi.mock("../bridge", () => ({
  isRemote: true,
  hcode: {
    invoke,
    invokeWithProgress,
    resources: {},
    on: vi.fn(),
  },
}));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));

import { useAppStore } from "./appStore";

const SAMPLE_IMAGE = { data: "YWJjZA==", mimeType: "image/png", name: "shot.png" };

function resetStore(runState: "idle" | "running" = "idle") {
  useAppStore.setState({
    activeViewId: "view-1",
    settings: { ...useAppStore.getState().settings, notifyOnFinish: false },
    conversations: {
      "view-1": {
        viewId: "view-1",
        agent: "codex",
        projectPath: "/project",
        sessionKey: runState === "running" ? "live-session" : undefined,
        rows: [],
        loading: false,
        runState,
        permissionMode: "default",
        model: "",
        effort: "",
        codexSpeed: "",
        queue: [],
        steering: [],
      },
    },
  });
}

beforeEach(() => {
  invoke.mockReset();
  invokeWithProgress.mockReset();
});

describe("远程端图片上传进度状态", () => {
  it("发送图片期间保持非 running 态并更新 sendingUpload，完成后才切为 running", async () => {
    resetStore("idle");
    let emitProgress!: (progress: RemoteSubmitProgress) => void;
    let resolveSubmit!: (value: { sessionKey: string }) => void;
    invokeWithProgress.mockImplementation((_channel, _args, onProgress) => {
      emitProgress = onProgress;
      return new Promise((resolve) => { resolveSubmit = resolve; });
    });

    const sending = useAppStore.getState().send("看看这张图", [SAMPLE_IMAGE], []);
    const initial = useAppStore.getState().conversations["view-1"]!;
    expect(initial.runState).toBe("idle");
    expect(initial.sendingUpload).toMatchObject({ imageCount: 1, cancellable: true });

    emitProgress({ phase: "uploading", route: "cloud", loaded: 500, total: 1000, bytesPerSecond: 250, cancellable: true });
    expect(useAppStore.getState().conversations["view-1"]!.sendingUpload).toMatchObject({
      phase: "uploading",
      route: "cloud",
      loaded: 500,
      total: 1000,
    });
    expect(useAppStore.getState().conversations["view-1"]!.runState).toBe("idle");

    resolveSubmit({ sessionKey: "live-session" });
    await expect(sending).resolves.toBe(true);
    const done = useAppStore.getState().conversations["view-1"]!;
    expect(done.runState).toBe("running");
    expect(done.sendingUpload).toBeUndefined();
  });

  it("发送图片上传中途取消时清除进度且不置为 error", async () => {
    resetStore("idle");
    const controller = new AbortController();
    invokeWithProgress.mockImplementation((_channel, _args, _onProgress, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("已取消发送", "AbortError")), { once: true });
    }));

    const sending = useAppStore.getState().send("取消这张图", [SAMPLE_IMAGE], [], controller.signal);
    controller.abort();
    await expect(sending).resolves.toBe(false);
    const after = useAppStore.getState().conversations["view-1"]!;
    expect(after.sendingUpload).toBeUndefined();
    expect(after.runState).toBe("idle");
    expect(after.error).toBeUndefined();
  });

  it("运行中带图片插话实时更新 steering.uploadProgress，退回队列时清除进度", async () => {
    resetStore("running");
    let emitProgress!: (progress: RemoteSubmitProgress) => void;
    let resolveSteer!: (value: ChatSteerResult) => void;
    invokeWithProgress.mockImplementation((_channel, _args, onProgress) => {
      emitProgress = onProgress;
      return new Promise((resolve) => { resolveSteer = resolve; });
    });

    useAppStore.getState().steer("补一张截图", [SAMPLE_IMAGE], []);
    expect(useAppStore.getState().conversations["view-1"]!.steering?.[0]?.uploadProgress).toBeDefined();

    emitProgress({ phase: "uploading", route: "direct", loaded: 300, total: 600, cancellable: true });
    expect(useAppStore.getState().conversations["view-1"]!.steering?.[0]?.uploadProgress).toMatchObject({
      phase: "uploading",
      route: "direct",
      loaded: 300,
      total: 600,
    });

    resolveSteer({ delivered: false, reason: "回合正在收尾" });
    await vi.waitFor(() => expect(useAppStore.getState().conversations["view-1"]!.queue).toHaveLength(1));
    expect(useAppStore.getState().conversations["view-1"]!.steering).toEqual([]);
    expect(useAppStore.getState().conversations["view-1"]!.queue[0]!.uploadProgress).toBeUndefined();
  });
});
