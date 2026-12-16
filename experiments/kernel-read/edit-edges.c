// SPDX-License-Identifier: GPL-2.0-only
/* Disposable edit guest only. Compare the view with its ext4 backing. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/xattr.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "edit-edges:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

#define ROOT "/trees/edit"
static const char payload[] = "file\0bytes\xff";

static void check_volume(int fd, const char *path)
{
	const int required = ST_NOSUID | ST_NODEV | ST_NOEXEC;
	struct statfs view, actual;

	CHECK(statfs(path, &actual) == 0 && actual.f_type == EXT4_SUPER_MAGIC);
	CHECK((fd < 0 ? statfs(".", &view) : fstatfs(fd, &view)) == 0);
	CHECK(view.f_type == 0x50494c54 && (view.f_flags & (required | ST_RDONLY)) == required);
	CHECK(memcmp(&view.f_fsid, &actual.f_fsid, sizeof(view.f_fsid)) != 0);
	CHECK(view.f_bsize == actual.f_bsize && view.f_frsize == actual.f_frsize);
	CHECK(view.f_blocks == actual.f_blocks && view.f_files == actual.f_files);
	CHECK(view.f_namelen == actual.f_namelen);
	/* Free counts can change between the two calls. */
	CHECK(view.f_bavail > 0 && view.f_bavail <= view.f_bfree && view.f_bfree <= view.f_blocks);
	CHECK(view.f_ffree > 0 && view.f_ffree <= view.f_files);
}

static void check_mode(int fd, const char *lower, const struct stat *original, mode_t mode)
{
	struct stat view, actual;

	CHECK(fstat(fd, &view) == 0 && lstat(lower, &actual) == 0);
	CHECK(actual.st_dev == original->st_dev && actual.st_ino == original->st_ino);
	CHECK(view.st_dev != actual.st_dev && view.st_ino == actual.st_ino);
	CHECK(actual.st_mode == ((original->st_mode & S_IFMT) | mode) && view.st_mode == actual.st_mode);
	CHECK(view.st_uid == getuid() && actual.st_uid == view.st_uid);
	CHECK(view.st_gid == getgid() && actual.st_gid == view.st_gid);
}

static void check_permissions(int fd, const char *path, const char *lower, mode_t initial, mode_t changed)
{
	struct stat original;

	CHECK(lstat(lower, &original) == 0);
	check_mode(fd, lower, &original, initial);
	CHECK(fchmod(fd, changed) == 0);
	check_mode(fd, lower, &original, changed);
	CHECK(fchown(fd, getuid(), getgid()) == 0);
	check_mode(fd, lower, &original, changed);
	CHECK(fchmod(fd, changed | S_ISUID) < 0);
	CHECK(fchmod(fd, changed | S_ISGID) < 0);
	CHECK(fchmod(fd, changed | S_ISVTX) < 0);
	CHECK(fchown(fd, 0, getgid()) < 0);
	CHECK(fchown(fd, getuid(), 0) < 0);
	check_mode(fd, lower, &original, changed);
	CHECK(chmod(path, initial) == 0);
	check_mode(fd, lower, &original, initial);
}

static void check_root(void)
{
	struct stat original;
	int fd = open(".", O_RDONLY | O_DIRECTORY);

	CHECK(fd >= 0 && lstat(ROOT, &original) == 0);
	CHECK(fchmod(fd, 0755) < 0 && chmod(".", 0755) < 0);
	check_mode(fd, ROOT, &original, 0700);
	CHECK(close(fd) == 0);
}

