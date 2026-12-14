// 外部深链协议（hcode://open-project 与 hcode://open-session）的纯解析模块，供主进程与测试共用。
import { AGENTS } from "./agents.js";
import type { AgentKind } from "./types.js";

export interface ExternalSessionRequest {
  agent: AgentKind;
  sessionId: string;
  projectPath?: string;
  title?: string;
}

export type ExternalLinkTarget =
  | { kind: "project"; path: string }
  | { kind: "session"; request: ExternalSessionRequest };

const PROTOCOL = "hcode:";

/**
 * 解析外部传入的 hcode:// 深链；协议、主机名或必填参数不合法时返回 null。
 * open-session 同时兼容 path 与 project 参数名（与远程通知深链参数保持一致）。
 */
export function parseExternalLink(rawURL: string): ExternalLinkTarget | null {
  let url: URL;
  try {
    url = new URL(rawURL);
  } catch {
    return null;
  }
  if (url.protocol !== PROTOCOL) return null;

  if (url.hostname === "open-project") {
    const path = url.searchParams.get("path")?.trim();
    return path ? { kind: "project", path } : null;
  }

  if (url.hostname === "open-session") {
    const agent = url.searchParams.get("agent")?.trim();
    const sessionId = url.searchParams.get("session")?.trim();
    if (!agent || !sessionId || !Object.hasOwn(AGENTS, agent)) return null;
    const projectPath = (url.searchParams.get("path") ?? url.searchParams.get("project"))?.trim() || undefined;
    const title = url.searchParams.get("title")?.trim() || undefined;
    return {
      kind: "session",
      request: {
        agent: agent as AgentKind,
        sessionId,
        ...(projectPath ? { projectPath } : {}),
        ...(title ? { title } : {}),
      },
    };
  }

  return null;
}
