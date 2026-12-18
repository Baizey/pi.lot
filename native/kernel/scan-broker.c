// SPDX-License-Identifier: GPL-2.0-only
/* Optional foreground service for a single-tenant Linux guest. Never setuid.
 * The operator selects one fixed tree under trusted ancestors. Clients
 * supply neither paths nor commands. Each connection owns at most one view.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/vfs.h>
#include <unistd.h>

#include "scan-tree.h"

#define SERVICE "/dev/pilot-scan"
#define OWNER "/dev/.pilot-scan-owner-v1"
#define DEVICE "/dev/pilot_ro"
#define VIEW_FLAGS (MS_RDONLY | MS_NODEV | MS_NOSUID | MS_NOEXEC)
enum { CAPACITY = 16 };
struct view {
	char path[48];
	bool created, mounted;
};
static struct view views[CAPACITY];

/* Keep ownership on failure. Never detach a busy mount or reuse its slot. */
static int release(struct view *view)
{
	if (view->mounted) {
		for (unsigned i = 0; umount2(view->path, UMOUNT_NOFOLLOW); ++i) {
			if (errno != EBUSY || i == 5)
				return -errno;
			usleep(10000U << i);
		}
		view->mounted = false;
	}
	if (view->created && rmdir(view->path))
		return -errno;
	view->created = false;
	return 0;
}

static struct view *slot(const char *name)
{
	for (int i = 0; i < CAPACITY; ++i)
		if (!strcmp(name, views[i].path + sizeof(SERVICE)))
			return &views[i];
	return NULL;
}

/* A dead broker may have vanished between any two system calls. Inspect
 * the whole namespace under the exclusive lock before touching residue.
 * Reject stacked mounts, mounts inside views and unexpected bind sources.
 */
static bool inspect_mounts(const char *source)
{
	FILE *mounts = fopen("/proc/self/mountinfo", "re");
	if (!mounts)
		return false;
	char expected[PATH_MAX + 32], *line = NULL;
	snprintf(expected, sizeof(expected), " - pilot_ro %s ", source);
	size_t size = 0;
	bool valid = false;
	while (getline(&line, &size, mounts) >= 0) {
		char *p = line;
		for (int i = 0; i < 3; ++i)
			strsep(&p, " ");
		char *root = strsep(&p, " "), *where = strsep(&p, " ");
		if (!p || !strcmp(where, SERVICE))
			goto out;
		if (strncmp(where, SERVICE "/", sizeof(SERVICE)))
			continue;
		struct view *view = slot(where + sizeof(SERVICE));
		struct statfs fs;
		if (!view || view->mounted || strcmp(root, "/") || !strstr(p, expected) ||
		    statfs(where, &fs) || fs.f_type != 0x50494c54 ||
		    (fs.f_flags & VIEW_FLAGS) != VIEW_FLAGS)
			goto out;
		view->mounted = true;
	}
	valid = feof(mounts) && !ferror(mounts);
out:
	free(line);
	fclose(mounts);
	return valid;
}

static bool inspect_files(DIR *dir, uid_t uid)
{
	for (;;) {
		errno = 0;
		const struct dirent *entry = readdir(dir);
		if (!entry)
			return !errno;
		const char *name = entry->d_name;
		if (!strcmp(name, ".") || !strcmp(name, ".."))
			continue;
		struct stat st;
		if (fstatat(dirfd(dir), name, &st, AT_SYMLINK_NOFOLLOW))
			return false;
		struct view *view = slot(name);
		if (view) {
			if (!S_ISDIR(st.st_mode) || (!view->mounted &&
			    (st.st_uid || st.st_mode != (S_IFDIR | 0700))))
				return false;
			view->created = true;
		} else if (!strcmp(name, "broker")) {
			if (!S_ISSOCK(st.st_mode) || st.st_nlink != 1 || (st.st_uid && st.st_uid != uid))
				return false;
		} else if ((strcmp(name, "root") && strcmp(name, "root.new")) ||
			   st.st_uid || st.st_nlink != 1 || st.st_mode != (S_IFREG | 0444)) {
			return false;
		}
	}
}

static bool reset_service(void)
{
	bool ok = true;
	for (int i = 0; i < CAPACITY; ++i)
		if (release(&views[i])) {
			fprintf(stderr, "Cannot release %s\n", views[i].path);
			ok = false;
		}
	if (!ok)
		return false;
	const char *files[] = {SERVICE "/root", SERVICE "/root.new", SERVICE "/broker"};
	for (size_t i = 0; i < sizeof(files) / sizeof(*files); ++i)
		if (unlink(files[i]) && errno != ENOENT)
			return false;
	return true;
}

