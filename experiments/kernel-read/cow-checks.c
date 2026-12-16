// SPDX-License-Identifier: GPL-2.0-only
/* The controller withdraws one of the three grants at READY. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "cow-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

enum { PAGE = 4096, SIZE = 3 * PAGE, RW = PROT_READ | PROT_WRITE };
static const char attr[] = "user.pilot-cow";

static void check_attr(int fd)
{
	char buf[sizeof(attr)];

	CHECK(fgetxattr(fd, attr, buf, sizeof(buf)) == 1 && buf[0] == 'A');
	CHECK(flistxattr(fd, buf, sizeof(buf)) == sizeof(attr));
	CHECK(!memcmp(buf, attr, sizeof(attr)));
}

static void check_attr_revocation(int fd, char revoked)
{
	char buf[sizeof(attr)];

	if (revoked == 'r') {
		CHECK(fgetxattr(fd, attr, NULL, 0) < 0 && errno == EACCES);
		CHECK(fgetxattr(fd, attr, buf, sizeof(buf)) < 0 && errno == EACCES);
		CHECK(flistxattr(fd, NULL, 0) < 0 && errno == EACCES);
		CHECK(flistxattr(fd, buf, sizeof(buf)) < 0 && errno == EACCES);
	} else {
		CHECK(revoked == 'w' || revoked == 'm');
		if (revoked == 'w') {
			CHECK(fsetxattr(fd, attr, "B", 1, XATTR_REPLACE) < 0 && errno == EACCES);
			CHECK(fremovexattr(fd, attr) < 0 && errno == EACCES);
		}
		check_attr(fd);
	}
	CHECK(getxattr("/trees/edit/cow/item", attr, buf, sizeof(buf)) == 1 && buf[0] == 'A');
}

static void check_private(int fd, volatile char *p, const volatile char *peer)
{
	int status;
	char byte;

	/* The first access to this page must be a write fault. */
	p[0] = 'B';
	CHECK(p[0] == 'B' && p[1] == 'A' && peer[0] == 'A');
	pid_t child = fork();
	CHECK(child >= 0);
	if (!child) {
		alarm(5);
		if (p[0] != 'B')
			_exit(1);
		p[0] = 'C';
		_exit(p[0] != 'C' || peer[0] != 'A');
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
	CHECK(msync((void *)p, PAGE, MS_SYNC) == 0);
	CHECK(p[0] == 'B' && peer[0] == 'A');
	CHECK(pread(fd, &byte, 1, 0) == 1 && byte == 'A');
	/* Discard the private copy and exercise a read followed by a write. */
	CHECK(madvise((void *)p, PAGE, MADV_DONTNEED) == 0 && p[0] == 'A');
	p[0] = 'D';
	CHECK(p[0] == 'D' && peer[0] == 'A');
}

static void check_metadata(int fd, const volatile char *private_copy, volatile char *reader)
{
	int lower = open("/trees/edit/cow/item", O_WRONLY);
	struct timespec times[] = {{0, UTIME_OMIT}, {1500000000, 0}};

	/* Warm the upper page, change the backing content without resizing it,
	 * then force a fresh fault after the broker has updated the mode.
	 */
	CHECK(lower >= 0 && *reader == 'A' && *private_copy == 'D');
	CHECK(pwrite(lower, "Z", 1, 0) == 1 && futimens(lower, times) == 0);
	CHECK(fchmod(fd, 0640) == 0 && madvise((void *)reader, PAGE, MADV_DONTNEED) == 0);
	CHECK(*reader == 'Z' && *private_copy == 'D');
	times[1].tv_sec++;
	CHECK(pwrite(lower, "A", 1, 0) == 1 && futimens(lower, times) == 0);
	CHECK(fchmod(fd, 0600) == 0 && madvise((void *)reader, PAGE, MADV_DONTNEED) == 0);
	CHECK(*reader == 'A' && *private_copy == 'D' && close(lower) == 0);
}

static void expect_bus(volatile char *address, int writing)
{
	int status;
	pid_t child = fork();

	CHECK(child >= 0);
	if (!child) {
		alarm(5);
		if (writing)
			*address = 'D';
		else
			(void)*address;
		_exit(1);
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGBUS);
}

static void check_shrink(void)
{
	int fd = open("cow/shrink", O_CREAT | O_EXCL | O_RDWR, 0600);

	CHECK(fd >= 0 && ftruncate(fd, SIZE) == 0);
	volatile char *p = mmap(NULL, SIZE, RW, MAP_PRIVATE, fd, 0);
	CHECK(p != MAP_FAILED);
	p[0] = 'A';
	p[2 * PAGE] = 'B';
	/* Invalidate the file cache while leaving the private copies alive. */
	CHECK(pwrite(fd, "Z", 1, 0) == 1 && p[0] == 'A' && p[2 * PAGE] == 'B');
	CHECK(ftruncate(fd, PAGE) == 0 && p[0] == 'A');
	expect_bus(p + 2 * PAGE, 0);
	CHECK(ftruncate(fd, SIZE) == 0 && p[2 * PAGE] == 0 && p[0] == 'A');
	CHECK(munmap((void *)p, SIZE) == 0 && close(fd) == 0);
	CHECK(unlink("cow/shrink") == 0);
}

int main(int argc, char **argv)
{
	struct statfs fs;
	char ack;

	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(prctl(PR_SET_DUMPABLE, 0) == 0);
	CHECK(sysconf(_SC_PAGESIZE) == PAGE);
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	int fd = open("cow/item", O_RDWR);
	CHECK(fd >= 0 && fstatfs(fd, &fs) == 0 && fs.f_type == 0x50494c54);
	check_shrink();
	CHECK(fsetxattr(fd, attr, "A", 1, 0) == 0);
	check_attr(fd);
	int ro = open("cow/item", O_RDONLY);
	CHECK(ro >= 0);
	CHECK(mmap(NULL, PAGE, RW, MAP_PRIVATE, ro, 0) == MAP_FAILED);
	CHECK(close(ro) == 0);
	CHECK(mmap(NULL, PAGE, RW, MAP_SHARED, fd, 0) == MAP_FAILED);
	CHECK(mmap(NULL, PAGE, RW | PROT_EXEC, MAP_PRIVATE, fd, 0) == MAP_FAILED);
	char *peer = mmap(NULL, SIZE, PROT_READ, MAP_PRIVATE, fd, 0);
	CHECK(peer != MAP_FAILED && mprotect(peer, SIZE, RW) < 0);
	char *p = mmap(NULL, SIZE, RW, MAP_PRIVATE, fd, 0);
	CHECK(p != MAP_FAILED && mprotect(p, SIZE, RW | PROT_EXEC) < 0);
	check_private(fd, p, peer);
	check_metadata(fd, p, peer);

	/* Warm the read fault's cache entry through a different mapping.
	 * Leave the write fault cold and both pages untouched through p. */
	CHECK(peer[PAGE] == 'A');
	CHECK(write(STDOUT_FILENO, "READY\n", 6) == 6);
	CHECK(read(STDIN_FILENO, &ack, 1) == 1);
	check_attr_revocation(fd, ack);
	CHECK(mmap(NULL, PAGE, RW, MAP_PRIVATE, fd, 0) == MAP_FAILED && errno == EACCES);
	CHECK(close(fd) == 0);
	expect_bus(p + PAGE, 0);
	expect_bus(p + 2 * PAGE, 1);
	CHECK(munmap(p, SIZE) == 0 && munmap(peer, SIZE) == 0);
	return 0;
}