static void check_attrs(int fd, const char *path, const char *lower)
{
	const char name[] = "user.pilot-test";
	const char *blocked[] = {"security.pilot-test", "trusted.pilot-test", "system.pilot-test"};
	char buf[128];

	CHECK(fsetxattr(fd, name, "x", 1, XATTR_REPLACE) < 0 && errno == ENODATA);
	CHECK(fsetxattr(fd, name, "x", 1, 0x40) < 0 && errno == EINVAL);
	CHECK(fsetxattr(fd, name, "x", 1, XATTR_CREATE) == 0);
	CHECK(fsetxattr(fd, name, "y", 1, XATTR_CREATE) < 0 && errno == EEXIST);
	CHECK(setxattr(path, name, payload, sizeof(payload), XATTR_REPLACE) == 0);
	CHECK(fgetxattr(fd, name, NULL, 0) == sizeof(payload));
	CHECK(fgetxattr(fd, name, buf, 1) < 0 && errno == ERANGE);
	CHECK(fgetxattr(fd, name, buf, sizeof(buf)) == sizeof(payload));
	CHECK(!memcmp(buf, payload, sizeof(payload)));
	CHECK(getxattr(lower, name, buf, sizeof(buf)) == sizeof(payload));
	CHECK(!memcmp(buf, payload, sizeof(payload)));
	for (size_t i = 0; i < sizeof(blocked) / sizeof(*blocked); i++) {
		CHECK(fsetxattr(fd, blocked[i], "x", 1, XATTR_CREATE) < 0);
		CHECK(fremovexattr(fd, blocked[i]) < 0);
	}
	CHECK(flistxattr(fd, NULL, 0) == sizeof(name));
	CHECK(flistxattr(fd, buf, sizeof(name) - 1) < 0 && errno == ERANGE);
	CHECK(listxattr(path, buf, sizeof(buf)) == sizeof(name));
	CHECK(!memcmp(buf, name, sizeof(name)));
	CHECK(fremovexattr(fd, name) == 0);
	CHECK(fsetxattr(fd, name, "", 0, XATTR_CREATE) == 0);
	CHECK(fgetxattr(fd, name, NULL, 0) == 0);
	CHECK(getxattr(lower, name, buf, sizeof(buf)) == 0);
	CHECK(fremovexattr(fd, name) == 0);
	CHECK(flistxattr(fd, NULL, 0) == 0);
	CHECK(getxattr(lower, name, NULL, 0) < 0 && errno == ENODATA);
}

static void check_times(int fd, const char *path, const char *lower)
{
	struct timespec times[] = {{1700000000, 123456789}, {1700000001, 234567890}};
	struct stat view, actual;

	CHECK(utimensat(AT_FDCWD, path, times, 0) == 0);
	CHECK(fstat(fd, &view) == 0 && stat(lower, &actual) == 0);
	CHECK(view.st_atim.tv_sec == times[0].tv_sec && view.st_atim.tv_nsec == times[0].tv_nsec);
	CHECK(view.st_mtim.tv_sec == times[1].tv_sec && view.st_mtim.tv_nsec == times[1].tv_nsec);
	CHECK(actual.st_atim.tv_sec == view.st_atim.tv_sec && actual.st_atim.tv_nsec == view.st_atim.tv_nsec);
	CHECK(actual.st_mtim.tv_sec == view.st_mtim.tv_sec && actual.st_mtim.tv_nsec == view.st_mtim.tv_nsec);
	times[0].tv_nsec = UTIME_OMIT;
	times[1].tv_sec++;
	CHECK(futimens(fd, times) == 0 && stat(lower, &actual) == 0);
	CHECK(actual.st_atim.tv_sec == view.st_atim.tv_sec && actual.st_atim.tv_nsec == view.st_atim.tv_nsec);
	CHECK(actual.st_mtim.tv_sec == times[1].tv_sec && actual.st_mtim.tv_nsec == times[1].tv_nsec);
	CHECK(fstat(fd, &view) == 0);
	CHECK(actual.st_mtim.tv_sec == view.st_mtim.tv_sec && actual.st_mtim.tv_nsec == view.st_mtim.tv_nsec);
}

static void transfer(int src, int dst)
{
	int channel[2];
	off_t from = 1, to = 0;
	char buf[sizeof(payload)];

	CHECK(pipe(channel) == 0);
	CHECK(write(channel[1], payload, sizeof(payload)) == sizeof(payload));
	CHECK(close(channel[1]) == 0);
	CHECK(splice(channel[0], NULL, src, NULL, sizeof(payload), 0) == sizeof(payload));
	CHECK(close(channel[0]) == 0);
	CHECK(copy_file_range(src, &from, dst, &to, sizeof(payload), 0) == sizeof(payload) - 1);
	CHECK(from == sizeof(payload) && to == sizeof(payload) - 1);
	CHECK(lseek(src, 0, SEEK_CUR) == sizeof(payload) && lseek(dst, 0, SEEK_CUR) == 0);
	CHECK(read(dst, buf, sizeof(buf)) == sizeof(payload) - 1);
	CHECK(!memcmp(buf, payload + 1, sizeof(payload) - 1));
}

