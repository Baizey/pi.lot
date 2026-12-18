// SPDX-License-Identifier: GPL-2.0-only
/* Root broker for the disposable test guest only. Never install setuid. */
#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

enum { BROKER_FD = 3, SLOTS = 128, MAX_LIVE = 16, ABANDONED = 73 };
enum { ACQUIRE = 1, RELEASE, LIVE, PEAK, TOTAL, ACQUIRE_EDIT, ACQUIRE_RUNTIME, AVAILABLE };

union fd_control {
	struct cmsghdr align;
	char bytes[CMSG_SPACE(sizeof(int))];
};

struct view {
	char target[32];
	bool created;
	bool mounted;
};

static struct view views[SLOTS];
static int live, peak, total;

static bool trusted_directory(const char *path)
{
	struct stat st;

	return lstat(path, &st) == 0 && S_ISDIR(st.st_mode) &&
		st.st_uid == 0 && !(st.st_mode & 0022);
}

static bool test_guest(void)
{
	struct stat st;

	return getuid() == 0 && geteuid() == 0 &&
		lstat("/run/pilot-kernel-test", &st) == 0 &&
		S_ISREG(st.st_mode) && st.st_uid == 0 && (st.st_mode & 07777) == 0600 &&
		trusted_directory("/trees") &&
		lstat("/trees/edit", &st) == 0 && S_ISDIR(st.st_mode) &&
		st.st_uid == 1000 && (st.st_mode & 07777) == 0700 &&
		lstat("/trees/large", &st) == 0 && S_ISDIR(st.st_mode) &&
		st.st_uid == 0 && !(st.st_mode & 0222) &&
		trusted_directory("/mnt");
}

/* Retain ownership on error so shutdown can retry. Never detach a busy view. */
static int release(struct view *view)
{
	if (!view->created)
		return -ENOENT;
	if (view->mounted) {
		if (umount2(view->target, UMOUNT_NOFOLLOW) < 0)
			return -errno;
		view->mounted = false;
		live--;
	}
	if (rmdir(view->target) < 0)
		return -errno;
	view->created = false;
	return 0;
}

static int acquire(unsigned slot, int *fd, const char *source, const char *type, unsigned long flags)
{
	struct view *view = &views[slot];
	char options[32];

	if (view->created)
		return -EBUSY;
	if (live >= MAX_LIVE)
		return -ENOSPC;
	if (total == INT32_MAX)
		return -EOVERFLOW;
	snprintf(view->target, sizeof(view->target), "/mnt/pilot-%u", slot);
	if (mkdir(view->target, 0755) < 0)
		return -errno;
	view->created = true;

	int controller = open("/dev/pilot_ro", O_RDWR | O_CLOEXEC | O_NOFOLLOW);
	if (controller >= 0)
		snprintf(options, sizeof(options), "fd=%d", controller);
	if (controller < 0 || mount(source, view->target, type, flags | MS_NOSUID | MS_NODEV, options) < 0) {
		int error = -errno;
		if (controller >= 0)
			close(controller);
		if (release(view) < 0)
			perror(view->target);
		return error;
	}
	view->mounted = true;
	total++;
	if (++live > peak)
		peak = live;
	*fd = controller;
	return 0;
}

static int request(uint32_t op, uint32_t slot, int *fd)
{
	if (slot >= SLOTS)
		return -EINVAL;
	switch (op) {
	case ACQUIRE:
		return acquire(slot, fd, "/trees", "pilot_ro", MS_RDONLY | MS_NOEXEC);
	case ACQUIRE_EDIT:
		return acquire(slot, fd, "/trees/edit", "pilot_edit", MS_NOEXEC);
	case ACQUIRE_RUNTIME:
		/* Only the fixed guest runtime can supply executables. Verify
		 * every path component before allocating the controller. */
		if (!trusted_directory("/") || !trusted_directory("/usr"))
			return -EACCES;
		return acquire(slot, fd, "/usr", "pilot_runtime", MS_RDONLY);
	case RELEASE: return release(&views[slot]);
	case LIVE: return live;
	case PEAK: return peak;
	case TOTAL: return total;
	case AVAILABLE: return MAX_LIVE - live;
	default: return -EINVAL;
	}
}

/* Exactly two little-endian words in, one signed word out. No paths or
 * incoming descriptors. The sender drops its copy even on a failed reply. */
