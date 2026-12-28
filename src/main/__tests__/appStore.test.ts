import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, getDefaultModel } from "../../shared/types.js";
import { AppStore, mergeSettings } from "../appStore.js";

describe("mergeSettings", () => {
  it("按 CLI 分组的字段只改补丁里给出的 CLI", () => {
    const current = {
      ...DEFAULT_SETTINGS,
      agentPaths: { ...DEFAULT_SETTINGS.agentPaths, claude: "/opt/claude" },
      defaultModels: { ...DEFAULT_SETTINGS.defaultModels, codex: "gpt-x" },
    };
    const next = mergeSettings(current, { agentPaths: { codex: "/opt/codex" }, defaultModels: { agy: "agy-1" } });
    expect(next.agentPaths).toEqual({ ...DEFAULT_SETTINGS.agentPaths, claude: "/opt/claude", codex: "/opt/codex" });
    expect(next.defaultModels).toEqual({ ...DEFAULT_SETTINGS.defaultModels, codex: "gpt-x", agy: "agy-1" });
    expect(next.defaultPermissionModes).toEqual(DEFAULT_SETTINGS.defaultPermissionModes);
  });

  it("顶层字段直接覆盖，undefined 视为未提供", () => {
    const next = mergeSettings(DEFAULT_SETTINGS, { theme: "dark", locale: undefined, agentPaths: { claude: undefined } });
    expect(next.theme).toBe("dark");
    expect(next.locale).toBe(DEFAULT_SETTINGS.locale);
    expect(next.agentPaths.claude).toBe("");
  });

  it("空串是合法值（恢复自动查找 / CLI 默认模型）", () => {
    const current = { ...DEFAULT_SETTINGS, agentPaths: { ...DEFAULT_SETTINGS.agentPaths, agy: "/x/agy" } };
    expect(mergeSettings(current, { agentPaths: { agy: "" } }).agentPaths.agy).toBe("");
  });

  it("不修改传入的对象", () => {
    const current = structuredClone(DEFAULT_SETTINGS);
    mergeSettings(current, { theme: "light", defaultModels: { claude: "opus" } });
    expect(current).toEqual(DEFAULT_SETTINGS);
  });
});

