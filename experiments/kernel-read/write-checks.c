// SPDX-License-Identifier: GPL-2.0-only
/* Only run on the guest's disposable edit view with read and write grants. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "write-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

static char name[] = "write-io-XXXXXX";

static void cleanup(void)
{
	if (name[0] && unlink(name))
		perror("remove write fixture");
}

static void rejected_create(int flags, mode_t mode)
{
	struct stat st;
	CHECK(open("rejected", flags | O_CREAT | O_EXCL, mode) < 0);
	CHECK(lstat("rejected", &st) < 0 && errno == ENOENT);
}

static void regular_node(void)
{
	struct stat st;

	CHECK(mknod("node", S_IFREG | 0600, 0) == 0);
	CHECK(mknod("node", S_IFREG | 0600, 0) < 0 && errno == EEXIST);
	CHECK(lstat("node", &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0777) == 0600);
	CHECK(st.st_uid == getuid() && st.st_nlink == 1 && st.st_size == 0);
	CHECK(unlink("node") == 0);
}

static void readonly_create(void)
{
	struct stat st;
	char data[4];
	int fd = open("object", O_CREAT | O_EXCL | O_RDWR, 0444);

	CHECK(fd >= 0);
	CHECK(fstat(fd, &st) == 0 && (st.st_mode & 07777) == 0400);
	CHECK(write(fd, "test", 4) == 4 && fsync(fd) == 0);
	CHECK(lseek(fd, 0, SEEK_SET) == 0 && read(fd, data, 4) == 4 && !memcmp(data, "test", 4));
	CHECK(ftruncate(fd, 0) < 0 && errno == EACCES);
	CHECK(mmap(NULL, 4, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == MAP_FAILED);
	CHECK(open("object", O_WRONLY | O_TRUNC) < 0 && errno == EACCES);
	CHECK(open("object", O_RDWR | O_CREAT | O_EXCL, 0444) < 0 && errno == EEXIST);
	CHECK(open("object", O_RDWR | O_CREAT, 0444) < 0 && errno == EACCES);
	CHECK(close(fd) == 0);
	CHECK(open("object", O_RDWR) < 0 && errno == EACCES);
	fd = open("object", O_RDONLY);
	CHECK(fd >= 0 && read(fd, data, 4) == 4 && !memcmp(data, "test", 4));
	CHECK(close(fd) == 0 && unlink("object") == 0);

	/* A non-exclusive creation cannot leave a file behind on rejection. */
	CHECK(open("rejected", O_RDWR | O_CREAT, 0444) < 0 && errno == EACCES);
	CHECK(lstat("rejected", &st) < 0 && errno == ENOENT);
	rejected_create(O_RDWR | O_TRUNC, 0444);
	rejected_create(O_RDWR | O_APPEND, 0444);
	rejected_create(O_RDWR, 0500);
	rejected_create(O_RDWR, 0000);
}

static void positions(int fd)
{
	struct iovec parts[] = { { "AB", 2 }, { "cd", 2 } };
	char data[4099];

	CHECK(write(fd, "start", 5) == 5);
	CHECK(open(name, O_CREAT | O_EXCL | O_WRONLY | O_TRUNC, 0600) < 0 && errno == EEXIST);
	CHECK(lseek(fd, 0, SEEK_END) == 5);
	CHECK(lseek(fd, 4095, SEEK_SET) == 4095);
	CHECK(writev(fd, parts, 2) == 4);
	CHECK(pwritev(fd, parts, 2, 0) == 4);
	CHECK(lseek(fd, 0, SEEK_CUR) == 4099);
	CHECK(pread(fd, data, sizeof(data), 0) == sizeof(data));
	CHECK(!memcmp(data, "ABcdt", 5) && !memcmp(data + 4095, "ABcd", 4));
	for (int i = 5; i < 4095; i++)
		CHECK(data[i] == 0);
	CHECK(ftruncate(fd, 3) == 0 && ftruncate(fd, 6) == 0 && fsync(fd) == 0);
	CHECK(pread(fd, data, sizeof(data), 0) == 6 && !memcmp(data, "ABc\0\0\0", 6));
}

