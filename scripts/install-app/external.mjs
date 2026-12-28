// macOS 终端交接。只生成当前工作区的一次性入口，签名、互斥、替换和恢复由原安装器负责。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const openTerminal = command => executeFile("/usr/bin/open", ["-a", "Terminal", command]);

// Terminal 重新解释 .command，路径可能含空格、单引号或命令替换符。
function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** 仅转交构建工具目录和可选的公开证书指纹，不写入调用会话的其他环境变量。 */
async function commandText(projectRoot, verifyOnly) {
  const fingerprint = process.env.HCODE_SIGN_IDENTITY;
  if (fingerprint !== undefined && !/^[a-f0-9]{40}$/i.test(fingerprint)) {
    throw new Error("HCODE_SIGN_IDENTITY 必须是 40 位证书指纹");
  }
  const { stdout } = await executeFile("/usr/bin/which", ["pnpm", "node", "go"]);
  const toolDirs = new Set(stdout.trimEnd().split("\n").map(file => dirname(file)));
  const toolPath = [...toolDirs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  return `#!/bin/zsh -f
set -eo pipefail
jobDir="\${0:A:h}"
# 同一入口可能被同时打开，或在异常退出后被重新投递。只有首次领取者可以写日志和退出码。
if ! /bin/mkdir "$jobDir/started"; then
  print -u2 -r -- "无法领取安装任务，任务可能已执行。请检查 $jobDir"
  exit 1
fi
log="$jobDir/install.log"
function recordInstallResult() {
  local result=$?
  print -r -- "$result" > "$jobDir/exit-code"
  if (( result != 0 )); then
    print -r -- "HCode 操作未完成，请检查 $log"
    /usr/bin/tail -n 12 "$log"
  fi
}
trap recordInstallResult EXIT
/bin/rm -- "$0"
print -r -- "工作区" ${quote(projectRoot)} > "$log"
print -r -- "正在${verifyOnly ? "验证打包" : "更新 HCode"}，请保持终端打开。日志位于 $log"
export PATH=${quote(toolPath)}
${fingerprint ? "export HCODE_SIGN_IDENTITY=" + fingerprint : "unset HCODE_SIGN_IDENTITY"}
cd -- ${quote(projectRoot)} 2>> "$log"
pnpm install:app ${verifyOnly ? "--verify-only" : "--relaunch"} >> "$log" 2>&1
/usr/bin/tail -n 5 "$log"
`;
}

/** open 成功只代表已发起交接。HCode 可能在安装期间退出，真实终态由系统终端落盘。 */
export async function launchExternalInstaller({ projectRoot, cacheDirectory, verifyOnly }, launch = openTerminal) {
  const script = await commandText(projectRoot, verifyOnly);
  await fs.mkdir(cacheDirectory, { recursive: true });
  const job = await fs.mkdtemp(join(cacheDirectory, "external-"));
  const command = join(job, "Update-HCode.command");
  try {
    await fs.writeFile(command, script, { flag: "wx", mode: 0o700 });
    await launch(command);
    return job;
  } catch (error) {
    await fs.rm(job, { recursive: true, force: true });
    throw error;
  }
}