static int serve(int sock)
{
	uint32_t words[2];
	struct iovec input = { words, sizeof(words) };
	struct msghdr in = { .msg_iov = &input, .msg_iovlen = 1 };
	ssize_t n = recvmsg(sock, &in, MSG_DONTWAIT);
	if (n <= 0)
		return (int)n;

	int fd = -1;
	int result = -EINVAL;
	if (n == sizeof(words) && !(in.msg_flags & (MSG_TRUNC | MSG_CTRUNC)))
		result = request(le32toh(words[0]), le32toh(words[1]), &fd);

	uint32_t reply = htole32((uint32_t)result);
	struct iovec output = { &reply, sizeof(reply) };
	struct msghdr out = { .msg_iov = &output, .msg_iovlen = 1 };
	union fd_control control = {0};
	if (fd >= 0) {
		out.msg_control = control.bytes;
		out.msg_controllen = sizeof(control.bytes);
		struct cmsghdr *header = CMSG_FIRSTHDR(&out);
		header->cmsg_level = SOL_SOCKET;
		header->cmsg_type = SCM_RIGHTS;
		header->cmsg_len = CMSG_LEN(sizeof(fd));
		memcpy(CMSG_DATA(header), &fd, sizeof(fd));
	}
	n = sendmsg(sock, &out, MSG_NOSIGNAL | MSG_DONTWAIT);
	int error = errno;
	if (fd >= 0)
		close(fd);
	if (n != sizeof(reply)) {
		errno = n < 0 ? error : EIO;
		return -1;
	}
	return 1;
}

/* Simulate a failed client. The orphan pins the mount with its cwd, but
 * neither the broker socket nor the controller survives its exec. */
static _Noreturn void check_disconnect(char *const env[])
{
	uint32_t words[] = { htole32(ACQUIRE), 0 }, reply;
	struct iovec input = { &reply, sizeof(reply) };
	union fd_control control = {0};
	struct msghdr in = {
		.msg_iov = &input, .msg_iovlen = 1,
		.msg_control = control.bytes, .msg_controllen = sizeof(control.bytes)
	};
	if (fcntl(BROKER_FD, F_SETFD, FD_CLOEXEC) < 0 ||
	    send(BROKER_FD, words, sizeof(words), MSG_NOSIGNAL) != sizeof(words) ||
	    recvmsg(BROKER_FD, &in, MSG_CMSG_CLOEXEC) != sizeof(reply)) {
		perror("disconnect test transport");
		_exit(1);
	}
	struct cmsghdr *header = CMSG_FIRSTHDR(&in);
	if (reply || (in.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) || !header ||
	    header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS ||
	    header->cmsg_len != CMSG_LEN(sizeof(int))) {
		fputs("Disconnect test did not receive a controller\n", stderr);
		_exit(1);
	}
	if (chdir("/mnt/pilot-0")) {
		perror("pin disconnect test mount");
		_exit(1);
	}
	char *const argv[] = { "/bin/sleep", "120", NULL };
	pid_t sleeper;
	int error = posix_spawn(&sleeper, argv[0], NULL, NULL, argv, env);
	if (error) {
		fprintf(stderr, "spawn orphan: %s\n", strerror(error));
		_exit(1);
	}
	_exit(ABANDONED);
}

static _Noreturn void runner(int sock, pid_t parent, const sigset_t *mask, bool check)
{
	char *const argv[] = { "/usr/bin/node", "/pilot-test/src/runtime/main.mjs", NULL };
	char *const env[] = {
		"HOME=/home/pilot", "USER=pilot", "LOGNAME=pilot",
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "SHELL=/bin/bash", "LC_ALL=C",
		"XDG_RUNTIME_DIR=/run/user/1000", "TMPDIR=/tmp/pilot-outputs", NULL
	};

	/* The ordinary FUSE comparison needs the guest's setuid fusermount3.
	 * Changing credentials resets PDEATHSIG, so arm it after the drop. */
	if (dup3(sock, BROKER_FD, 0) < 0 || close_range(4, ~0U, 0) < 0 ||
	    sigprocmask(SIG_SETMASK, mask, NULL) || setgroups(0, NULL) ||
	    setresgid(1000, 1000, 1000) || setresuid(1000, 1000, 1000) ||
	    prctl(PR_SET_PDEATHSIG, SIGKILL) || chdir("/")) {
		perror("prepare guest runner");
		_exit(1);
	}
	if (getppid() != parent)
		_exit(1);
	if (check)
		check_disconnect(env);
	execve(argv[0], argv, env);
	perror("exec guest runner");
	_exit(1);
}

/* The broker is single-threaded and a subreaper. Only target its own
 * unreaped children. Killing one may reparent more descendants to us. */
