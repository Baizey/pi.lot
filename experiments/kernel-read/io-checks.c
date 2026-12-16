// SPDX-License-Identifier: GPL-2.0-only
/* Run as the guest reader against an authorized pilot_ro mount. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/sendfile.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/uio.h>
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
	directories();
	CHECK(close(fd) == 0);
	puts("PASS kernel read IO");
	return 0;
}
