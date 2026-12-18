// SPDX-License-Identifier: GPL-2.0-only
/* Optional foreground service for a single-tenant Linux guest. Never setuid.
 * The operator selects one frozen corpus and must keep it frozen. Clients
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
#include <sys/mount.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/vfs.h>
#include <unistd.h>

#define SERVICE "/dev/pilot-scan"
#define DEVICE "/dev/pilot_ro"
enum { CAPACITY = 16, MAX_DEPTH = 128 };
struct view {
	char path[48];
	bool created, mounted;
};
static struct view views[CAPACITY];

/* Restrict names to a lossless subset of the policy protocol. */
static bool printable(const char *s)
{
	for (; *s; ++s)
		if ((unsigned char)*s < 32 || (unsigned char)*s > 126)
			return false;
	return true;
}

static bool trusted(const struct stat *st)
{
	return st->st_uid == 0 && !(st->st_mode & 0022);
}

/* O_PATH inspects special files without opening them for I/O. NO_XDEV
 * rejects bind mounts even if they have the same underlying st_dev. */
static int child(int parent, const char *name)
{
	const struct open_how how = {
		.flags = O_PATH | O_CLOEXEC,
		.resolve = RESOLVE_NO_XDEV | RESOLVE_NO_SYMLINKS | RESOLVE_BENEATH,
	};
	return syscall(SYS_openat2, parent, name, &how, sizeof(how));
}

static bool frozen(int fd, size_t length, unsigned depth)
{
	struct stat st;
	if (fstat(fd, &st) || !trusted(&st) || (st.st_mode & 07222))
		return false;
	if (S_ISREG(st.st_mode))
		return depth != 0 && st.st_nlink == 1;
	if (!S_ISDIR(st.st_mode) || depth >= MAX_DEPTH)
		return false;
	int dir = openat(fd, ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
	if (dir < 0)
		return false;
	DIR *stream = fdopendir(dir);
	if (!stream) {
		close(dir);
		return false;
	}
	bool valid = false;
	for (;;) {
		errno = 0;
		struct dirent *entry = readdir(stream);
		if (!entry) {
			valid = errno == 0;
			break;
		}
		const char *name = entry->d_name;
		if (!strcmp(name, ".") || !strcmp(name, ".."))
			continue;
		size_t next = length + 1 + strlen(name);
		if (next >= PATH_MAX || !printable(name))
			break;
		int item = child(dir, name);
		if (item < 0)
			break;
		bool ok = frozen(item, next, depth + 1);
		close(item);
		if (!ok)
			break;
	}
	closedir(stream);
	return valid;
}

static bool corpus(const char *source)
{
	static const char *const reserved[] = {
		"bin", "boot", "dev", "etc", "lib", "lib64", "proc", "root",
		"run", "sbin", "sys", "tmp", "usr", "var",
	};
	size_t length = strlen(source);
	if (length < 2 || length >= PATH_MAX || source[0] != '/' ||
	    strspn(source, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./-") != length)
		return false;
	char path[PATH_MAX];
	memcpy(path, source + 1, length);
	char *rest = path, *name;
	int fd = open("/", O_DIRECTORY | O_PATH | O_CLOEXEC);
	if (fd < 0)
		return false;
	struct statfs fs;
	bool valid = false;
	if (fstatfs(fd, &fs) || fs.f_type != EXT4_SUPER_MAGIC)
		goto out;
	while ((name = strsep(&rest, "/"))) {
		struct stat st;
		if (!*name || !strcmp(name, ".") || !strcmp(name, "..") ||
		    fstat(fd, &st) || !S_ISDIR(st.st_mode) || !trusted(&st))
			goto out;
		if (name == path)
			for (size_t i = 0; i < sizeof(reserved) / sizeof(*reserved); ++i)
				if (!strcmp(name, reserved[i]))
					goto out;
		int next = child(fd, name);
		if (next < 0)
			goto out;
		close(fd);
		fd = next;
	}
	valid = frozen(fd, length, 0);
out:
	close(fd);
	return valid;
}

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
	snprintf(options, sizeof(options), "fd=%d", fd);
	if (!mkdir(view->path, 0700)) {
		view->created = true;
		if (!mount(source, view->path, "pilot_ro",
			   MS_RDONLY | MS_NODEV | MS_NOSUID | MS_NOEXEC, options)) {
			view->mounted = true;
			return fd;
		}
	}
	int error = errno;
	close(fd);
	return -error;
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
	for (int i = 0; i < CAPACITY; ++i) {
		clients[i] = (struct pollfd){-1, POLLIN, 0};
		snprintf(views[i].path, sizeof(views[i].path), SERVICE "/view-%d", i);
	}
	int result = 1;
	for (;;) {
		if (poll(fds, CAPACITY + 2, -1) < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		if (fds[1].revents) {
			if (fds[1].revents != POLLIN)
				break;
			/* Drain active workers on an orderly stop. Their pins can
			 * legitimately outlive any busy-unmount retry window.
			 * New calls get the ordinary unavailable response.
			 */
			fds[1].fd = -1;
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

static bool publish(const char *source)
{
	int fd = open(SERVICE "/root.new", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0444);
	if (fd < 0)
		return false;
	ssize_t n = write(fd, source, strlen(source));
	return close(fd) == 0 && n == (ssize_t)strlen(source) &&
		rename(SERVICE "/root.new", SERVICE "/root") == 0;
}

int main(int argc, char **argv)
{
	if (argc != 3 || getuid() || geteuid() || getgid() || getegid() ||
	    !*argv[1] || strspn(argv[1], "0123456789") != strlen(argv[1]))
		return 1;
	unsigned long uid = strtoul(argv[1], NULL, 10);
	struct stat st;
	if (!uid || uid >= UINT32_MAX || lstat("/dev", &st) || !S_ISDIR(st.st_mode) ||
	    !trusted(&st) || lstat(DEVICE, &st) || !S_ISCHR(st.st_mode) || !trusted(&st) ||
	    !corpus(argv[2])) {
		fputs("Requires an installed pilot_ro device, a non-root UID and a frozen corpus\n", stderr);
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
	if (signals < 0 || listener < 0 || mkdir(SERVICE, 0711)) {
		perror("prepare pilot scan broker");
		return 1;
	}
	if (bind(listener, (const struct sockaddr *)&address, sizeof(address)) ||
	    chmod(address.sun_path, 0600) || chown(address.sun_path, uid, 0) ||
	    listen(listener, CAPACITY) || !publish(argv[2]))
		perror("publish pilot scan broker");
	else
		result = serve(listener, signals, (uid_t)uid, argv[2]);
	close(listener);
	close(signals);
	unlink(SERVICE "/root");
	unlink(SERVICE "/root.new");
	unlink(address.sun_path);
	for (int i = 0; i < CAPACITY; ++i)
		if (release(&views[i])) {
			fprintf(stderr, "Cannot release %s\n", views[i].path);
			result = 1;
		}
	if (rmdir(SERVICE))
		result = 1;
	return result;
}
