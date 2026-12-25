// 只验证首帧可见的地址族，不将候选地址传给网页。
package main

import "testing"

func TestOpenFrame(t *testing.T) {
	for address, expected := range map[string]string{
		"2001:db8::1": "open:IPv6", "192.0.2.1": "open:IPv4",
		"::ffff:192.0.2.1": "open:IPv4", "hidden.local": "open",
	} {
		if got := string(openFrame(address)); got != expected {
			t.Errorf("unexpected opening frame %q", got)
		}
	}
}
