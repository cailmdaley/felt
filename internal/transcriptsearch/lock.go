package transcriptsearch

import (
	"os"
	"path/filepath"

	"github.com/cailmdaley/felt/internal/filelock"
)

// acquireFileLock takes an exclusive advisory flock on lockPath and returns an
// unlock function. Used to serialize multi-process writes to a ShardStore's
// manifest.json and to a host's push checkpoint file.
func acquireFileLock(lockPath string) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return nil, err
	}
	return filelock.Lock(lockPath)
}
