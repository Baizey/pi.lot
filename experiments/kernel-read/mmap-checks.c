// SPDX-License-Identifier: GPL-2.0-only
/* Direct mount and registered Bash worker checks in the disposable guest. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "mmap-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

enum { PAGE = 4096, SIZE = 513 * 16 };

/* Keep the expected synchronous fault separate from the test process. */
static void expect_bus(const volatile char *address)
{
	int status;
	pid_t child = fork();

	CHECK(child >= 0);
	if (!child) {
		alarm(10);
		(void)*address;
		_exit(1);
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGBUS);
}

static void check_mapping(int fd, int flags)
{
	char *p = mmap(NULL, 4 * PAGE, PROT_READ, flags, fd, 0);
	CHECK(p != MAP_FAILED);
	for (int i = 0; i < SIZE; i++)
		CHECK(p[i] == "0123456789abcdef"[i % 16]);
	for (int i = SIZE; i < 3 * PAGE; i++)
		CHECK(p[i] == 0);
	expect_bus(p + 3 * PAGE);

	CHECK(mmap(NULL, PAGE, PROT_READ | PROT_WRITE, flags, fd, 0) == MAP_FAILED);
	CHECK(mmap(NULL, PAGE, PROT_READ | PROT_EXEC, flags, fd, 0) == MAP_FAILED);
	CHECK(mprotect(p, PAGE, PROT_READ | PROT_WRITE) < 0);
	CHECK(mprotect(p, PAGE, PROT_READ | PROT_EXEC) < 0);
	CHECK(munmap(p, 4 * PAGE) == 0);
}

static char *map_change(void)
{
	int fd = open("io/change", O_RDONLY);
	CHECK(fd >= 0);
	char *p = mmap(NULL, 3 * PAGE, PROT_READ, MAP_PRIVATE, fd, 0);
	CHECK(p != MAP_FAILED && close(fd) == 0);
	return p;
}

static void check_changes(void)
{
	const char *path = "/trees/io/change", *next = "/trees/io/change-next";
	const struct timespec times[2] = { { .tv_nsec = UTIME_OMIT }, { .tv_sec = 1 } };
	int lower = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
	CHECK(lower >= 0 && pwrite(lower, "AB", 2, PAGE) == 2);
	CHECK(pwrite(lower, "C", 1, 2 * PAGE) == 1);
	char *p = map_change();
	CHECK(p[PAGE] == 'A' && p[PAGE + 1] == 'B' && p[2 * PAGE] == 'C');

	/* Force fresh faults without relying on immediate PTE invalidation.
	 * Give the same-size edit a distinct mtime even on a coarse clock. */
	CHECK(pwrite(lower, "D", 1, PAGE) == 1 && futimens(lower, times) == 0);
	CHECK(madvise(p, 3 * PAGE, MADV_DONTNEED) == 0);
	CHECK(p[PAGE] == 'D' && p[PAGE + 1] == 'B');
	CHECK(ftruncate(lower, PAGE + 1) == 0 && close(lower) == 0);
	CHECK(madvise(p, 3 * PAGE, MADV_DONTNEED) == 0);
	CHECK(p[PAGE] == 'D' && p[PAGE + 1] == 0);
	expect_bus(p + 2 * PAGE);

	int pin = open("io/change", O_PATH | O_NOFOLLOW);
	CHECK(pin >= 0 && faccessat(pin, "", R_OK, AT_EMPTY_PATH) == 0);
	lower = open(next, O_CREAT | O_EXCL | O_WRONLY, 0600);
	CHECK(lower >= 0 && pwrite(lower, "E", 1, PAGE) == 1);
	CHECK(close(lower) == 0 && rename(next, path) == 0);
	CHECK(faccessat(pin, "", R_OK, AT_EMPTY_PATH) < 0 && errno == EACCES);
	CHECK(close(pin) == 0 && access("io/change", R_OK) == 0);
	CHECK(madvise(p, 3 * PAGE, MADV_DONTNEED) == 0);
	expect_bus(p + PAGE);
	char *fresh = map_change();
	CHECK(fresh[PAGE] == 'E');
	CHECK(munmap(fresh, 3 * PAGE) == 0 && munmap(p, 3 * PAGE) == 0);
	CHECK(unlink(path) == 0);
}

/* Only the runner writes the two markers, after publishing each policy.
 * The worker uses existence checks so it needs no read grant on the markers.
 */
