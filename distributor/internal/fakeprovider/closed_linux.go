package fakeprovider

import (
	"crypto/tls"
	"net"
	"syscall"
)

// clientClosed: the client closed this TCP connection already, whether or not its end was read here yet.
func clientClosed(c net.Conn) bool {
	if t, ok := c.(*tls.Conn); ok {
		c = t.NetConn()
	}
	sc, ok := c.(syscall.Conn)
	if !ok {
		return false
	}
	raw, err := sc.SyscallConn()
	if err != nil {
		return false
	}
	const established = 1 // TCP_ESTABLISHED, in the first byte of the kernel's tcp_info
	state := established
	err = raw.Control(func(fd uintptr) {
		if v, err := syscall.GetsockoptInt(int(fd), syscall.IPPROTO_TCP, syscall.TCP_INFO); err == nil {
			state = v & 0xff
		}
	})
	return err == nil && state != established
}