/* The marker outlives the directory at both ends of its lifetime. A crash
 * between mkdir and bind, or after rmdir, is therefore recoverable too.
 * A contender racing unlink must reject the old zero-link descriptor.
 */
static int claim_service(uid_t uid, const char *source)
{
	for (int i = 0; i < CAPACITY; ++i)
		snprintf(views[i].path, sizeof(views[i].path), SERVICE "/view-%d", i);
	struct stat st;
	bool stale = !lstat(OWNER, &st);
	if (stale) {
		if (st.st_uid || st.st_mode != (S_IFREG | 0600))
			return -1;
	} else if (errno != ENOENT || !lstat(SERVICE, &st) || errno != ENOENT) {
		return -1;
	}
	int lock = open(OWNER, O_RDONLY | O_CLOEXEC | O_NOFOLLOW |
			(stale ? 0 : O_CREAT | O_EXCL), 0600);
	if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) || fstat(lock, &st) ||
	    st.st_nlink != 1 || st.st_size || st.st_uid || st.st_mode != (S_IFREG | 0600))
		return -1;
	if (!mkdir(SERVICE, 0711))
		return lock;
	if (!stale) {
		unlink(OWNER);
		return -1;
	}
	if (errno != EEXIST || lstat(SERVICE, &st) || st.st_uid || st.st_mode != (S_IFDIR | 0711))
		return -1;
	DIR *dir = opendir(SERVICE);
	if (!dir)
		return -1;
	bool valid = inspect_mounts(source) && inspect_files(dir, uid);
	closedir(dir);
	return valid && reset_service() ? lock : -1;
}

static bool reply(int socket, int status, int controller)
{
	uint32_t code = htole32((uint32_t)status);
	struct iovec payload = {&code, sizeof(code)};
	struct msghdr message = {.msg_iov = &payload, .msg_iovlen = 1};
	union {
		struct cmsghdr align;
		char data[CMSG_SPACE(sizeof(int))];
	} control = {0};
	if (controller >= 0) {
		message.msg_control = control.data;
		message.msg_controllen = sizeof(control.data);
		struct cmsghdr *header = CMSG_FIRSTHDR(&message);
		header->cmsg_level = SOL_SOCKET;
		header->cmsg_type = SCM_RIGHTS;
		header->cmsg_len = CMSG_LEN(sizeof(int));
		memcpy(CMSG_DATA(header), &controller, sizeof(int));
	}
	return sendmsg(socket, &message, MSG_NOSIGNAL) == sizeof(code);
}

