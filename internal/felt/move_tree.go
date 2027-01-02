package felt

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// renamePath is os.Rename; tests override it to simulate cross-device moves.
var renamePath = os.Rename

type dirMode struct {
	path string
	perm fs.FileMode
}

// movePath renames src to dst, falling back to a staged copy-and-remove when
// src and dst live on different filesystems (EXDEV). The copy stages into a
// sibling of dst first and renames atomically into place so a failed copy
// never leaves a half-written dst or removes src.
func movePath(src, dst string) error {
	err := renamePath(src, dst)
	if err == nil || !errors.Is(err, syscall.EXDEV) {
		return err
	}
	info, err := os.Lstat(src)
	if err != nil {
		return err
	}
	dstDir := filepath.Dir(dst)
	if info.IsDir() {
		stage, err := os.MkdirTemp(dstDir, ".felt-move-*")
		if err != nil {
			return err
		}
		modes, err := copyTree(src, stage)
		if err != nil {
			cleanupStaging(stage)
			return err
		}
		// Apply original directory modes bottom-up after copying so read-only
		// directories do not block writing children into them.
		for i := len(modes) - 1; i >= 0; i-- {
			if err := os.Chmod(modes[i].path, modes[i].perm); err != nil {
				cleanupStaging(stage)
				return err
			}
		}
		if err := os.Chmod(stage, info.Mode().Perm()); err != nil {
			cleanupStaging(stage)
			return err
		}
		if err := os.Rename(stage, dst); err != nil {
			cleanupStaging(stage)
			return err
		}
		return removeTree(src)
	}
	stageDir, err := os.MkdirTemp(dstDir, ".felt-move-*")
	if err != nil {
		return err
	}
	defer cleanupStaging(stageDir)
	stageEntry := filepath.Join(stageDir, filepath.Base(dst))
	if err := copyEntry(src, stageEntry, info); err != nil {
		return err
	}
	if err := os.Rename(stageEntry, dst); err != nil {
		return err
	}
	return os.Remove(src)
}

func cleanupStaging(root string) {
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			_ = os.Chmod(p, 0o700)
		}
		return nil
	})
	_ = os.RemoveAll(root)
}

func removeTree(root string) error {
	if err := os.RemoveAll(root); err == nil {
		return nil
	}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			_ = os.Chmod(p, 0o700)
		}
		return nil
	})
	return os.RemoveAll(root)
}

func copyTree(srcRoot, dstRoot string) ([]dirMode, error) {
	var modes []dirMode
	err := filepath.WalkDir(srcRoot, func(src string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcRoot, src)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		dst := filepath.Join(dstRoot, rel)
		info, err := os.Lstat(src)
		if err != nil {
			return err
		}
		if info.IsDir() {
			if err := os.MkdirAll(dst, info.Mode().Perm()|0o700); err != nil {
				return err
			}
			modes = append(modes, dirMode{path: dst, perm: info.Mode().Perm()})
			return nil
		}
		return copyEntry(src, dst, info)
	})
	return modes, err
}

func copyEntry(src, dst string, info fs.FileInfo) error {
	mode := info.Mode()
	switch {
	case mode&os.ModeSymlink != 0:
		target, err := os.Readlink(src)
		if err != nil {
			return err
		}
		return os.Symlink(target, dst)
	case mode.IsRegular():
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode.Perm())
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			_ = out.Close()
			return err
		}
		if err := out.Sync(); err != nil {
			_ = out.Close()
			return err
		}
		if err := out.Close(); err != nil {
			return err
		}
		_ = os.Chtimes(dst, info.ModTime(), info.ModTime())
		return nil
	default:
		return fmt.Errorf("cannot move special file %s across filesystems", src)
	}
}
