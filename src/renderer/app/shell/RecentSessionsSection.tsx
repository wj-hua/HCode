// 跨项目的最近会话入口。使用项目索引中的摘要，列表顺序独立于项目置顶和展开状态。
import { useMemo, useState } from "react";
import { presentationTitle } from "@hcode/shared/collaborationPresentation";
import { matchSessionWithChildren, sessionActivityTime } from "@hcode/shared/sessionHierarchy";
import type { Project, SessionSummary } from "@hcode/shared/types";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible.js";
import { usePresentationStore } from "../collaboration/presentationStore";
import { SessionItem } from "./SessionItem";
import { SidebarSectionTrigger } from "./SidebarSectionTrigger";

const PREVIEW_COUNT = 5;

export function RecentSessionsSection({ projects, query }: { projects: Project[]; query: string }) {
  const [showAll, setShowAll] = useState(false);
  const entries = usePresentationStore((state) => state.entries);
  const matching = useMemo(() => {
    const titleOf = (target: SessionSummary) =>
      presentationTitle(target.title, { agent: target.agent, projectPath: target.projectPath, sessionId: target.id }, entries);
    const recent = projects.flatMap((project) =>
      (project.recentSessions ?? []).map((session) => ({ project, session })),
    ).sort((left, right) => sessionActivityTime(right.session) - sessionActivityTime(left.session));
    return recent.flatMap(({ project, session }) => {
      const match = matchSessionWithChildren(session, query, titleOf, `${project.name} ${project.path}`);
      if (!match.matched) return [];
      return [{ project, session, visibleChildren: match.visibleChildren, matchedChild: match.matchedChild }];
    });
  }, [projects, query, entries]);
  const visible = showAll ? matching : matching.slice(0, PREVIEW_COUNT);

  return (
    <section aria-label="最近" className="group/purpose-section relative">
      <Collapsible defaultOpen>
        <div className="flex h-7 min-w-0 items-center">
          <SidebarSectionTrigger title="最近" />
        </div>
        <CollapsibleContent>
          {matching.length ? (
            <ul className="space-y-0.5">
              {visible.map(({ project, session, visibleChildren, matchedChild }) => (
                <SessionItem
                  key={JSON.stringify([project.path, session.agent, session.id])}
                  session={session}
                  projectName={project.name}
                  childSessions={visibleChildren}
                  forceExpanded={matchedChild}
                />
              ))}
            </ul>
          ) : (
            <div className="px-3 py-2 text-ui-base text-foreground-subtle">
              {query ? "没有匹配的最近会话" : "暂无最近会话"}
            </div>
          )}
          {matching.length > PREVIEW_COUNT && (
            <button
              type="button"
              aria-expanded={showAll}
              className="ml-8.5 rounded-sm py-1 text-ui-base text-foreground-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? "显示更少" : "显示更多"}
            </button>
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
