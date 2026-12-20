// Mac 云节点的独立 WebRTC 可执行文件。编译时使用锁定模块，运行时不依赖 Go。
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  const cwd = fileURLToPath(new URL("../native/directfile", import.meta.url));
  mkdirSync(new URL("../out/native", import.meta.url), { recursive: true });
  execFileSync("go", ["build", "-mod=readonly", "-trimpath", "-o", "../../out/native/hcode-direct", "."], { cwd, stdio: "inherit" });
}
