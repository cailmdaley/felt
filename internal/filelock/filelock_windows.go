//go:build windows

package filelock

import "os"

// Lock is a no-op advisory lock stub on Windows.
func Lock(path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	return func() { _ = f.Close() }, nil
}

// LockExisting opens an existing lock file without OS flock on Windows.
func LockExisting(path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	return func() { _ = f.Close() }, nil
}

// TryLock is a no-op advisory lock stub on Windows.
func TryLock(path string) (func(), error) {
	return Lock(path)
}
