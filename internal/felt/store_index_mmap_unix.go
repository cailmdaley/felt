//go:build unix

package felt

import (
	"os"

	"golang.org/x/sys/unix"
)

// mmapReadOnly maps path into read-only memory. Returning an unmap cleanup
// keeps the file descriptor closed immediately while the mapping stays valid
// across concurrent atomic renames of path.
func mmapReadOnly(path string) ([]byte, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	size := info.Size()
	if size == 0 {
		return nil, func() {}, nil
	}
	data, err := unix.Mmap(int(f.Fd()), 0, int(size), unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		return nil, nil, err
	}
	return data, func() { _ = unix.Munmap(data) }, nil
}
