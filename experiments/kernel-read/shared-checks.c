// SPDX-License-Identifier: GPL-2.0-only
/* Run inside the guest's registered Bash worker, on its FUSE workspace. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/magic.h>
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
	fprintf(stderr, "shared-checks:%d: %s failed (errno %d)\n", __LINE__, #expr, errno); \
	exit(1); } } while (0)

enum { PAGE = 4096, SIZE = 2 * PAGE };

int main(int argc, char **argv)
{
	struct statfs fs;
	struct stat st;
	int status;

	CHECK(prctl(PR_SET_DUMPABLE, 0) == 0);
	CHECK(sysconf(_SC_PAGESIZE) == PAGE);
	CHECK(argc == 2 && (!strcmp(argv[1], "/trees/edit/shared/allowed") ||
			    !strcmp(argv[1], "/trees/edit/shared/denied")));
	int fd = open(argv[1], O_RDWR | O_NOFOLLOW);
	CHECK(fd >= 0 && fstatfs(fd, &fs) == 0 && fs.f_type == FUSE_SUPER_MAGIC);
	CHECK(fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == SIZE);
	char *p = mmap(NULL, SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	CHECK(p != MAP_FAILED && close(fd) == 0);

	/* Dirty distinct pages through the inherited mapping after close.
	 * Neither process explicitly syncs. Worker teardown must drain both. */
	volatile char *bytes = p;
	CHECK(bytes[0] == 'A' && bytes[SIZE - 1] == 'A');
	pid_t child = fork();
	CHECK(child >= 0);
	if (!child) {
		alarm(5);
		bytes[SIZE - 1] = 'C';
		_exit(0);
	}
	CHECK(waitpid(child, &status, 0) == child);
	CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
	CHECK(bytes[SIZE - 1] == 'C');
	bytes[0] = 'P';
	CHECK(bytes[0] == 'P');
	CHECK(munmap(p, SIZE) == 0);
	puts("SHARED_DIRTY");
	return 0;
}
