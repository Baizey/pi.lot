// SPDX-License-Identifier: GPL-2.0-only
/* Run as the guest reader against an authorized pilot_ro mount. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/sendfile.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/uio.h>
#include <sys/xattr.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "io-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

enum { SIZE = 513 * 16 };

static void pattern(const char *data, int offset, int length)
{
	for (int i = 0; i < length; i++)
		CHECK(data[i] == "0123456789abcdef"[(offset + i) % 16]);
}

static void vectors(int fd)
{
	char data[17];
	struct iovec parts[] = { { data, 3 }, { data + 3, 14 } };
	int alias = dup(fd);

	CHECK(alias >= 0);
	CHECK(lseek(fd, 4093, SEEK_SET) == 4093);
	CHECK(read(alias, data, 0) == 0);
	CHECK(readv(alias, parts, 2) == 17);
	pattern(data, 4093, 17);
	CHECK(preadv(fd, parts, 2, SIZE - 6) == 6);
	pattern(data, SIZE - 6, 6);
	CHECK(lseek(fd, 0, SEEK_CUR) == 4110);
	CHECK(lseek(alias, -3, SEEK_END) == SIZE - 3);
	CHECK(read(fd, data, sizeof(data)) == 3);
	pattern(data, SIZE - 3, 3);
	CHECK(readv(alias, parts, 2) == 0);
	CHECK(close(alias) == 0);

	int empty = open("empty", O_RDONLY);
	CHECK(empty >= 0 && read(empty, data, sizeof(data)) == 0);
	CHECK(close(empty) == 0);
}

static void transfers(int fd)
{
	int channel[2];
	char data[37];
	off_t offset = SIZE - 9;

	CHECK(pipe(channel) == 0);
	CHECK(lseek(fd, 11, SEEK_SET) == 11);
	CHECK(splice(fd, NULL, channel[1], NULL, sizeof(data), 0) == sizeof(data));
	CHECK(close(channel[1]) == 0);
	CHECK(read(channel[0], data, sizeof(data)) == sizeof(data));
	pattern(data, 11, sizeof(data));
	CHECK(close(channel[0]) == 0);

	CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, channel) == 0);
	CHECK(sendfile(channel[1], fd, &offset, sizeof(data)) == 9);
	CHECK(offset == SIZE && sendfile(channel[1], fd, &offset, 1) == 0);
	CHECK(close(channel[1]) == 0);
	CHECK(recv(channel[0], data, 9, MSG_WAITALL) == 9);
	pattern(data, SIZE - 9, 9);
	CHECK(close(channel[0]) == 0);
	CHECK(lseek(fd, 0, SEEK_CUR) == 48);
}

static int next_name(DIR *dir)
{
	struct dirent *entry;
	errno = 0;
	while ((entry = readdir(dir))) {
		if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
			continue;
		CHECK(!strcmp(entry->d_name, "a") || !strcmp(entry->d_name, "b"));
		return entry->d_name[0];
	}
	CHECK(errno == 0);
	return 0;
}

static void directories(void)
{
	DIR *dir = opendir("sub");
	CHECK(dir);
	int first = next_name(dir);
	long cookie = telldir(dir);
	int second = next_name(dir);
	CHECK(first && second && first != second && cookie >= 0 && !next_name(dir));
	seekdir(dir, cookie);
	CHECK(next_name(dir) == second && !next_name(dir));
	rewinddir(dir);
	CHECK(next_name(dir) == first && next_name(dir) == second && !next_name(dir));
	CHECK(closedir(dir) == 0);
}

static void check_read_attrs(const char *upper, const char *lower)
{
	const char name[] = "user.pilot-read";
	const char value[] = "binary\0data";
	char buf[sizeof(name)];

	CHECK(setxattr(lower, name, value, sizeof(value), XATTR_CREATE) == 0);
	CHECK(listxattr(upper, NULL, 0) == sizeof(name));
	CHECK(listxattr(upper, buf, sizeof(buf)) == sizeof(name) && !memcmp(buf, name, sizeof(name)));
	CHECK(getxattr(upper, name, buf, sizeof(buf)) == sizeof(value));
	CHECK(!memcmp(buf, value, sizeof(value)));
	CHECK(setxattr(upper, name, "x", 1, XATTR_REPLACE) < 0 && errno == EROFS);
	CHECK(removexattr(upper, name) < 0 && errno == EROFS);
	CHECK(getxattr(lower, name, buf, sizeof(buf)) == sizeof(value));
	CHECK(!memcmp(buf, value, sizeof(value)));
	CHECK(removexattr(lower, name) == 0);
	CHECK(getxattr(upper, name, NULL, 0) < 0 && errno == ENODATA);
}

static void readonly(int fd)
{
	CHECK(open("pattern", O_RDWR) < 0 && errno == EROFS);
	CHECK(open("new", O_CREAT | O_EXCL | O_WRONLY, 0600) < 0);
	CHECK(truncate("pattern", 0) < 0);
	CHECK(rename("sub/a", "sub/moved") < 0);
	CHECK(unlink("sub/a") < 0);
	CHECK(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == MAP_FAILED);
	void *map = mmap(NULL, 4096, PROT_NONE, MAP_SHARED, fd, 0);
	if (map != MAP_FAILED) {
		CHECK(mprotect(map, 4096, PROT_READ | PROT_WRITE) < 0);
		CHECK(munmap(map, 4096) == 0);
	}
}

/* Relative opens fit in the syscall buffer. The full policy key also
 * includes /trees/io, so only the first of these two lengths can fit.
 */
static void path_limit(void)
{
	char path[PATH_MAX + 1] = "/trees/io";
	const size_t base = strlen(path);
	size_t len = base;
	char byte;
	int fd;

	while (PATH_MAX - 1 - len > NAME_MAX + 1) {
		path[len++] = '/';
		memset(path + len, 'd', NAME_MAX);
		len += NAME_MAX;
		path[len] = '\0';
		CHECK(mkdir(path, 0700) == 0);
	}
	path[len] = '/';
	memset(path + len + 1, 'f', PATH_MAX - len - 2);
	path[PATH_MAX - 1] = '\0';
	fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0600);
	CHECK(fd >= 0 && write(fd, "x", 1) == 1 && close(fd) == 0);
	fd = open(path + base + 1, O_RDONLY);
	CHECK(fd >= 0 && read(fd, &byte, 1) == 1 && byte == 'x' && close(fd) == 0);
	CHECK(unlink(path) == 0);
	path[PATH_MAX - 1] = 'g';
	path[PATH_MAX] = '\0';
	CHECK(open(path + base + 1, O_RDONLY) < 0 && errno == ENAMETOOLONG);
	while (len > base) {
		path[len] = '\0';
		CHECK(rmdir(path) == 0);
		len -= NAME_MAX + 1;
	}
}

int main(int argc, char **argv)
{
	struct statfs fs;
	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0 && chdir("io") == 0);
	CHECK(statfs(".", &fs) == 0 && fs.f_type == 0x50494c54);
	int fd = open("pattern", O_RDONLY);
	CHECK(fd >= 0);
	vectors(fd);
	transfers(fd);
	readonly(fd);
	check_read_attrs("pattern", "/trees/io/pattern");
	check_read_attrs("sub", "/trees/io/sub");
	directories();
	path_limit();
	CHECK(close(fd) == 0);
	puts("PASS kernel read IO");
	return 0;
}
