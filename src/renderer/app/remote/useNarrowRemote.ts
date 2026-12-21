// 远程页面在手机等窄屏上改用覆盖式侧边栏，竖屏下启用紧凑折行阅读；本机窗口始终返回 false。
import { useSyncExternalStore } from "react";
import { isRemote } from "../bridge";

const NARROW_QUERY = "(max-width: 767px)";
// 竖屏手机（含折叠屏竖屏）或极窄视口默认启用竖屏阅读适配；横屏宽视口保留横向查看空间。
export const PORTRAIT_NARROW_QUERY = "(max-width: 767px) and (orientation: portrait), (max-width: 540px)";

function createMediaSubscriber(query: string) {
  return (onChange: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  };
}

const subscribeNarrow = createMediaSubscriber(NARROW_QUERY);
const subscribePortraitNarrow = createMediaSubscriber(PORTRAIT_NARROW_QUERY);
const noopSubscribe = () => () => {};

export function isNarrowRemote(): boolean {
  return isRemote && window.matchMedia(NARROW_QUERY).matches;
}

export function useNarrowRemote(): boolean {
  return useSyncExternalStore(isRemote ? subscribeNarrow : noopSubscribe, isNarrowRemote);
}

/** 判断远程页面是否处于手机竖屏等窄屏模式，供文件预览自动换行等竖屏适配使用。 */
export function isPortraitNarrowRemote(): boolean {
  return isRemote && window.matchMedia(PORTRAIT_NARROW_QUERY).matches;
}

/** 订阅远程页面的竖屏窄屏状态，横竖屏旋转时自动更新。 */
export function usePortraitNarrowRemote(): boolean {
  return useSyncExternalStore(isRemote ? subscribePortraitNarrow : noopSubscribe, isPortraitNarrowRemote);
}