static void wait_for_marker(const char *event, const char *path)
{
	alarm(15);
	CHECK(puts(event) >= 0 && fflush(stdout) == 0);
	while (access(path, F_OK) < 0) {
		CHECK(errno == ENOENT);
		usleep(10000);
	}
	alarm(0);
}

static void worker_revocation(void)
{
	/* Keep the last page beyond readahead from the first. */
	enum { LENGTH = 8 * 1024 * 1024 };
	const char *file = "/trees/edit/revocation/data";
	struct statfs fs;
	struct stat st;
	char byte;
	int fd = open(file, O_RDONLY | O_NOFOLLOW);

	CHECK(fd >= 0 && fstatfs(fd, &fs) == 0);
	CHECK(fs.f_type == FUSE_SUPER_MAGIC || fs.f_type == 0x50494c54);
	CHECK(fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == LENGTH);
	CHECK(access(file, R_OK) == 0);
	volatile char *p = mmap(NULL, LENGTH, PROT_READ, MAP_SHARED, fd, 0);
	CHECK(p != MAP_FAILED && pread(fd, &byte, 1, 0) == 1 && byte == 'A' && p[0] == 'A');
	wait_for_marker("READ_READY", "/trees/edit/revocation/revoked");

	/* Installed PTEs survive on both. Only stock FUSE can serve a warm
	 * pread without a fresh authorization. Check it before any reopen. */
	CHECK(p[0] == 'A');
	if (fs.f_type == FUSE_SUPER_MAGIC)
		CHECK(pread(fd, &byte, 1, 0) == 1 && byte == 'A');
	else
		CHECK(pread(fd, &byte, 1, 0) < 0 && errno == EACCES);
	CHECK(pread(fd, &byte, 1, LENGTH - 1) < 0 &&
	      (errno == EACCES || (fs.f_type == FUSE_SUPER_MAGIC && errno == EIO)));
	CHECK(access(file, F_OK) == 0);
	if (fs.f_type != FUSE_SUPER_MAGIC)
		CHECK(access(file, R_OK) < 0 && errno == EACCES);
	CHECK(open(file, O_RDONLY | O_NOFOLLOW) < 0 && errno == EACCES);
	expect_bus(p + LENGTH - 1);
	wait_for_marker("READ_DENIED", "/trees/edit/revocation/restored");
	CHECK(access(file, R_OK) == 0);
	CHECK(pread(fd, &byte, 1, LENGTH - 1) == 1 && byte == 'Z' && p[LENGTH - 1] == 'Z');
	CHECK(munmap((void *)p, LENGTH) == 0 && close(fd) == 0);
	puts(fs.f_type == FUSE_SUPER_MAGIC ? "READ_RESTORED fuse" : "READ_RESTORED pilot");
}

int main(int argc, char **argv)
{
	struct statfs fs;
	struct stat st;
	char ack;

	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(prctl(PR_SET_DUMPABLE, 0) == 0);
	CHECK(sysconf(_SC_PAGESIZE) == PAGE);
	if (argc == 2 && !strcmp(argv[1], "--worker")) {
		worker_revocation();
		return 0;
	}
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	int fd = open("io/pattern", O_RDONLY);
	CHECK(fd >= 0 && fstatfs(fd, &fs) == 0 && fs.f_type == 0x50494c54);
	CHECK(fstat(fd, &st) == 0 && st.st_size == SIZE);
	check_mapping(fd, MAP_PRIVATE);
	check_mapping(fd, MAP_SHARED);
	check_changes();

	/* Both pages may already be cached. Touch only the first page of each
	 * new mapping, so the second still needs a fault after revocation. */
	char *private = mmap(NULL, 2 * PAGE, PROT_READ, MAP_PRIVATE, fd, PAGE);
	char *shared = mmap(NULL, 2 * PAGE, PROT_READ, MAP_SHARED, fd, PAGE);
	CHECK(private != MAP_FAILED && shared != MAP_FAILED);
	CHECK(close(fd) == 0);
	CHECK(private[1] == '1' && shared[1] == '1');
	CHECK(write(STDOUT_FILENO, "READY\n", 6) == 6);
	CHECK(read(STDIN_FILENO, &ack, 1) == 1);
	expect_bus(private + PAGE);
	expect_bus(shared + PAGE);
	CHECK(munmap(private, 2 * PAGE) == 0);
	CHECK(munmap(shared, 2 * PAGE) == 0);
	return 0;
}
