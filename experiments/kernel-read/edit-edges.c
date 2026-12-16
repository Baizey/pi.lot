// SPDX-License-Identifier: GPL-2.0-only
/* Disposable edit guest only. Compare the view with the real lower file. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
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

static const char lower[] = "/trees/edit/edge/source";
static const char payload[] = "file\0bytes\xff";

static void check_attrs(int fd)
{
	const char name[] = "user.pilot-test";
	const char *blocked[] = {"security.pilot-test", "trusted.pilot-test", "system.pilot-test"};
	char buf[128];

	CHECK(fsetxattr(fd, name, "x", 1, XATTR_REPLACE) < 0 && errno == ENODATA);
	CHECK(fsetxattr(fd, name, "x", 1, 0x40) < 0 && errno == EINVAL);
	CHECK(fsetxattr(fd, name, "x", 1, XATTR_CREATE) == 0);
	CHECK(fsetxattr(fd, name, "y", 1, XATTR_CREATE) < 0 && errno == EEXIST);
	CHECK(setxattr("source", name, payload, sizeof(payload), XATTR_REPLACE) == 0);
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
	CHECK(listxattr("source", buf, sizeof(buf)) == sizeof(name));
	CHECK(!memcmp(buf, name, sizeof(name)));
	CHECK(fremovexattr(fd, name) == 0);
	CHECK(fsetxattr(fd, name, "", 0, XATTR_CREATE) == 0);
	CHECK(fgetxattr(fd, name, NULL, 0) == 0);
	CHECK(fremovexattr(fd, name) == 0);
	CHECK(flistxattr(fd, NULL, 0) == 0);
	CHECK(getxattr(lower, name, NULL, 0) < 0 && errno == ENODATA);
}

static void check_times(int fd)
{
	struct timespec times[] = {{1700000000, 123456789}, {1700000001, 234567890}};
	struct stat view, actual;

	CHECK(utimensat(AT_FDCWD, "source", times, 0) == 0);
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

int main(int argc, char **argv)
{
	struct statfs fs;
	struct stat before, after;
	char buf[sizeof(payload)];

	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	CHECK(statfs(".", &fs) == 0 && fs.f_type == 0x50494c54 && !(fs.f_flags & ST_RDONLY));
	umask(0077);
	CHECK(mkdir("edge", 0700) == 0 && chdir("edge") == 0);
	CHECK(mkdir("dest", 0700) == 0);
	CHECK(mkdir("dest", 0700) < 0 && errno == EEXIST);
	CHECK(rmdir("dest") < 0 && rename("dest", "moved") < 0);
	CHECK(setxattr("dest", "user.pilot-test", "x", 1, 0) < 0);
	int dir = open("dest", O_RDONLY | O_DIRECTORY);
	int src = open("source", O_RDWR | O_CREAT | O_EXCL, 0600);
	int dst = open("dest/item", O_RDWR | O_CREAT | O_EXCL, 0600);
	CHECK(dir >= 0 && src >= 0 && dst >= 0);
	CHECK(fchmod(src, 0644) < 0 && fstat(src, &before) == 0 && (before.st_mode & 0777) == 0600);
	transfer(src, dst);
	check_attrs(src);
	check_times(src);
	CHECK(fsync(src) == 0 && fstat(src, &before) == 0);
	CHECK(close(src) == 0 && close(dst) == 0);
	CHECK(renameat2(AT_FDCWD, "source", dir, "item", RENAME_NOREPLACE) < 0 && errno == EEXIST);
	CHECK(stat("source", &after) == 0 && after.st_ino == before.st_ino);
	CHECK(fstatat(dir, "item", &after, 0) == 0 && after.st_size == sizeof(payload) - 1);
	CHECK(renameat(AT_FDCWD, "source", dir, "item") == 0 && fsync(dir) == 0);
	CHECK(stat("source", &after) < 0 && errno == ENOENT);
	CHECK(fstatat(dir, "item", &after, 0) == 0 && after.st_ino == before.st_ino);
	CHECK(renameat2(dir, "item", AT_FDCWD, "returned", RENAME_NOREPLACE) == 0);
	int file = open("returned", O_RDONLY);
	CHECK(file >= 0 && read(file, buf, sizeof(buf)) == sizeof(payload));
	CHECK(!memcmp(buf, payload, sizeof(payload)));
	CHECK(close(file) == 0 && close(dir) == 0 && unlink("returned") == 0);
	puts("PASS kernel edit edges");
	return 0;
}