static void permissions(int fd)
{
	int ro = open(name, O_RDONLY);
	CHECK(ro >= 0 && write(ro, "x", 1) < 0 && errno == EBADF);
	CHECK(ftruncate(ro, 0) < 0);
	const int modes[] = { MAP_SHARED, MAP_PRIVATE };
	for (int i = 0; i < 2; i++) {
		CHECK(mmap(NULL, 4096, PROT_READ | PROT_WRITE, modes[i], fd, 0) == MAP_FAILED);
		char *p = mmap(NULL, 4096, PROT_READ, modes[i], ro, 0);
		CHECK(p != MAP_FAILED && p[0] == 'A');
		CHECK(pwrite(fd, "Z", 1, 0) == 1 && *(volatile char *)p == 'Z');
		CHECK(pwrite(fd, "A", 1, 0) == 1 && *(volatile char *)p == 'A');
		CHECK(mprotect(p, 4096, PROT_READ | PROT_WRITE) < 0);
		CHECK(munmap(p, 4096) == 0);
	}
	CHECK(close(ro) == 0);
}

enum { COUNT = 32 };

static int append(int fd, const char *record)
{
	for (int i = 0; i < COUNT; i++)
		if (write(fd, record, 2) != 2)
			return 1;
	return 0;
}

static void concurrent_append(int fd)
{
	char data[4 * COUNT + 1];
	int status, a = 0, b = 0;
	CHECK(ftruncate(fd, 0) == 0);
	/* Independent open descriptions must append atomically at the lower EOF. */
	int first = open(name, O_WRONLY | O_APPEND);
	int second = open(name, O_WRONLY | O_APPEND);
	CHECK(first >= 0 && second >= 0);
	CHECK(read(first, data, 1) < 0 && errno == EBADF);
	pid_t child = fork();
	CHECK(child >= 0);
	if (!child) {
		alarm(10);
		_exit(append(second, "B\n"));
	}
	int failed = append(first, "A\n");
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(!failed && WIFEXITED(status) && WEXITSTATUS(status) == 0);
	CHECK(close(first) == 0 && close(second) == 0);
	CHECK(fdatasync(fd) == 0 && pread(fd, data, sizeof(data), 0) == 4 * COUNT);
	for (int i = 0; i < 4 * COUNT; i += 2) {
		CHECK(data[i + 1] == '\n');
		a += data[i] == 'A';
		b += data[i] == 'B';
	}
	CHECK(a == COUNT && b == COUNT);
}

int main(int argc, char **argv)
{
	struct statfs fs;
	struct stat st;
	CHECK(getuid() == 1000 && geteuid() == 1000);
	if (argc == 3 && !strcmp(argv[1], "--denied")) {
		CHECK(mknod(argv[2], S_IFREG | 0600, 0) < 0 && errno == EACCES);
		return 0;
	}
	if (argc == 2 && !strcmp(argv[1], "--regular")) {
		regular_node();
		return 0;
	}
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	CHECK(statfs(".", &fs) == 0 && fs.f_type == 0x50494c54 && !(fs.f_flags & ST_RDONLY));
	umask(0077);
	regular_node();
	readonly_create();
	CHECK(mkfifo("node", 0600) < 0);
	CHECK(mknod("node", S_IFREG | 0400, 0) < 0);
	CHECK(lstat("node", &st) < 0 && errno == ENOENT);
	rejected_create(O_WRONLY, 0400);
	rejected_create(O_RDWR, 0200);
	rejected_create(O_RDONLY | O_TRUNC, 0600);
	rejected_create(O_ACCMODE, 0600);
	rejected_create(O_WRONLY | O_DIRECT, 0600);
	int fd = mkstemp(name);
	CHECK(fd >= 0 && atexit(cleanup) == 0);
	CHECK(fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0600 && st.st_uid == getuid());
	positions(fd);
	permissions(fd);
	concurrent_append(fd);
	CHECK(close(fd) == 0 && unlink(name) == 0);
	name[0] = 0;
	puts("PASS kernel write IO");
	return 0;
}