static int acquire(struct view *view, const char *source)
{
	int fd = open(DEVICE, O_RDWR | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return errno == ENOENT ? -ENODEV : -errno;
	char options[32];
	snprintf(options, sizeof(options), "scan-v1,fd=%d", fd);
	if (!mkdir(view->path, 0700)) {
		view->created = true;
		if (!mount(source, view->path, "pilot_ro", VIEW_FLAGS, options)) {
			view->mounted = true;
			return fd;
		}
	}
	int error = errno;
	close(fd);
	/* Legacy and experimental modules reject the versioned mount. */
	return error == EINVAL ? -EOPNOTSUPP : -error;
}

static bool accept_client(int listener, uid_t uid, const char *source, struct pollfd *clients)
{
	int socket = accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
	if (socket < 0)
		return errno == EINTR || errno == EAGAIN || errno == ECONNABORTED;
	if (!source) {
		reply(socket, -ENODEV, -1);
		close(socket);
		return true;
	}
	struct ucred peer;
	socklen_t size = sizeof(peer);
	int status = -EACCES;
	if (!getsockopt(socket, SOL_SOCKET, SO_PEERCRED, &peer, &size) &&
	    size == sizeof(peer) && peer.uid == uid) {
		status = -ENOSPC;
		for (int i = 0; i < CAPACITY; ++i) {
			if (clients[i].fd >= 0)
				continue;
			struct view *view = &views[i];
			int controller = acquire(view, source);
			if (controller >= 0) {
				bool sent = reply(socket, i, controller);
				close(controller);
				if (sent) {
					clients[i].fd = socket;
					return true;
				}
			}
			bool clean = release(view) == 0;
			if (controller < 0)
				reply(socket, clean ? controller : -EIO, -1);
			close(socket);
			return clean;
		}
	}
	reply(socket, status, -1);
	close(socket);
	return true;
}

static bool finish_client(struct pollfd *client, struct view *view)
{
	char byte;
	struct iovec payload = {&byte, 1};
	struct msghdr message = {.msg_iov = &payload, .msg_iovlen = 1};
	ssize_t n = recvmsg(client->fd, &message, 0);
	if (n < 0 && (errno == EAGAIN || errno == EINTR) && !(client->revents & (POLLERR | POLLHUP)))
		return true;
	int status = release(view);
	if (n == 1 && byte == 'R' && !(message.msg_flags & (MSG_TRUNC | MSG_CTRUNC)))
		reply(client->fd, status, -1);
	close(client->fd);
	client->fd = -1;
	return status == 0;
}

static int serve(int listener, int signals, uid_t uid, const char *source)
{
	struct pollfd fds[CAPACITY + 2] = {{listener, POLLIN, 0}, {signals, POLLIN, 0}};
	struct pollfd *clients = fds + 2;
	for (int i = 0; i < CAPACITY; ++i)
		clients[i] = (struct pollfd){-1, POLLIN, 0};
	int result = 1;
	for (;;) {
		if (poll(fds, CAPACITY + 2, -1) < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		if (fds[1].revents) {
			struct signalfd_siginfo signal;
			if (fds[1].revents != POLLIN || !source ||
			    read(signals, &signal, sizeof(signal)) != sizeof(signal))
				break;
			/* Drain active workers on an orderly stop. Their pins can
			 * legitimately outlive any busy-unmount retry window.
			 * New calls get the ordinary unavailable response. A
			 * second signal closes the service even for a stuck client.
			 */
			source = NULL;
		}
		bool active = false;
		for (int i = 0; i < CAPACITY; ++i) {
			if (clients[i].revents && !finish_client(&clients[i], &views[i]))
				goto done;
			active |= clients[i].fd >= 0;
		}
		if (!source && !active) {
			result = 0;
			break;
		}
		if (fds[0].revents && (fds[0].revents != POLLIN ||
		    !accept_client(listener, uid, source, clients)))
			break;
	}
done:
	for (int i = 0; i < CAPACITY; ++i)
		if (clients[i].fd >= 0)
			close(clients[i].fd);
	return result;
}

static bool publish(const char *source, bool mutable)
{
	int fd = open(SERVICE "/root.new", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0444);
	if (fd < 0)
		return false;
	/* Older clients reject the tagged path, so cannot skip validation. */
	const char *tag = mutable ? "v1 mutable " : "v1 frozen ";
	bool tagged = write(fd, tag, strlen(tag)) == (ssize_t)strlen(tag);
	ssize_t n = tagged ? write(fd, source, strlen(source)) : -1;
	return close(fd) == 0 && n == (ssize_t)strlen(source) &&
		rename(SERVICE "/root.new", SERVICE "/root") == 0;
}

int main(int argc, char **argv)
{
	bool mutable = argc == 4 && !strcmp(argv[3], "--mutable");
	if ((argc != 3 && !mutable) || getuid() || geteuid() || getgid() || getegid() ||
	    !*argv[1] || strspn(argv[1], "0123456789") != strlen(argv[1]))
		return 1;
	unsigned long uid = strtoul(argv[1], NULL, 10);
	struct stat st;
	if (!uid || uid >= UINT32_MAX || lstat("/dev", &st) || !S_ISDIR(st.st_mode) ||
	    !scan_trusted(&st) || lstat(DEVICE, &st) || !S_ISCHR(st.st_mode) || !scan_trusted(&st) ||
	    !(mutable ? scan_root(argv[2], (uid_t)uid) : scan_tree(argv[2], 0, NULL, NULL))) {
		fputs("Requires an installed pilot_ro device, a non-root UID and a valid scan tree\n", stderr);
		return 1;
	}
	sigset_t mask;
	sigemptyset(&mask);
	sigaddset(&mask, SIGTERM);
	sigaddset(&mask, SIGINT);
	sigaddset(&mask, SIGHUP);
	if (sigprocmask(SIG_BLOCK, &mask, NULL))
		return 1;
	int signals = signalfd(-1, &mask, SFD_CLOEXEC);
	int listener = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	const struct sockaddr_un address = {.sun_family = AF_UNIX, .sun_path = SERVICE "/broker"};
	int result = 1;
	umask(0);
	if (signals < 0 || listener < 0)
		return 1;
	int lock = claim_service((uid_t)uid, argv[2]);
	if (lock < 0) {
		fputs("Cannot exclusively claim or recover pilot scan broker\n", stderr);
		return 1;
	}
	if (bind(listener, (const struct sockaddr *)&address, sizeof(address)) ||
	    chmod(address.sun_path, 0600) || chown(address.sun_path, uid, 0) ||
	    listen(listener, CAPACITY) || !publish(argv[2], mutable))
		perror("publish pilot scan broker");
	else
		result = serve(listener, signals, (uid_t)uid, argv[2]);
	close(listener);
	close(signals);
	if (!reset_service() || rmdir(SERVICE) || unlink(OWNER))
		result = 1;
	close(lock);
	return result;
}
