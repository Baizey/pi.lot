/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_SCAN_TREE_H
#define PILOT_SCAN_TREE_H

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>

static inline bool scan_trusted(const struct stat *st)
{
	return st->st_uid == 0 && !(st->st_mode & 0022);
}

/* Inspect the node without opening a device or blocking on a FIFO. Reject
 * bind mounts too, even when they have the same underlying st_dev.
 */
static inline int scan_child(int parent, const char *name)
{
	const struct open_how how = {
		.flags = O_PATH | O_CLOEXEC,
		.resolve = RESOLVE_NO_XDEV | RESOLVE_NO_SYMLINKS |
			   RESOLVE_NO_MAGICLINKS | RESOLVE_BENEATH,
	};
	return syscall(SYS_openat2, parent, name, &how, sizeof(how));
}

/* The destination and all its ancestors must remain under operator control.
 * The final directory may belong to the user. Never accept a path from a
 * worker or resolve a user-controlled symlink in the privileged broker.
 */
static inline int scan_open_root(const char *source)
{
	static const char *const reserved[] = {
		"bin", "boot", "dev", "etc", "lib", "lib64", "proc", "root",
		"run", "sbin", "sys", "tmp", "usr", "var",
	};
	size_t length = strlen(source);
	if (length < 2 || length >= PATH_MAX || source[0] != '/' ||
	    strspn(source, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./-") != length)
		return -1;
	char path[PATH_MAX];
	memcpy(path, source + 1, length);
	char *rest = path, *name;
	int fd = open("/", O_DIRECTORY | O_PATH | O_CLOEXEC);
	if (fd < 0)
		return -1;
	struct statfs fs;
	if (fstatfs(fd, &fs) || fs.f_type != EXT4_SUPER_MAGIC)
		goto failed;
	while ((name = strsep(&rest, "/"))) {
		struct stat st;
		if (!*name || !strcmp(name, ".") || !strcmp(name, "..") ||
		    fstat(fd, &st) || !S_ISDIR(st.st_mode) || !scan_trusted(&st))
			goto failed;
		if (name == path)
			for (size_t i = 0; i < sizeof(reserved) / sizeof(*reserved); ++i)
				if (!strcmp(name, reserved[i]))
					goto failed;
		int next = scan_child(fd, name);
		if (next < 0)
			goto failed;
		close(fd);
		fd = next;
	}
	return fd;
failed:
	close(fd);
	return -1;
}

/* A zero UID selects the frozen profile. Only the unprivileged supervisor
 * may inspect the contents of a mutable tree. Require actual owner access
 * on its root even when the caller checking just that root is privileged.
 */
static inline bool scan_entry(int fd, uid_t uid, unsigned depth, bool *directory)
{
	const unsigned mask = STATX_TYPE | STATX_MODE | STATX_UID | STATX_NLINK;
	struct statx st;
	if (statx(fd, "", AT_EMPTY_PATH, mask, &st) || (st.stx_mask & mask) != mask ||
	    (st.stx_attributes & STATX_ATTR_ENCRYPTED) || (st.stx_mode & 07022) ||
	    (st.stx_uid != uid && (!depth || st.stx_uid != 0)))
		return false;
	*directory = S_ISDIR(st.stx_mode);
	if (!*directory && (!depth || !S_ISREG(st.stx_mode) || st.stx_nlink != 1))
		return false;
	if (!uid)
		return !(st.stx_mode & 0200);
	if (st.stx_uid == uid) {
		mode_t need = *directory ? 0500 : 0400;
		return (st.stx_mode & need) == need;
	}
	/* A root-owned child may have ACLs. Check as the actual user. */
	return !syscall(SYS_faccessat2, fd, "", *directory ? R_OK | X_OK : R_OK,
			AT_EMPTY_PATH | AT_EACCESS);
}

static inline bool scan_root(const char *source, uid_t uid)
{
	int fd = scan_open_root(source);
	if (fd < 0)
		return false;
	bool directory;
	bool valid = uid && scan_entry(fd, uid, 0, &directory);
	close(fd);
	return valid;
}

/* Consume the O_PATH descriptor, keeping only one open stream per parent.
 * This is a compatibility check. The kernel still checks the current path,
 * permissions and policy on the actual operations, including retained I/O.
 */
static inline bool scan_walk(int fd, uid_t uid, size_t length, unsigned depth,
			     const atomic_bool *cancelled)
{
	bool directory;
	bool valid = scan_entry(fd, uid, depth, &directory);
	if (!valid || !directory || depth >= 128) {
		close(fd);
		return valid && !directory;
	}
	int dir = openat(fd, ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
	close(fd);
	if (dir < 0)
		return false;
	DIR *stream = fdopendir(dir);
	if (!stream) {
		close(dir);
		return false;
	}
	valid = false;
	while (!cancelled || !atomic_load_explicit(cancelled, memory_order_relaxed)) {
		errno = 0;
		struct dirent *entry = readdir(stream);
		if (!entry) {
			valid = errno == 0;
			break;
		}
		const char *name = entry->d_name;
		if (!strcmp(name, ".") || !strcmp(name, ".."))
			continue;
		/* Restrict names to a lossless subset of the policy protocol. */
		const unsigned char *p = (const unsigned char *)name;
		while (*p >= 32 && *p <= 126)
			++p;
		size_t next = length + 1 + (p - (const unsigned char *)name);
		if (*p || next >= PATH_MAX)
			break;
		int item = scan_child(dir, name);
		if (item < 0 || !scan_walk(item, uid, next, depth + 1, cancelled))
			break;
	}
	return !closedir(stream) && valid;
}

static inline bool scan_tree(const char *source, uid_t uid, const char *target,
			     const atomic_bool *cancelled)
{
	if (uid && (getuid() != uid || geteuid() != uid))
		return false;
	int fd = scan_open_root(source);
	if (fd < 0)
		return false;
	/* Walking an entire checkout for a single-file query costs more
	 * than FUSE. Resolve the target without traversing links or mounts.
	 */
	if (target && strcmp(target, ".")) {
		int child = scan_child(fd, target);
		struct stat st;
		bool directory = child >= 0 && !fstat(child, &st) && S_ISDIR(st.st_mode);
		if (child >= 0)
			close(child);
		if (!directory) {
			close(fd);
			return false;
		}
	}
	return scan_walk(fd, uid, strlen(source), 0, cancelled);
}

#endif
