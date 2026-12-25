// 仅给本次直传的 UDP 套接字指定物理接口，不修改系统路由或代理。
package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"regexp"
	"syscall"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/unix"
)

// 虚拟隧道、网桥和热点接口不使用 en 前缀，因此不会参与直连。
var physicalName = regexp.MustCompile(`^en[0-9]+$`)

// IPv6 只取全球单播段，排除链路本地和隧道常用的 ULA 地址。
var globalIPv6 = netip.MustParsePrefix("2000::/3")

// 代理常用的基准测试地址段。仅检查域名解析结果，不改写用户指定的 IP。
var proxyRange = netip.MustParsePrefix("198.18.0.0/15")

type physicalNet struct {
	transport.Net
	// 本机可用地址到所属接口序号的映射，也是 ICE 收集候选的白名单。
	interfaces map[netip.Addr]int
}

func usable(ip netip.Addr) bool {
	if ip.Is4() {
		return ip.IsGlobalUnicast()
	}
	return globalIPv6.Contains(ip)
}

// 收集全部已启用物理接口的地址。只取首个接口会在多网卡时选中没有外网的一块。
func newPhysicalNet() (*physicalNet, error) {
	base, err := stdnet.NewNet()
	if err != nil {
		return nil, err
	}
	devices, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	interfaces := map[netip.Addr]int{}
	for _, device := range devices {
		if !physicalName.MatchString(device.Name) || device.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := device.Addrs()
		if err != nil {
			return nil, err
		}
		for _, address := range addresses {
			prefix, err := netip.ParsePrefix(address.String())
			if err == nil && usable(prefix.Addr()) {
				interfaces[prefix.Addr()] = device.Index
			}
		}
	}
	if len(interfaces) == 0 {
		return nil, errors.New("no physical address")
	}
	return &physicalNet{base, interfaces}, nil
}

func (physical *physicalNet) index(ip net.IP) (int, bool) {
	address, ok := netip.AddrFromSlice(ip)
	if !ok {
		return 0, false
	}
	index, ok := physical.interfaces[address.Unmap()]
	return index, ok
}

func (physical *physicalNet) allows(ip net.IP) bool {
	_, ok := physical.index(ip)
	return ok
}

// 全球单播 IPv6 本身就是对端可见的地址，无需再向 STUN 查询，避免服务不可达时拖慢协商。
func (physical *physicalNet) ResolveUDPAddr(network, address string) (*net.UDPAddr, error) {
	if network == "udp6" {
		return nil, errors.New("STUN is IPv4 only")
	}
	server, err := physical.Net.ResolveUDPAddr(network, address)
	if err != nil {
		return nil, err
	}
	// 绑定物理口的套接字无法交给 TUN 还原 fake-ip。只跳过这次映射，保留全部本机候选。
	ip, ok := netip.AddrFromSlice(server.IP)
	if ok && proxyRange.Contains(ip.Unmap()) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && net.ParseIP(host) == nil {
			return nil, errors.New("STUN hostname resolved to a proxy address")
		}
	}
	return server, nil
}

// ICE 的 host 和 srflx 收集都经 ListenUDP，必须先绑定接口再发送首包，否则会走系统路由进入代理隧道。
func (physical *physicalNet) ListenUDP(_ string, addr *net.UDPAddr) (transport.UDPConn, error) {
	if addr == nil {
		return nil, errors.New("address required")
	}
	index, ok := physical.index(addr.IP)
	if !ok {
		return nil, errors.New("not a physical address")
	}
	network, level, option := "udp4", unix.IPPROTO_IP, unix.IP_BOUND_IF
	if addr.IP.To4() == nil {
		network, level, option = "udp6", unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF
	}
	config := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var bindErr error
		if err := raw.Control(func(fd uintptr) {
			bindErr = unix.SetsockoptInt(int(fd), level, option, index)
		}); err != nil {
			return err
		}
		return bindErr
	}}
	socket, err := config.ListenPacket(context.Background(), network, addr.String())
	if err != nil {
		return nil, err
	}
	return socket.(*net.UDPConn), nil
}