static int drain_children(void)
{
	char path[80];
	int killed = 0;
	snprintf(path, sizeof(path), "/proc/self/task/%d/children", getpid());
	for (;;) {
		pid_t pid = waitpid(-1, NULL, WNOHANG);
		if (pid < 0) {
			if (errno == ECHILD)
				return killed;
			perror("wait for guest children");
			return -1;
		}
		if (pid > 0)
			continue;

		FILE *children = fopen(path, "re");
		if (!children) {
			perror(path);
			return -1;
		}
		int found = fscanf(children, "%d", &pid);
		fclose(children);
		if (found != 1 || pid <= 1) {
			fputs("Cannot identify remaining guest children\n", stderr);
			return -1;
		}
		fprintf(stderr, "Stopping leftover guest child %d\n", pid);
		int status;
		if ((kill(pid, SIGKILL) < 0 && errno != ESRCH) ||
		    waitpid(pid, &status, 0) < 0) {
			perror("reap guest child");
			return -1;
		}
		if (WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL)
			killed++;
	}
}

static int supervise(int sock, int signals, pid_t child)
{
	struct pollfd fds[] = { {signals, POLLIN, 0}, {sock, POLLIN, 0} };
	for (;;) {
		/* Normal exit closes the socket just before SIGCHLD. A live
		 * runner abandoning the broker gets a short grace period. */
		int ready = poll(fds, 2, fds[1].fd < 0 ? 1000 : -1);
		if (ready <= 0) {
			if (ready < 0)
				perror("poll guest broker");
			else
				fputs("Guest runner abandoned broker\n", stderr);
			return 1;
		}
		if (fds[0].revents) {
			struct signalfd_siginfo info;
			if (read(signals, &info, sizeof(info)) != sizeof(info) ||
			    info.ssi_signo != SIGCHLD)
				return 1;
			for (;;) {
				int status;
				pid_t pid = waitpid(-1, &status, WNOHANG);
				if (!pid)
					break;
				if (pid < 0)
					return 1;
				if (pid != child)
					continue;
				if (WIFEXITED(status))
					return WEXITSTATUS(status);
				fprintf(stderr, "Guest runner killed by signal %d\n", WTERMSIG(status));
				return 1;
			}
		}
		if (fds[1].revents) {
			int status = serve(sock);
			if (status < 0) {
				perror("guest broker transport");
				return 1;
			}
			if (!status)
				fds[1].fd = -1;
		}
	}
}

int main(int argc, char **argv)
{
	sigset_t mask, oldmask;
	int sockets[2];
	bool check = argc == 2 && !strcmp(argv[1], "--check-disconnect");

	if ((argc != 1 && !check) || !test_guest()) {
		fputs("Requires the disposable pilot kernel test guest\n", stderr);
		return 1;
	}
	sigemptyset(&mask);
	sigaddset(&mask, SIGCHLD);
	sigaddset(&mask, SIGTERM);
	sigaddset(&mask, SIGINT);
	sigaddset(&mask, SIGHUP);
	if (close_range(3, ~0U, 0) || fcntl(0, F_GETFD) < 0 ||
	    fcntl(1, F_GETFD) < 0 || fcntl(2, F_GETFD) < 0 ||
	    unshare(CLONE_NEWNS) || mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) ||
	    prctl(PR_SET_CHILD_SUBREAPER, 1) || signal(SIGCHLD, SIG_DFL) == SIG_ERR ||
	    sigprocmask(SIG_BLOCK, &mask, &oldmask) ||
	    socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sockets)) {
		perror("prepare guest broker");
		return 1;
	}
	int signals = signalfd(-1, &mask, SFD_CLOEXEC);
	if (signals < 0) {
		perror("signalfd");
		return 1;
	}

	pid_t parent = getpid();
	pid_t child = fork();
	if (child == 0)
		runner(sockets[1], parent, &oldmask, check);
	if (child < 0) {
		perror("fork guest runner");
		return 1;
	}
	close(sockets[1]);
	int result = supervise(sockets[0], signals, child);
	close(sockets[0]);
	close(signals);
	int killed = drain_children();
	if (check) {
		if (result != ABANDONED || killed != 1 || total != 1 || live != 1 ||
		    !views[0].mounted) {
			fprintf(stderr, "Disconnect test failed: status=%d killed=%d total=%d live=%d\n",
				result, killed, total, live);
			result = 1;
		} else {
			result = 0;
		}
	} else if (killed) {
		result = 1;
	}
	for (int i = 0; i < SLOTS; i++) {
		if (!views[i].created)
			continue;
		fprintf(stderr, "Cleaning up unreleased view %s\n", views[i].target);
		if (release(&views[i]) < 0) {
			perror(views[i].target);
			result = 1;
		}
		if (!check || i != 0)
			result = 1;
	}
	if (check && !result)
		puts("PILOT-DISCONNECT-DONE");
	return result;
}
