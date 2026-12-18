// SPDX-License-Identifier: GPL-2.0-only
/* Disposable runtime mount only. The controller changes FS_READ twice. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { \
	fprintf(stderr, "runtime-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

enum { PAGE = 4096, RX = PROT_READ | PROT_EXEC, RW = PROT_READ | PROT_WRITE };
static const char busybox[] = "bin/busybox";

static void check_exec(const char *path, bool allowed)
{
	int status;
	pid_t child = fork();

	CHECK(child >= 0);
	if (!child) {
		alarm(5);
		execl(path, path, allowed ? "true" : "--version", (char *)NULL);
		_exit(errno == EACCES || errno == EPERM ? 111 : 112);
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFEXITED(status) && WEXITSTATUS(status) == (allowed ? 0 : 111));
}

static void expect_bus(const volatile unsigned char *address)
{
	int status;
	pid_t child = fork();

	CHECK(child >= 0);
	if (!child) {
		alarm(5);
		(void)*address;
		_exit(1);
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGBUS);
}

static void check_protected_files(void)
{
	struct stat st;

	/* A more specific deny must override the default runtime read grant. */
	CHECK(stat("/usr/bin/git", &st) == 0 && S_ISREG(st.st_mode));
	CHECK(open("bin/git", O_RDONLY) < 0 && errno == EACCES);
	check_exec("bin/git", false);
	CHECK(stat("/usr/bin/fusermount3", &st) == 0 && (st.st_mode & S_ISUID));
	check_exec("bin/fusermount3", false);
	int fd = open("bin/fusermount3", O_RDONLY);
	if (fd >= 0) {
		CHECK(mmap(NULL, PAGE, RX, MAP_PRIVATE, fd, 0) == MAP_FAILED);
		CHECK(close(fd) == 0);
	} else {
		CHECK(errno == EACCES || errno == EPERM);
	}
}

int main(int argc, char **argv)
{
	const int required = ST_RDONLY | ST_NODEV | ST_NOSUID;
	struct statfs fs;
	unsigned char byte;
	char ack;

	CHECK(getuid() == 1000 && geteuid() == 1000);
	CHECK(prctl(PR_SET_DUMPABLE, 0) == 0);
	CHECK(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
	CHECK(sysconf(_SC_PAGESIZE) == PAGE);
	CHECK(argc == 2 && argv[1][0] == '/' && chdir(argv[1]) == 0);
	int fd = open(busybox, O_RDONLY | O_CLOEXEC);
	CHECK(fd >= 0 && fstatfs(fd, &fs) == 0 && fs.f_type == 0x50494c54);
	CHECK((fs.f_flags & (required | ST_NOEXEC)) == required);
	CHECK(open(busybox, O_RDWR) < 0 && (errno == EROFS || errno == EACCES));
	check_exec(busybox, true);
	check_protected_files();

	unsigned char *text = mmap(NULL, 2 * PAGE, RX, MAP_PRIVATE, fd, 0);
	unsigned char *data = mmap(NULL, 2 * PAGE, RW, MAP_PRIVATE, fd, 0);
	void *ro = mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, fd, 0);
	CHECK(text != MAP_FAILED && data != MAP_FAILED && ro != MAP_FAILED);
	CHECK(text[0] == 0x7f && data[0] == 0x7f);
	data[0] = 0;
	CHECK(!data[0] && text[0] == 0x7f);
	CHECK(pread(fd, &byte, 1, 0) == 1 && byte == 0x7f);
	CHECK(mmap(NULL, PAGE, RW, MAP_SHARED, fd, 0) == MAP_FAILED);
	CHECK(mmap(NULL, PAGE, RX, MAP_SHARED, fd, 0) == MAP_FAILED);
	CHECK(mmap(NULL, PAGE, RW | PROT_EXEC, MAP_PRIVATE, fd, 0) == MAP_FAILED);
	CHECK(mprotect(ro, PAGE, RW) < 0 && mprotect(ro, PAGE, RX) < 0);
	CHECK(mprotect(text, PAGE, RW) < 0 && mprotect(data, PAGE, RX) < 0);
	CHECK(munmap(ro, PAGE) == 0);

	CHECK(write(STDOUT_FILENO, "UNKNOWN\n", 8) == 8);
	CHECK(read(STDIN_FILENO, &ack, 1) == 1 && ack == 'u');
	check_exec(busybox, false);
	CHECK(open(busybox, O_RDONLY) < 0 && errno == EACCES);
	CHECK(pread(fd, &byte, 1, 0) < 0 && errno == EACCES);
	CHECK(mmap(NULL, PAGE, RX, MAP_PRIVATE, fd, 0) == MAP_FAILED);
	expect_bus(text + PAGE);

	CHECK(write(STDOUT_FILENO, "DENY\n", 5) == 5);
	CHECK(read(STDIN_FILENO, &ack, 1) == 1 && ack == 'd');
	check_exec(busybox, false);
	CHECK(open(busybox, O_RDONLY) < 0 && errno == EACCES);
	CHECK(pread(fd, &byte, 1, 0) < 0 && errno == EACCES);
	CHECK(mmap(NULL, PAGE, RX, MAP_PRIVATE, fd, 0) == MAP_FAILED);
	CHECK(close(fd) == 0);
	/* Force another fault on an already cached executable page. */
	CHECK(madvise(text, PAGE, MADV_DONTNEED) == 0);
	expect_bus(text);
	expect_bus(data + PAGE);
	CHECK(munmap(data, 2 * PAGE) == 0 && munmap(text, 2 * PAGE) == 0);
	return 0;
}
