//go:build !unix

package felt

import (
	"os"
	"path/filepath"
)

func openDirFD(string) (int, error) { return -1, nil }

func closeDirFD(int) {}

func lstatRel(_ int, root, rel string) (fileStamp, bool, bool, error) {
	p := root
	if rel != "" {
		p = filepath.Join(root, filepath.FromSlash(rel))
	}
	info, err := os.Lstat(p)
	if err != nil {
		return fileStamp{}, false, false, err
	}
	mt := info.ModTime()
	stamp := fileStamp{
		MtimeSec:  mt.Unix(),
		MtimeNsec: int32(mt.Nanosecond()),
		CtimeSec:  mt.Unix(),
		CtimeNsec: int32(mt.Nanosecond()),
		Size:      info.Size(),
		Mode:      uint32(info.Mode()),
	}
	return stamp, info.IsDir(), info.Mode().IsRegular(), nil
}