static void check_stale(int fd)
{
	struct statfs fs;
	struct stat st;

	CHECK(fstatfs(fd, &fs) < 0 && (errno == ESTALE || errno == ENOENT || errno == EACCES));
	CHECK(fstat(fd, &st) < 0 && (errno == ESTALE || errno == ENOENT || errno == EACCES));
	CHECK(fsync(fd) < 0);
	CHECK(fchmod(fd, 0640) < 0);
	CHECK(fchown(fd, getuid(), getgid()) < 0);
}

static void check_rmdir(void)
{
	const char lower[] = ROOT "/edge/dest";
	char name[NAME_MAX + 2];
	struct stat original, current, parent;
	int old = open("dest", O_RDONLY | O_DIRECTORY);

	CHECK(old >= 0 && lstat(lower, &original) == 0 && stat(".", &parent) == 0);
	CHECK(rmdir("dest") == 0);
	CHECK(lstat(lower, &current) < 0 && errno == ENOENT);
	CHECK(stat(".", &current) == 0 && current.st_nlink + 1 == parent.st_nlink);
	CHECK(rmdir("dest") < 0 && errno == ENOENT);

	/* An open descriptor keeps the old inode alive. Reusing the name
	 * must not redirect operations to the new directory or its children.
	 */
	CHECK(mkdir("dest", 0700) == 0 && mkdir("dest/kept", 0700) == 0);
	CHECK(lstat(lower, &current) == 0 && current.st_ino != original.st_ino);
	check_stale(old);
	CHECK(fchdir(old) < 0);
	CHECK(unlinkat(old, "kept", AT_REMOVEDIR) < 0);
	CHECK(mkdirat(old, "unexpected", 0700) < 0);
	CHECK(close(old) == 0);
	CHECK(rmdir("dest") < 0 && errno == ENOTEMPTY);
	CHECK(lstat(ROOT "/edge/dest/kept", &original) == 0 && S_ISDIR(original.st_mode));
	CHECK(rmdir("dest/kept") == 0);

	CHECK(chmod(ROOT "/edge", 0500) == 0);
	CHECK(rmdir("dest") < 0 && (errno == EACCES || errno == EPERM));
	CHECK(chmod(ROOT "/edge", 01700) == 0);
	CHECK(rmdir("dest") < 0 && (errno == EACCES || errno == EPERM));
	CHECK(chmod(ROOT "/edge", 0700) == 0);
	CHECK(chmod(lower, 01700) == 0);
	CHECK(rmdir("dest") < 0 && (errno == EACCES || errno == EPERM));
	CHECK(lstat(lower, &original) == 0 && original.st_ino == current.st_ino);
	CHECK(chmod(lower, 0700) == 0);

	/* A name one byte too long must never be truncated to a real target. */
	memset(name, 'd', NAME_MAX + 1);
	name[NAME_MAX] = '\0';
	CHECK(mkdir(name, 0700) == 0);
	name[NAME_MAX] = 'x';
	name[NAME_MAX + 1] = '\0';
	CHECK(rmdir(name) < 0 && errno == ENAMETOOLONG);
	name[NAME_MAX] = '\0';
	CHECK(rmdir(name) == 0);
}

static void check_stale_tree(int dir, int child)
{
	char byte;

	check_stale(dir);
	check_stale(child);
	CHECK(fchdir(dir) < 0 && errno == EACCES);
	CHECK(openat(dir, "item", O_RDONLY) < 0);
	CHECK(fsetxattr(dir, "user.pilot-test", "x", 1, 0) < 0);
	CHECK(futimens(dir, NULL) < 0);
	CHECK(pread(child, &byte, 1, 0) < 0 && pwrite(child, "x", 1, 0) < 0);
}

static void check_item(const char *path, ino_t ino)
{
	struct stat st;
	char buf[sizeof(payload)];
	int fd = open(path, O_RDONLY);

	CHECK(fd >= 0 && fstat(fd, &st) == 0 && st.st_ino == ino && st.st_size == sizeof(buf));
	CHECK((st.st_mode & 07777) == 0600 && st.st_uid == getuid() && st.st_gid == getgid());
	CHECK(read(fd, buf, sizeof(buf)) == sizeof(buf) && !memcmp(buf, payload, sizeof(buf)));
	CHECK(close(fd) == 0);
}

