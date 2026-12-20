// 仅给本次直传的 IPv4 UDP 套接字指定物理接口，不修改系统路由或代理。
package main

import (
	"context"
	"errors"
	"net"
	"regexp"
	"syscall"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/unix"
)

type physicalNet struct {
	transport.Net
	device *net.Interface
	ip     net.IP
}

// en 接口按系统枚举顺序选取，虚拟隧道及无 IPv4 的接口不参与。
func newPhysicalNet() (*physicalNet, error) {
	base, err := stdnet.NewNet()
	if err != nil {
		return nil, err
	}
	devices, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	hardware := regexp.MustCompile(`^en[0-9]+$`)
	for _, device := range devices {
		if !hardware.MatchString(device.Name) || device.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := device.Addrs()
		if err != nil {
			return nil, err
		}
		for _, addr := range addresses {
			ip, _, err := net.ParseCIDR(addr.String())
			if err == nil && ip.To4() != nil && ip.IsGlobalUnicast() {
				return &physicalNet{base, &device, ip.To4()}, nil
			}
		}
	}
	return nil, errors.New("no physical IPv4 interface")
}

// ICE 的 host 和 srflx 收集都经 ListenUDP，必须先绑定再发送首包。
func (physical *physicalNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	if network != "udp4" && network != "udp" {
		return nil, errors.New("IPv4 only")
	}
	local := net.UDPAddr{IP: physical.ip}
	if addr != nil {
		local.Port = addr.Port
	}
	config := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var bindErr error
		if err := raw.Control(func(fd uintptr) {
			bindErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, physical.device.Index)
		}); err != nil {
			return err
		}
		return bindErr
	}}
	socket, err := config.ListenPacket(context.Background(), "udp4", local.String())
	if err != nil {
		return nil, err
	}
	return socket.(*net.UDPConn), nil
}
