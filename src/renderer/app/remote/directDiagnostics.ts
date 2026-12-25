// 仅为当前直连尝试汇总双方交换的 UDP 候选和耗时。不保留地址、SDP、凭据或节点标识。
type Counts = { ipv6: number; ipv4: number; mapped4: number; mdns: number };

/** 统计已提交的候选行，隐藏地址单列，不能据此推断实际选中的传输路径。 */
function countCandidates(description: string): Counts {
  const counts = { ipv6: 0, ipv4: 0, mapped4: 0, mdns: 0 };
  for (const line of description.split(/\r?\n/)) {
    if (!line.startsWith("a=candidate:")) continue;
    const [, component, protocol, , address, , marker, type] = line.split(/\s+/);
    // 数据通道只用组件 1，主机 SDP 中同地址的 RTCP 组件不应重复计数。
    if (component !== "1" || protocol?.toLowerCase() !== "udp" || marker !== "typ" || !address) continue;
    if (/\.local\.?$/i.test(address)) counts.mdns++;
    else if (address.includes(":")) counts.ipv6++;
    else if (/^\d+(?:\.\d+){3}$/.test(address)) {
      counts.ipv4++;
      if (type === "srflx") counts.mapped4++;
    }
  }
  return counts;
}

export class DirectDiagnostics {
  private readonly start = performance.now();
  private local?: Counts;
  private remote?: Counts;
  private incomplete = false;
  private explicitV6 = false;

  /** mDNS 候选可能隐藏 IPv6，不因看不到明文地址而提前跳过检查。 */
  get canTryBoth() {
    return !!(this.local && (this.local.ipv6 || this.local.mdns) && this.remote?.ipv6 && this.remote.ipv4);
  }

  get elapsed() { return Math.round(performance.now() - this.start); }

  /** 只在确定发送请求、收到有效应答时更新，区分尚未知晓和候选数为零。 */
  sent(offer: string, complete: boolean, explicitV6: boolean) {
    this.local = countCandidates(offer);
    this.incomplete = !complete;
    this.explicitV6 = explicitV6;
  }
  answered(answer: string) { this.remote = countCandidates(answer); }

  summary() {
    const time = this.elapsed + " ms";
    if (!this.local) return "准备协商 · " + time;
    if (!this.remote) return "等待主机应答 · " + time;
    const { local, remote } = this;
    const counts = ["IPv6 " + local.ipv6 + "/" + remote.ipv6, "IPv4 " + local.ipv4 + "/" + remote.ipv4];
    counts.push("IPv4 映射 " + local.mapped4 + "/" + remote.mapped4);
    if (local.mdns || remote.mdns) counts.push("mDNS " + local.mdns + "/" + remote.mdns);
    const notes: string[] = [];
    if (this.incomplete) notes.push("发送时仍在收集");
    if (!local.ipv6 && local.mdns) notes.push("部分本端候选地址已隐藏");
    if (!local.ipv6 && this.explicitV6) notes.push("已配置 IPv6 STUN");
    return [time, "候选（本端/主机）" + counts.join("，"), ...notes].join(" · ");
  }

  failure() {
    return (this.remote ? "等待通道 · " : "") + this.summary();
  }
}