describe("AppStore.updateSettings", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("Harness 默认保留工作区限制，显式选择高权限后可持久化并切回", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    expect(store.settings.defaultPermissionModes.dsh).toBe("harness");
    store.updateSettings({ defaultPermissionModes: { dsh: "harness-full" } });
    const restarted = new AppStore(dir);
    expect(restarted.settings.defaultPermissionModes).toEqual({ ...DEFAULT_SETTINGS.defaultPermissionModes, dsh: "harness-full" });
    restarted.updateSettings({ defaultPermissionModes: { dsh: "harness" } });
    expect(new AppStore(dir).settings.defaultPermissionModes).toEqual(DEFAULT_SETTINGS.defaultPermissionModes);
  });

  it("Claude 额度出口可保存和清空，非法地址不覆盖上次设置", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    expect(store.settings.claudeQuotaIp).toBe("");
    store.updateSettings({ claudeQuotaIp: "2001:0db8::1" });
    expect(() => store.updateSettings({ claudeQuotaIp: "invalid" })).toThrow(/IPv4/);
    expect(new AppStore(dir).settings.claudeQuotaIp).toBe("2001:db8::1");
    store.updateSettings({ claudeQuotaIp: "" });
    expect(new AppStore(dir).settings.claudeQuotaIp).toBe("");
  });

  it("快捷键覆盖值在重启后保留，并可恢复默认", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    store.updateSettings({ shortcuts: { newChat: "Command+Shift+N" } });
    const restarted = new AppStore(dir);
    expect(restarted.settings.shortcuts).toEqual({ newChat: "Command+Shift+N" });
    restarted.updateSettings({ shortcuts: {} });
    expect(new AppStore(dir).settings.shortcuts).toEqual({});
  });

  it("连续的局部更新互不覆盖，并持久化到 settings.json", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    store.updateSettings({ defaultModels: { claude: "opus" } });
    store.updateSettings({ defaultModels: { codex: "gpt-x" } });
    store.updateSettings({ defaultPermissionModes: { agy: "auto" } });

    const expected = {
      ...DEFAULT_SETTINGS.defaultModels,
      claude: "opus",
      codex: "gpt-x",
    };
    expect(store.settings.defaultModels).toEqual(expected);
    expect(store.settings.defaultPermissionModes.agy).toBe("auto");
    expect(store.settings.defaultPermissionModes.claude).toBe(DEFAULT_SETTINGS.defaultPermissionModes.claude);

    const saved = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(saved.defaultModels).toEqual(expected);
    expect(new AppStore(dir).settings).toEqual(store.settings);
  });

  it("读取旧版扁平设置时迁移到按 CLI 分组的结构", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ theme: "dark", claudePath: "/old/claude", defaultPermissionMode: "plan", defaultModel: "sonnet" }),
    );
    const { settings } = new AppStore(dir);
    expect(settings.theme).toBe("dark");
    expect(settings.pinnedSessions).toEqual([]);
    expect(settings.agentPaths).toEqual({ ...DEFAULT_SETTINGS.agentPaths, claude: "/old/claude" });
    expect(settings.defaultPermissionModes.claude).toBe("plan");
    expect(settings.defaultModels.claude).toBe("sonnet");
    expect(settings.defaultModelModes).toEqual(DEFAULT_SETTINGS.defaultModelModes);
    expect(settings.lastSelectedModels).toEqual({});
    expect(settings).not.toHaveProperty("claudePath");
  });

  it("API 最近选择从旧设置恢复，按渠道区分同名模型并去重，仅保留最近三项", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      lastSelectedModels: { api: "qwen/org/model" }, recentApiModels: [42, null, "无渠道"],
    }));
    const store = new AppStore(dir);
    expect(store.settings.recentApiModels).toEqual(["qwen/org/model"]);
    for (const api of ["direct/org/model", "qwen/org/model", "direct/pro", "other/flash"]) {
      store.updateSettings({ lastSelectedModels: { api } });
    }
    store.updateSettings({ lastSelectedModels: { codex: "gpt" } });
    expect(new AppStore(dir).settings.recentApiModels).toEqual(["other/flash", "direct/pro", "qwen/org/model"]);
    expect(getDefaultModel(store.settings, "api")).toBe(DEFAULT_SETTINGS.defaultModels.api);
  });

  it("各 CLI 分别持久化模型策略与手动选择，空串与尚未选择可区分", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    store.updateSettings({ defaultModels: { codex: "fixed-codex", claude: "sonnet" } });
    store.updateSettings({ defaultModelModes: { codex: "lastSelected" } });
    expect(getDefaultModel(store.settings, "codex")).toBe("fixed-codex");
    store.updateSettings({ lastSelectedModels: { codex: "selected-codex" } });
    store.updateSettings({ defaultModelModes: { claude: "lastSelected" }, lastSelectedModels: { claude: "opus" } });
    const restarted = new AppStore(dir);
    expect(getDefaultModel(restarted.settings, "codex")).toBe("selected-codex");
    expect(getDefaultModel(restarted.settings, "claude")).toBe("opus");
    restarted.updateSettings({ lastSelectedModels: { codex: "" } });
    expect(getDefaultModel(new AppStore(dir).settings, "codex")).toBe("");
    restarted.updateSettings({ defaultModelModes: { codex: "fixed" } });
    expect(getDefaultModel(new AppStore(dir).settings, "codex")).toBe("fixed-codex");
    expect(getDefaultModel(new AppStore(dir).settings, "claude")).toBe("opus");
  });

  it("旧内置语音迁移到潇，并补上开始执行的自定义音效配置", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ notificationSound: "xiaoyi", customSounds: { done: "/done.mp3" } }),
    );
    const { settings } = new AppStore(dir);
    expect(settings.notificationSound).toBe("xiao");
    expect(settings.customSounds).toEqual({ ...DEFAULT_SETTINGS.customSounds, done: "/done.mp3" });
  });

  it("界面模式切换后持久化，旧设置默认编程模式", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    expect(store.settings.interfaceMode).toBe("coding");
    store.updateSettings({ interfaceMode: "office" });
    expect(new AppStore(dir).settings.interfaceMode).toBe("office");
    store.updateSettings({ interfaceMode: "coding" });
    expect(new AppStore(dir).settings.interfaceMode).toBe("coding");
  });

  it("置顶记录重启后保留，删除时只清理对应 CLI 的会话并持久化", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    const pinnedSessions = ["claude:same", "codex:same", "agy:other"];
    store.updateSettings({ pinnedSessions });
    store.updateSettings({ theme: "dark" });

    const restarted = new AppStore(dir);
    expect(restarted.settings.pinnedSessions).toEqual(pinnedSessions);
    expect(restarted.removeSessionPin({ agent: "claude", id: "same" }).pinnedSessions)
      .toEqual(pinnedSessions.slice(1));
    expect(new AppStore(dir).settings.pinnedSessions).toEqual(pinnedSessions.slice(1));
    restarted.removeSessionPin({ agent: "codex", id: "same" });
    expect(new AppStore(dir).settings.pinnedSessions).toEqual(pinnedSessions.slice(2));
    expect(restarted.removeSessionPin({ agent: "claude", id: "missing" }).pinnedSessions)
      .toEqual(pinnedSessions.slice(2));
    expect(restarted.settings.theme).toBe("dark");
  });

  it("子会话通知默认关闭，非法值回退关闭，切换后持久化", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
    expect(new AppStore(dir).settings.notifySubSessions).toBe(false);

    writeFileSync(join(dir, "settings.json"), JSON.stringify({ notifySubSessions: "yes" }));
    expect(new AppStore(dir).settings.notifySubSessions).toBe(false);

    const store = new AppStore(dir);
    store.updateSettings({ notifySubSessions: true });
    expect(new AppStore(dir).settings.notifySubSessions).toBe(true);
    store.updateSettings({ notifySubSessions: false });
    expect(new AppStore(dir).settings.notifySubSessions).toBe(false);
  });

  it("启动恢复模式默认 ask，非法值回退 ask，切换后持久化", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
    expect(new AppStore(dir).settings.tabRestoreMode).toBe("ask");

    writeFileSync(join(dir, "settings.json"), JSON.stringify({ tabRestoreMode: "invalid-mode" }));
    expect(new AppStore(dir).settings.tabRestoreMode).toBe("ask");

    const store = new AppStore(dir);
    store.updateSettings({ tabRestoreMode: "always" });
    expect(new AppStore(dir).settings.tabRestoreMode).toBe("always");
    store.updateSettings({ tabRestoreMode: "never" });
    expect(new AppStore(dir).settings.tabRestoreMode).toBe("never");
  });

  it("tabs.json 读写正常往返，损坏或非法结构安全返回 null", () => {
    dir = mkdtempSync(join(tmpdir(), "hcode-store-"));
    const store = new AppStore(dir);
    expect(store.readTabsState()).toBeNull();

    const snapshot = {
      version: 1 as const,
      items: [
        { agent: "claude" as const, sessionId: "s1", projectPath: "/repo/a", title: "会话 A", pinned: true },
        { agent: "codex" as const, sessionId: "s2", projectPath: "/repo/b", title: "会话 B" },
      ],
      activeKey: "codex:/repo/b:s2",
      updatedAt: 1700000000000,
    };
    store.writeTabsState(snapshot);
    expect(new AppStore(dir).readTabsState()).toEqual(snapshot);

    writeFileSync(join(dir, "tabs.json"), "{broken json");
    expect(store.readTabsState()).toBeNull();

    writeFileSync(join(dir, "tabs.json"), JSON.stringify({ version: 2, items: [] }));
    expect(store.readTabsState()).toBeNull();

    writeFileSync(
      join(dir, "tabs.json"),
      JSON.stringify({
        version: 1,
        items: [
          { agent: "claude", sessionId: "s1", projectPath: "/repo/a", title: "会话 A", pinned: true },
          { agent: "claude", sessionId: "s1", projectPath: "/repo/a", title: "重复项" },
          { agent: "unknown", sessionId: "s3", projectPath: "/repo/c", title: "非法 CLI" },
        ],
        activeKey: "claude:/repo/missing:none",
        updatedAt: 123,
      }),
    );
    expect(store.readTabsState()).toEqual({
      version: 1,
      items: [{ agent: "claude", sessionId: "s1", projectPath: "/repo/a", title: "会话 A", pinned: true }],
      activeKey: null,
      updatedAt: 123,
    });
  });
});
