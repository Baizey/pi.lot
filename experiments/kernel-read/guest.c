// SPDX-License-Identifier: GPL-2.0-only
/* Root bootstrap for the disposable test guest only. Never install setuid. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <stdbool.h>
#include <stdio.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

enum { MOUNTS = 18, FIRST_FD = 100 };

struct view {
	char target[32];
	int fd;
	bool created;
	bool mounted;
};

static bool test_guest(void)
{
	struct stat st;

	return getuid() == 0 && geteuid() == 0 &&
		lstat("/run/pilot-kernel-test", &st) == 0 &&
		S_ISREG(st.st_mode) && st.st_uid == 0 && (st.st_mode & 07777) == 0600 &&
		lstat("/trees", &st) == 0 && S_ISDIR(st.st_mode) &&
		lstat("/trees/large", &st) == 0 && S_ISDIR(st.st_mode) &&
		lstat("/mnt", &st) == 0 && S_ISDIR(st.st_mode);
}

static int prepare(struct view *view, int index)
{
	char options[32];
	struct stat st;

	snprintf(view->target, sizeof(view->target), "/mnt/pilot-%d", index);
	if (mkdir(view->target, 0755) == 0)
		view->created = true;
	else if (errno != EEXIST || lstat(view->target, &st) < 0 || !S_ISDIR(st.st_mode))
		return -1;

	view->fd = open("/dev/pilot_ro", O_RDWR | O_CLOEXEC | O_NOFOLLOW);
	if (view->fd < 0)
		return -1;
	snprintf(options, sizeof(options), "fd=%d", view->fd);
	if (mount("/trees", view->target, "pilot_ro",
		  MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, options) < 0)
		return -1;
	view->mounted = true;
	return 0;
}

static _Noreturn void runner(const struct view *views)
{
	char *const argv[] = { "/usr/bin/node", "/pilot-test/src/runtime/main.mjs", NULL };
	char *const env[] = {
		"HOME=/home/pilot", "USER=pilot", "LOGNAME=pilot",
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "SHELL=/bin/bash", "LC_ALL=C",
		"XDG_RUNTIME_DIR=/run/user/1000", NULL
	};

	/* The ordinary FUSE comparison needs the guest's setuid fusermount3. */
	if (setgroups(0, NULL) || setresgid(1000, 1000, 1000) ||
	    setresuid(1000, 1000, 1000) || chdir("/")) {
		perror("drop guest privileges");
		_exit(1);
	}
	for (int i = 0; i < MOUNTS; i++) {
		if (dup3(views[i].fd, FIRST_FD + i, 0) < 0 || close(views[i].fd) < 0) {
			perror("pass guest controller");
			_exit(1);
		}
	}
	execve(argv[0], argv, env);
	perror("exec guest runner");
	_exit(1);
}

int main(int argc, char **argv)
{
	struct view views[MOUNTS] = {0};
	pid_t child = -1;
	int result = 1;

	(void)argv;
	if (argc != 1 || !test_guest()) {
		fputs("Requires the disposable pilot kernel test guest\n", stderr);
		return 1;
	}
	/* Keep only stdio. The controller FDs will all be below FIRST_FD. */
	if (close_range(3, ~0U, 0) < 0) {
		perror("close inherited descriptors");
		return 1;
	}
	for (int i = 0; i < MOUNTS; i++)
		views[i].fd = -1;
	for (int i = 0; i < MOUNTS; i++) {
		if (prepare(&views[i], i) < 0) {
			perror(views[i].target);
			goto cleanup;
		}
	}
	child = fork();
	if (child == 0)
		runner(views);
	if (child < 0)
		perror("fork guest runner");
cleanup:
	for (int i = 0; i < MOUNTS; i++)
		if (views[i].fd >= 0)
			close(views[i].fd);

	if (child > 0) {
		int status;
		pid_t pid;
		do {
			pid = waitpid(child, &status, 0);
		} while (pid < 0 && errno == EINTR);
		if (pid < 0)
			perror("wait for guest runner");
		else if (WIFEXITED(status))
			result = WEXITSTATUS(status);
		else if (WIFSIGNALED(status))
			fprintf(stderr, "Guest runner killed by signal %d\n", WTERMSIG(status));
	}
	for (int i = MOUNTS - 1; i >= 0; i--) {
		struct view *v = &views[i];
		if ((v->mounted && umount2(v->target, UMOUNT_NOFOLLOW) < 0) ||
		    (v->created && rmdir(v->target) < 0)) {
			perror(v->target);
			result = 1;
		}
	}
	return result;
}
