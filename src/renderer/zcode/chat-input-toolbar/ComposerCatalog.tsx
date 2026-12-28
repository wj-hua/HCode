// 自定义 API 选模。多渠道在原弹窗内前进和返回，只有点击具体模型才交给原来的选模流程。
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import type { ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import { ScrollFadeViewport } from "@/components/ui/scroll-fade-viewport.js";
import { DropdownMenuItem, DropdownMenuLabel } from "@/components/ui/dropdown-menu.js";
import { catalogSections, type ProviderSection } from "./catalogSections.js";

interface Props {
  items: ModelSelectGroupItem[];
  selected: string;
  recent?: readonly string[];
  renderItems: (items: ModelSelectGroupItem[]) => ReactNode;
  loading?: boolean;
}

const entrySelector = '[role="menuitem"],[role="menuitemradio"]';

/** 切换层级后恢复目标行焦点，避免 Radix 在原菜单项卸载后把方向键交给外层。 */
function useCatalogNavigation() {
  const [provider, setProvider] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const target = useRef<string | undefined>(undefined);

  function navigate(next: string) {
    target.current = next ? "" : provider;
    setProvider(next);
  }

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!list || target.current === undefined) return;
    const previous = target.current;
    target.current = undefined;
    const focus = previous
      ? Array.from(list.querySelectorAll<HTMLElement>("[data-api-provider]")).find((row) => row.dataset.apiProvider === previous)
      : list.querySelector<HTMLElement>('[data-model-option-selected="true"]');
    (focus ?? list.querySelector<HTMLElement>(entrySelector))?.focus();
  }, [provider]);

  return { provider, navigate, viewport, search };
}

export function ComposerCatalog({ items, renderItems, selected, recent = [], loading }: Props) {
  const [query, setQuery] = useState("");
  const { provider, navigate, viewport, search } = useCatalogNavigation();
  const { providers, sections, shortcuts, active, longList, multiple } = catalogSections(items, recent, provider, query);
  const searchable = multiple || longList || !!query;
  const firstEntry = () => viewport.current?.querySelector<HTMLElement>(entrySelector);

  function handleSearch(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") return;
    event.stopPropagation();
    if (event.nativeEvent.isComposing || loading) return;
    if (event.key === "ArrowDown" || event.key === "Enter") {
      event.preventDefault();
      const first = firstEntry();
      if (event.key === "Enter") first?.click();
      else first?.focus();
    }
  }

  function handleList(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowLeft" && active) {
      event.preventDefault();
      navigate("");
    } else if (searchable && (event.key === "/" || (event.key === "ArrowUp" && event.target === firstEntry()))) {
      event.preventDefault();
      event.stopPropagation();
      search.current?.focus();
    }
  }

  return (
    <>
      {searchable && (
        <div className="relative mx-1 mb-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle" />
          <input
            ref={search}
            type="search"
            className="min-h-8 w-full rounded-md border border-input-border bg-input pl-8 pr-2 text-ui-sm outline-none focus-visible:border-ring"
            aria-label="搜索提供商或模型"
            placeholder="搜索提供商或模型"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (viewport.current) viewport.current.scrollTop = 0;
            }}
            onKeyDown={handleSearch}
          />
        </div>
      )}
      {/* 长列表保持搜索框位置稳定。短窗口允许目录收缩，提供商和模型均在同一区域内滚动。 */}
      <div data-composer-model-list className={`flex min-h-20 max-h-72 flex-col ${longList ? "h-72" : ""}`}>
        {active && (
          <DropdownMenuItem
            className="min-h-9 shrink-0 font-medium active:bg-menu-hover"
            aria-label={`返回提供商列表，当前为${active.label}`}
            title={active.label}
            onSelect={(event) => {
              event.preventDefault();
              navigate("");
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") navigate("");
            }}
          >
            <ChevronLeft />
            <span className="truncate">{active.label}</span>
            <span className="ml-auto text-ui-xs text-foreground-subtle">{active.models.length}</span>
          </DropdownMenuItem>
        )}
        <ScrollFadeViewport ref={viewport} className="overflow-x-hidden" inert={loading || undefined} onKeyDown={handleList}>
          {shortcuts.length > 0 && (
            <>
              <DropdownMenuLabel className="text-ui-xs text-foreground-subtle">最近使用</DropdownMenuLabel>
              {renderItems(shortcuts)}
            </>
          )}
          {providers.length > 0 && <ProviderList providers={providers} selected={selected} navigate={navigate} />}
          {sections.map((group) => (
            <div key={group.id} role="group" aria-label={group.label}>
              {!active && (
                <DropdownMenuLabel title={group.label} className="truncate text-ui-xs text-foreground-subtle">
                  {group.label}
                </DropdownMenuLabel>
              )}
              {renderItems(group.models)}
            </div>
          ))}
          {!loading && !providers.length && !sections.length && (
            <p role="status" className="p-2 text-ui-sm text-foreground-subtle">
              {query.trim() ? "没有匹配的模型" : "暂无可用模型"}
            </p>
          )}
        </ScrollFadeViewport>
      </div>
    </>
  );
}

/** 点击提供商只展开对应目录，方向键和触摸共用同一导航入口。 */
function ProviderList({
  providers,
  selected,
  navigate,
}: {
  providers: ProviderSection[];
  selected: string;
  navigate: (provider: string) => void;
}) {
  return (
    <>
      <DropdownMenuLabel className="text-ui-xs text-foreground-subtle">模型提供商</DropdownMenuLabel>
      {providers.map((group) => (
        <DropdownMenuItem
          key={group.id}
          data-api-provider={group.id}
          className="min-h-9 gap-2 active:bg-menu-hover"
          title={group.label}
          onSelect={(event) => {
            event.preventDefault();
            navigate(group.id);
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            navigate(group.id);
          }}
        >
          <span className="min-w-0 flex-1 truncate">{group.label}</span>
          {group.models.some((item) => item.value === selected) && (
            <span className="text-ui-xs text-foreground-subtle">当前</span>
          )}
          <span className="text-ui-sm tabular-nums text-foreground-subtle">
            {group.models.length}
            <span className="sr-only"> 个模型</span>
          </span>
          <ChevronRight className="text-foreground-subtle" />
        </DropdownMenuItem>
      ))}
    </>
  );
}
