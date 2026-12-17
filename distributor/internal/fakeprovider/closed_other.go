//go:build !linux

package fakeprovider

import "net"

// clientClosed cannot be told here: a client that closes one connection and opens another may be counted twice.
func clientClosed(net.Conn) bool { return false }