static void move_tree(int dir, ino_t ino)
{
	const char moved[] = "../edge-moved";
	struct stat before, after;
	int child = openat(dir, "item", O_RDWR);

	CHECK(child >= 0 && fstat(dir, &before) == 0);
	CHECK(rename("dest", "dest/loop") < 0 && errno == EINVAL);
	CHECK(rename("dest", moved) == 0);
	CHECK(stat("dest", &after) < 0 && errno == ENOENT);
	CHECK(stat(moved, &after) == 0 && after.st_ino == before.st_ino);
	check_item("../edge-moved/item", ino);
	check_stale_tree(dir, child);
	check_item(ROOT "/edge-moved/item", ino);
	CHECK(lstat(ROOT "/edge-moved", &after) == 0 && after.st_ino == before.st_ino &&
	      (after.st_mode & 07777) == 0700);

	/* The two siblings now give us empty and populated directory targets. */
	CHECK(rename("../edge", moved) < 0 && (errno == ENOTEMPTY || errno == EEXIST));
	CHECK(renameat2(AT_FDCWD, moved, AT_FDCWD, "../edge", RENAME_EXCHANGE) < 0);
	CHECK(renameat2(AT_FDCWD, moved, AT_FDCWD, "../edge", RENAME_NOREPLACE) < 0 && errno == EEXIST);
	CHECK(renameat2(AT_FDCWD, moved, AT_FDCWD, "dest", RENAME_NOREPLACE) == 0);
	CHECK(stat(moved, &after) < 0 && errno == ENOENT);
	CHECK(stat("dest", &after) == 0 && after.st_ino == before.st_ino);
	/* The old child must stay retired even when its lower pathname matches again. */
	check_stale_tree(dir, child);
	CHECK(lstat(ROOT "/edge/dest", &after) == 0 && after.st_ino == before.st_ino &&
	      (after.st_mode & 07777) == 0700);
	check_item("dest/item", ino);
	check_item(ROOT "/edge/dest/item", ino);
	CHECK(close(child) == 0 && close(dir) == 0);
}

int main(int argc, char **argv)
{
	struct stat before, after;

	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	check_volume(-1, ROOT);
	check_root();
	umask(0077);
	CHECK(mkdir("edge", 0700) == 0 && chdir("edge") == 0);
	CHECK(mkdir("dest", 0700) == 0);
	CHECK(mkdir("dest", 0700) < 0 && errno == EEXIST);
	check_rmdir();
	int dir = open("dest", O_RDONLY | O_DIRECTORY);
	int src = open("source", O_RDWR | O_CREAT | O_EXCL, 0600);
	int dst = open("dest/item", O_RDWR | O_CREAT | O_EXCL, 0600);
	CHECK(dir >= 0 && src >= 0 && dst >= 0);
	check_permissions(src, "source", ROOT "/edge/source", 0600, 0644);
	check_permissions(dir, "dest", ROOT "/edge/dest", 0700, 0755);
	transfer(src, dst);
	check_volume(src, ROOT "/edge/source");
	check_volume(dir, ROOT "/edge/dest");
	check_attrs(src, "source", ROOT "/edge/source");
	check_attrs(dir, "dest", ROOT "/edge/dest");
	check_times(src, "source", ROOT "/edge/source");
	check_times(dir, "dest", ROOT "/edge/dest");
	CHECK(fsync(src) == 0 && fstat(src, &before) == 0);
	CHECK(renameat2(AT_FDCWD, "source", dir, "item", RENAME_NOREPLACE) < 0 && errno == EEXIST);
	CHECK(stat("source", &after) == 0 && after.st_ino == before.st_ino);
	CHECK(fstatat(dir, "item", &after, 0) == 0 && after.st_size == sizeof(payload) - 1);
	CHECK(renameat(AT_FDCWD, "source", dir, "item") == 0 && fsync(dir) == 0);
	CHECK(stat("source", &after) < 0 && errno == ENOENT);
	CHECK(fstatat(dir, "item", &after, 0) == 0 && after.st_ino == before.st_ino);
	check_stale(src);
	check_stale(dst);
	CHECK(close(src) == 0 && close(dst) == 0);
	move_tree(dir, before.st_ino);
	dir = open("dest", O_RDONLY | O_DIRECTORY);
	CHECK(dir >= 0);
	CHECK(renameat2(dir, "item", AT_FDCWD, "returned", RENAME_NOREPLACE) == 0);
	check_item("returned", before.st_ino);
	CHECK(close(dir) == 0 && unlink("returned") == 0);
	CHECK(rmdir("dest") == 0 && chdir("..") == 0 && rmdir("edge") == 0);
	CHECK(lstat(ROOT "/edge", &after) < 0 && errno == ENOENT);
	puts("PASS kernel edit edges");
	return 0;
}
