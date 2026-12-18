//go:build !windows

package filelock

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// Lock opens or creates path (mode 0600) and blocks until an exclusive
// advisory flock is acquired. Call the returned unlock function to release it.
func Lock(path string) (func(), error) {
	return lockPath(path, os.O_CREATE|os.O_RDWR, syscall.LOCK_EX)
}

// LockExisting opens an existing path (no O_CREATE) and blocks until an
// exclusive advisory flock is acquired. Returns os.ErrNotExist if absent.
func LockExisting(path string) (func(), error) {
	return lockPath(path, os.O_RDWR, syscall.LOCK_EX)
}

// TryLock opens or creates path (mode 0600) and acquires an exclusive
// non-blocking advisory flock. Returns ErrLocked (wrapping syscall.EWOULDBLOCK)
// when another holder currently owns the lock.
func TryLock(path string) (func(), error) {
	return lockPath(path, os.O_CREATE|os.O_RDWR, syscall.LOCK_EX|syscall.LOCK_NB)
}

func lockPath(path string, openFlags int, flockHow int) (func(), error) {
	f, err := os.OpenFile(path, openFlags, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), flockHow); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, fmt.Errorf("%w: %w", ErrLocked, err)
		}
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}
