//go:build unix

package felt

import (
	"golang.org/x/sys/unix"
)

func openDirFD(dir string) (int, error) {
	return unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
}

func closeDirFD(fd int) {
	if fd >= 0 {
		_ = unix.Close(fd)
	}
}

func lstatRel(rootFD int, _, rel string) (fileStamp, bool, bool, error) {
	name := rel
	if name == "" {
		name = "."
	}
	var st unix.Stat_t
	if err := unix.Fstatat(rootFD, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return fileStamp{}, false, false, err
	}
	stamp := fileStamp{
		MtimeSec:  int64(st.Mtim.Sec),
		MtimeNsec: int32(st.Mtim.Nsec),
		CtimeSec:  int64(st.Ctim.Sec),
		CtimeNsec: int32(st.Ctim.Nsec),
		Size:      st.Size,
		Ino:       uint64(st.Ino),
		Dev:       uint64(st.Dev),
		Mode:      uint32(st.Mode),
	}
	kind := uint32(st.Mode) & unix.S_IFMT
	return stamp, kind == unix.S_IFDIR, kind == unix.S_IFREG, nil
}
