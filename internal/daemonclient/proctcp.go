package daemonclient

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// ListeningTCP returns the LISTEN rows of /proc/net/tcp{,6}.
func ListeningTCP(procRoot string) ([]TCPRow, error) {
	rows, err := readTCPRows(procRoot)
	if err != nil {
		return nil, err
	}
	return listeningRows(rows), nil
}

func listeningRows(rows []TCPRow) []TCPRow {
	return slices.DeleteFunc(rows, func(row TCPRow) bool { return row.State != "0A" })
}

func readTCPRows(procRoot string) ([]TCPRow, error) {
	var rows []TCPRow
	read := false
	for _, name := range []string{"tcp", "tcp6"} {
		data, err := os.ReadFile(filepath.Join(procRoot, "net", name))
		if err != nil {
			continue
		}
		read = true
		rows = append(rows, parseTCPRows(string(data))...)
	}
	if !read {
		return nil, fmt.Errorf("no readable %s/net/tcp or tcp6", procRoot)
	}
	return rows, nil
}

type TCPRow struct {
	Address       string
	Port          int
	RemoteAddress string
	RemotePort    int
	State         string
	UID           int
	Inode         string
}

// parseTCPRows reads rows from /proc/net/tcp or tcp6. Addresses are hex
// in host byte order, one 32-bit word at a time.
func parseTCPRows(data string) []TCPRow {
	var rows []TCPRow
	sc := bufio.NewScanner(strings.NewReader(data))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 10 {
			continue
		}
		address, port, ok := parseProcEndpoint(f[1])
		if !ok {
			continue
		}
		remoteAddress, remotePort, ok := parseProcEndpoint(f[2])
		if !ok {
			continue
		}
		uid, err := strconv.Atoi(f[7])
		if err != nil {
			continue
		}
		rows = append(rows, TCPRow{
			Address: address, Port: port, RemoteAddress: remoteAddress, RemotePort: remotePort,
			State: f[3], UID: uid, Inode: f[9],
		})
	}
	return rows
}

func parseProcEndpoint(endpoint string) (string, int, bool) {
	hexAddr, hexPort, ok := strings.Cut(endpoint, ":")
	if !ok {
		return "", 0, false
	}
	port, err := strconv.ParseInt(hexPort, 16, 32)
	if err != nil || port < 0 || port > 65535 {
		return "", 0, false
	}
	address := net.ParseIP(decodeProcAddr(hexAddr))
	if address == nil {
		return "", 0, false
	}
	if v4 := address.To4(); v4 != nil {
		address = v4
	}
	return address.String(), int(port), true
}

func decodeProcAddr(h string) string {
	raw, err := hex.DecodeString(h)
	if err != nil || (len(raw) != 4 && len(raw) != 16) {
		return h
	}
	// /proc prints each 32-bit address word in host byte order; write it in
	// network order for net.IP.
	ip := make(net.IP, len(raw))
	for w := 0; w < len(raw); w += 4 {
		binary.BigEndian.PutUint32(ip[w:w+4], binary.NativeEndian.Uint32(raw[w:w+4]))
	}
	return ip.String()
}
