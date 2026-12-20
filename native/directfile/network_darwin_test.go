// 本地验证套接字的实际物理接口，不连接公网或依赖 STUN。
package main

import (
	"golang.org/x/sys/unix"
	"net"
	"testing"
)

func TestBoundInterface(t *testing.T) {
	physical, err := newPhysicalNet()
	if err != nil {
		t.Fatal(err)
	}
	conn, err := physical.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	raw, err := conn.(*net.UDPConn).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var actual int
	var readErr error
	err = raw.Control(func(fd uintptr) {
		actual, readErr = unix.GetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF)
	})
	if err != nil || readErr != nil || actual != physical.device.Index {
		t.Fatalf("UDP 未绑定到所选物理接口: %v %v", err, readErr)
	}
	if _, err = physical.ListenUDP("udp6", nil); err == nil {
		t.Fatal("不应启用未验证的 IPv6 出口")
	}
}
