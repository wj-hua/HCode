// 测试侧按主 AI 的两步协议取回终态；准入失败原样返回，不重复派发。
import type { HostedRuntime } from '../../sessions/researchRuntime.js';

export async function callAndWait(runtime: HostedRuntime, input: Record<string, unknown>, name = 'call_agent') {
  const receipt = await runtime.tools!.find(tool => tool.name === name)!.execute(input) as { status: string; invocationId?: string; batchId?: string };
  if (receipt.status !== 'running') return receipt;
  return runtime.tools!.find(tool => tool.name === 'await_agent_result')!.execute({ id: receipt.invocationId ?? receipt.batchId });
}
