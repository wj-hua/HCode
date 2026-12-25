// 本地验证套接字的实际物理接口与地址筛选，不连接公网或依赖 STUN。
package main

import (
	"net"
	"net/netip"
	"testing"

	"golang.org/x/sys/unix"
)

// 每个候选地址都要绑定到自己所属的接口。没有公网 IPv6 的机器只覆盖 IPv4。
func TestBoundInterface(t *testing.T) {
	physical, err := newPhysicalNet()
	if err != nil {
		t.Fatal(err)
	}
	for address, expected := range physical.interfaces {
		conn, err := physical.ListenUDP("udp", &net.UDPAddr{IP: address.AsSlice()})
		if err != nil {
			t.Fatal(err)
		}
		raw, err := conn.(*net.UDPConn).SyscallConn()
		if err != nil {
			t.Fatal(err)
		}
		level, option := unix.IPPROTO_IP, unix.IP_BOUND_IF
		if address.Is6() {
			level, option = unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF
		}
		var actual int
		var readErr error
		err = raw.Control(func(fd uintptr) {
			actual, readErr = unix.GetsockoptInt(int(fd), level, option)
		})
		conn.Close()
		if err != nil || readErr != nil || actual != expected {
			t.Fatalf("UDP 未绑定到所属物理接口: %v %v", err, readErr)
		}
	}
}

func TestRejectsOtherAddresses(t *testing.T) {
	physical, err := newPhysicalNet()
	if err != nil {
		t.Fatal(err)
	}
	for _, addr := range []*net.UDPAddr{nil, {}, {IP: net.IPv4zero}, {IP: net.IPv6unspecified}, {IP: net.IPv6loopback}} {
		if conn, err := physical.ListenUDP("udp", addr); err == nil {
			conn.Close()
			t.Fatalf("不应监听非物理接口地址: %v", addr)
		}
	}
}

func TestUsableAddress(t *testing.T) {
	cases := map[string]bool{
		"192.168.1.2": true, "169.254.1.2": false, "127.0.0.1": false,
		"2001:db8::1": true, "fe80::1": false, "fd00::1": false, "::1": false,
	}
	for address, expected := range cases {
		if usable(netip.MustParseAddr(address)) != expected {
			t.Errorf("%s 的可用性应为 %v", address, expected)
		}
	}
}

// 模拟代理返回的地址，确保非代理网段和用户显式指定的本地服务仍可用。
type stunResolver struct {
	*physicalNet
	ip net.IP
}

func (resolver stunResolver) ResolveUDPAddr(network, address string) (*net.UDPAddr, error) {
	return &net.UDPAddr{IP: resolver.ip, Port: 3478}, nil
}

func TestSTUNProxyResolution(t *testing.T) {
	for _, test := range []struct {
		host, ip string
		skip     bool
	}{
		{"stun.example.test", "198.18.1.122", true},
		{"stun.example.test", "198.19.255.255", true},
		{"stun.example.test", "198.20.0.1", false},
		{"stun.example.test", "192.168.1.1", false},
		{"198.18.0.10", "198.18.0.10", false},
	} {
		physical := &physicalNet{Net: stunResolver{ip: net.ParseIP(test.ip)}}
		_, err := physical.ResolveUDPAddr("udp4", net.JoinHostPort(test.host, "3478"))
		if (err != nil) != test.skip {
			t.Errorf("host=%s ip=%s skip=%v err=%v", test.host, test.ip, test.skip, err)
		}
	}
}
