// Package filelock provides cross-process advisory exclusive file locks.
package filelock

import "errors"

// ErrLocked is returned by TryLock when another process already holds the lock.
var ErrLocked = errors.New("file lock is held by another process")
