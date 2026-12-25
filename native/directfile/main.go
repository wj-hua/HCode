// 云文件专用 WebRTC 适配器。单进程只桥接一条有序数据通道与父进程管道，不接收文件路径或账户凭据。
package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"os"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const maxFrame = 64 * 1024

// 标准输出专用于帧，禁止把协商内容或文件内容写入日志。
func readFrame() ([]byte, error) {
	var size uint32
	if err := binary.Read(os.Stdin, binary.BigEndian, &size); err != nil {
		return nil, err
	}
	if size == 0 || size > maxFrame {
		return nil, errors.New("invalid frame")
	}
	payload := make([]byte, size)
	_, err := io.ReadFull(os.Stdin, payload)
	return payload, err
}

func writeFrame(data []byte) error {
	if len(data) == 0 || len(data) > maxFrame {
		return errors.New("invalid frame")
	}
	if err := binary.Write(os.Stdout, binary.BigEndian, uint32(len(data))); err != nil {
		return err
	}
	_, err := os.Stdout.Write(data)
	return err
}

// 只启用物理接口地址上的 UDP，既不提供 TURN，也不接受中继候选。
func newPeer(stun string) (*webrtc.PeerConnection, error) {
	physical, err := newPhysicalNet()
	if err != nil {
		return nil, err
	}
	var settings webrtc.SettingEngine
	settings.SetNet(physical)
	settings.SetIPFilter(physical.allows)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	// 单次 SDP 应答发出后无法补交映射，给慢响应和重传留出时间。
	settings.SetSTUNGatherTimeout(2 * time.Second)
	config := webrtc.Configuration{}
	if stun != "" {
		config.ICEServers = []webrtc.ICEServer{{URLs: []string{stun}}}
	}
	return webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(config)
}

func negotiate(peer *webrtc.PeerConnection, offer string) error {
	if err := peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return err
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		return err
	}
	gathered := webrtc.GatheringCompletePromise(peer)
	if err = peer.SetLocalDescription(answer); err != nil {
		return err
	}
	select {
	case <-gathered:
		return writeFrame([]byte(peer.LocalDescription().SDP))
	case <-time.After(8 * time.Second):
		return errors.New("gather timeout")
	}
}

// 对端断开、重协商出错或父进程关闭管道时，释放该进程全部网络资源。
func run() error {
	initial, err := readFrame()
	if err != nil {
		return err
	}
	var request struct{ Offer, Stun string }
	if err = json.Unmarshal(initial, &request); err != nil {
		return err
	}
	peer, err := newPeer(request.Stun)
	if err != nil {
		return err
	}
	defer peer.Close()
	done := make(chan struct{})
	var stopOnce, channelOnce sync.Once
	stop := func() { stopOnce.Do(func() { close(done) }) }
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateDisconnected {
			stop()
		}
	})
	peer.OnDataChannel(func(channel *webrtc.DataChannel) {
		if channel.Label() != "hcode-file-v1" || !channel.Ordered() || channel.MaxRetransmits() != nil || channel.MaxPacketLifeTime() != nil {
			stop()
			return
		}
		channelOnce.Do(func() {
			channel.OnClose(stop)
			channel.OnMessage(func(message webrtc.DataChannelMessage) {
				if message.IsString || writeFrame(message.Data) != nil {
					stop()
				}
			})
			channel.OnOpen(func() {
				pair, err := peer.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
				if err != nil || pair == nil || pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
					stop()
					return
				}
				if writeFrame(openFrame(pair.Local.Address)) != nil {
					stop()
					return
				}
				go pump(channel, stop)
			})
		})
	})
	if err = negotiate(peer, request.Offer); err != nil {
		return err
	}
	<-done
	return nil
}

// 只报告建连时选中的主机侧地址族。无法识别时沿用原就绪帧，不猜测或发送地址。
func openFrame(address string) []byte {
	ip, err := netip.ParseAddr(address)
	if err != nil {
		return []byte("open")
	}
	if ip.Unmap().Is4() {
		return []byte("open:IPv4")
	}
	return []byte("open:IPv6")
}

func pump(channel *webrtc.DataChannel, stop func()) {
	defer stop()
	for {
		data, err := readFrame()
		if err != nil || channel.Send(data) != nil {
			return
		}
	}
}

func main() {
	if run() != nil {
		os.Exit(1)
	}
}
