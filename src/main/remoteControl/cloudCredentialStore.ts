// GTools 云中继节点隧道凭据：经 safeStorage 加密后独立存盘，不写入 settings.json。
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeStorage } from "electron";

export interface CloudCredentialStore {
  get(): string | null;
  save(token: string): void;
  clear(): void;
}

export class SafeStorageCloudCredentialStore implements CloudCredentialStore {
  private readonly path: string;
  private cached: string | null | undefined = undefined;

  constructor(dataDir: string, fileName = "remote-cloud-node-token") {
    this.path = join(dataDir, fileName);
  }

  get(): string | null {
    if (this.cached !== undefined) return this.cached;
    if (!existsSync(this.path)) {
      this.cached = null;
      return null;
    }
    try {
      this.cached = safeStorage.decryptString(readFileSync(this.path));
      return this.cached;
    } catch {
      this.cached = null;
      return null;
    }
  }

  save(token: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("系统加密存储不可用，无法保存云中继凭据");
    }
    writeFileSync(this.path, safeStorage.encryptString(token), { mode: 0o600 });
    this.cached = token;
  }

  clear(): void {
    this.cached = null;
    try {
      if (existsSync(this.path)) unlinkSync(this.path);
    } catch {
      // 文件已不存在时忽略
    }
  }
}
