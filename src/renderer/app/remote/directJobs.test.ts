// 浏览器队列的失败与重试只涉及原直传任务，普通附件接口不参与。
import { afterEach, expect, it, vi } from "vitest";
import { DirectQueue } from "./directJobs";

afterEach(() => vi.unstubAllGlobals());

it("可用配额不足时不启动协商，零进度重试不会重复签发许可", async () => {
  const estimate = vi.fn(async () => ({ quota: 4096, usage: 4095 }));
  vi.stubGlobal("navigator", { storage: { estimate } });
  const request = vi.fn(async () => ({ id: "permit", size: 10, name: "file" }));
  const queue = new DirectQueue(request);
  queue.add("project", undefined, "project/file");
  await vi.waitFor(() => expect(queue.snapshot()[0]?.phase).toBe("failed"));
  const item = queue.snapshot()[0]!;
  expect(item.error).toContain("空间不足");
  queue.resume(item.id);
  await vi.waitFor(() => expect(estimate).toHaveBeenCalledTimes(2));
  expect(request).toHaveBeenCalledTimes(1);
  queue.cancel(item.id);
  expect(queue.snapshot()).toEqual([]);
});

it("上传直连失败保留原任务且不回退云中继，移除后不能错误回填", async () => {
  const request = vi.fn(async () => { throw new Error("节点离线"); });
  const queue = new DirectQueue(request);
  queue.add("project", new File(["abc"], "sample.bin"));
  await vi.waitFor(() => expect(queue.snapshot()[0]?.phase).toBe("failed"));
  expect(request).toHaveBeenCalledTimes(1);
  const id = queue.snapshot()[0]!.id;
  queue.cancel(id);
  expect(queue.take(id)).toBeUndefined();
  expect(queue.snapshot()).toEqual([]);
});
