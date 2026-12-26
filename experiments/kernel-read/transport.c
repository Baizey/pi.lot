// SPDX-License-Identifier: GPL-2.0-only
/* Single Node event loop in the offline test guest. Only this process may
 * receive controllers. Neither the broker nor the controllers survive exec. */
#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <uv.h>
#include "../../native/kernel/operation.h"

enum { BROKER = 3, FIRST = 100, SLOTS = 128 };

static int request(uint32_t op, uint32_t slot, bool receive_fd)
{
	uint32_t words[] = { htole32(op), htole32(slot) }, result;
	union {
		struct cmsghdr align;
		char bytes[CMSG_SPACE(sizeof(int))];
	} control;
	struct iovec payload = { &result, sizeof(result) };
	struct msghdr msg = { .msg_iov = &payload, .msg_iovlen = 1,
		.msg_control = control.bytes, .msg_controllen = receive_fd ? sizeof(control.bytes) : 0 };
	if (TEMP_FAILURE_RETRY(send(BROKER, words, sizeof(words), MSG_NOSIGNAL)) != sizeof(words))
		return -EIO;
	ssize_t n = TEMP_FAILURE_RETRY(recvmsg(BROKER, &msg, MSG_CMSG_CLOEXEC));
	if (n < 0)
		return -errno;
	int code = n == sizeof(result) ? (int32_t)le32toh(result) : -EPROTO;
	struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
	bool acquired = (op == 1 || op == 6 || op == 7) && code == 0;
	if (!acquired && !header && !(msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC)))
		return code;

	/* recvmsg can return the success status but discard the controller
	 * when the descriptor table is full. Roll back the broker's mount. */
	int ret = -EPROTO;
	if (header && header->cmsg_level == SOL_SOCKET && header->cmsg_type == SCM_RIGHTS) {
		size_t count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
		int *fds = (int *)CMSG_DATA(header);
		if (acquired && slot < SLOTS && count == 1 &&
		    !(msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC))) {
			int target = FIRST + (int)slot;
			if (fds[0] == target)
				return target;
			int copy = fcntl(fds[0], F_DUPFD_CLOEXEC, target);
			ret = copy < 0 ? -errno : -EBUSY;
			if (copy == target) {
				close(fds[0]);
				return copy;
			}
			if (copy >= 0)
				close(copy);
		}
		for (size_t i = 0; i < count; i++)
			close(fds[i]);
	}
	if (acquired && request(2, slot, false))
		return -EIO;
	return ret;
}

static napi_value error(napi_env env, const char *message)
{
	napi_throw_error(env, NULL, message);
	return NULL;
}

static napi_value enable(napi_env env, napi_callback_info info)
{
	size_t argc = 1;
	napi_value arg, result;
	int32_t fd;

	if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) || argc != 1 ||
	    napi_get_value_int32(env, arg, &fd) || fd < FIRST || fd >= FIRST + SLOTS ||
	    napi_get_undefined(env, &result))
		return error(env, "Expected edit controller");
	int flags = fcntl(fd, F_GETFL);
	if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) || ioctl(fd, PILOT_ENABLE, 0))
		return error(env, "Cannot enable guest operation broker");
	return result;
}

static bool checked_fd(int fd, struct stat *st)
{
	int flags = fcntl(fd, F_GETFL);

	return flags >= 0 && (flags & O_PATH) && fcntl(fd, F_GETFD) == FD_CLOEXEC &&
		!fstat(fd, st) && st->st_uid == getuid() && st->st_gid == getgid() &&
		!(st->st_mode & 07000) && (S_ISDIR(st->st_mode) ||
		(S_ISREG(st->st_mode) && st->st_nlink == 1));
}

static int perform(int fd, const struct pilot_removal *request)
{
	const struct pilot_ticket *ticket = &request->ticket;
	struct stat st;

	if (!checked_fd(fd, &st))
		return -EACCES;
	if (ticket->operation == PILOT_RMDIR && !ticket->value) {
		const char *leaf = request->leaf;
		struct stat parent, named;

		/* Both objects are pinned. The guest excludes uncoordinated writers
		 * and the claim excludes name changes through other edit mounts.
		 */
		if (!S_ISDIR(st.st_mode) || !checked_fd(request->parent, &parent) ||
		    !S_ISDIR(parent.st_mode) || !*leaf || !memchr(leaf, 0, sizeof(request->leaf)) ||
		    strchr(leaf, '/') || !strcmp(leaf, ".") || !strcmp(leaf, "..") ||
		    fstatat(request->parent, leaf, &named, AT_SYMLINK_NOFOLLOW) ||
		    !S_ISDIR(named.st_mode) || named.st_dev != st.st_dev || named.st_ino != st.st_ino)
			return -EACCES;
		return unlinkat(request->parent, leaf, AT_REMOVEDIR) ? -errno : 0;
	}
	if (ticket->operation == PILOT_CHMOD && ticket->value <= 0777)
		return syscall(SYS_fchmodat2, fd, "", ticket->value, AT_EMPTY_PATH) ? -errno : 0;
	if (ticket->operation == PILOT_CHOWN && ticket->value &&
	    !(ticket->value & ~(PILOT_SET_UID | PILOT_SET_GID))) {
		uid_t uid = ticket->value & PILOT_SET_UID ? getuid() : (uid_t)-1;
		gid_t gid = ticket->value & PILOT_SET_GID ? getgid() : (gid_t)-1;
		return fchownat(fd, "", uid, gid, AT_EMPTY_PATH) ? -errno : 0;
	}
	return -EPERM;
}

/* Neither a pathname nor an open lower descriptor crosses into JS. Do
 * not retry an uncertain result. A stale claim already woke its waiter.
 */
static int handle_ticket(int controller, const struct pilot_ticket *ticket, bool claim_only)
{
	if (ticket->type != PILOT_OPERATION || ticket->length != sizeof(*ticket) - 8)
		return -EPROTO;
	struct pilot_removal request = { .ticket = *ticket, .parent = -1 };
	bool removal = ticket->operation == PILOT_RMDIR;
	int fd = ioctl(controller, removal ? PILOT_CLAIM_REMOVAL : PILOT_CLAIM, &request);
	if (fd < 0)
		return errno == ESTALE ? 0 : -errno;
	struct pilot_receipt reply = { .id = ticket->id };
	if (!claim_only)
		reply.status = perform(fd, &request);
	if (removal && close(request.parent) && !reply.status)
		reply.status = -EIO;
	if (close(fd) && !reply.status)
		reply.status = -EIO;
	if (claim_only)
		return reply.status ? reply.status : 1;
	return ioctl(controller, PILOT_COMPLETE, &reply) ? -errno : 1;
}

/* /proc/self/fd alone cannot detect slots reserved but never installed.
 * The controller runs these probes with no other allocation in flight.
 */
static int next_slots(int controller, int slots[2])
{
	slots[0] = fcntl(controller, F_DUPFD_CLOEXEC, 0);
	if (slots[0] < 0)
		return -1;
	slots[1] = fcntl(controller, F_DUPFD_CLOEXEC, 0);
	close(slots[0]);
	return slots[1] < 0 ? -1 : close(slots[1]);
}

/* Make the ticket readable but the result buffer unwritable. Both fd
 * reservations and the edit reservation must roll back on copy failure.
 */
static int fault_removal(int controller, const struct pilot_ticket *ticket)
{
	struct pilot_removal *arg = mmap(NULL, sizeof(*arg), PROT_READ | PROT_WRITE,
					 MAP_ANONYMOUS | MAP_PRIVATE, -1, 0);
	int before[2], after[2], status = -EIO;

	if (arg == MAP_FAILED)
		return -errno;
	arg->ticket = *ticket;
	arg->parent = -1;
	if (!mprotect(arg, sizeof(*arg), PROT_READ) && !next_slots(controller, before)) {
		int fd = ioctl(controller, PILOT_CLAIM_REMOVAL, arg);

		if (fd < 0 && errno == EFAULT && !next_slots(controller, after) &&
		    !memcmp(before, after, sizeof(before)))
			status = 1;
		if (fd >= 0) {
			close(fd);
			if (arg->parent >= 0)
				close(arg->parent);
		}
	}
	return munmap(arg, sizeof(*arg)) ? -errno : status;
}

/* Give the broker just one slot for the duration of a synchronous claim.
 * The worker must get EMFILE. Restore the limit before returning to Node.
 */
static int one_slot(int controller, const struct pilot_ticket *ticket)
{
	struct pilot_removal arg = { .ticket = *ticket, .parent = -1 };
	struct rlimit limit, saved;
	int before[2], after[2], fd, err;

	if (getrlimit(RLIMIT_NOFILE, &saved) || next_slots(controller, before))
		return -EIO;
	limit = saved;
	limit.rlim_cur = before[0] + 1;
	if (setrlimit(RLIMIT_NOFILE, &limit))
		return -EIO;
	fd = ioctl(controller, PILOT_CLAIM_REMOVAL, &arg);
	err = errno;
	if (setrlimit(RLIMIT_NOFILE, &saved))
		err = EIO;
	if (fd >= 0) {
		close(fd);
		close(arg.parent);
		return -EIO;
	}
	return err == ESTALE && !next_slots(controller, after) &&
		!memcmp(before, after, sizeof(before)) ? 1 : -EIO;
}

/* Manual delivery lets the guest tests pause between read and claim. */
static napi_value service(napi_env env, napi_callback_info info)
{
	size_t argc = 3, length;
	napi_value args[3], result;
	int32_t controller;
	uint32_t phase = 0;
	struct pilot_ticket ticket;
	void *bytes;

	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) || argc < 2 ||
	    (argc == 3 && napi_get_value_uint32(env, args[2], &phase)) ||
	    napi_get_value_int32(env, args[0], &controller) || controller < FIRST ||
	    controller >= FIRST + SLOTS || napi_get_buffer_info(env, args[1], &bytes, &length) ||
	    length != sizeof(ticket))
		return error(env, "Invalid broker arguments");
	memcpy(&ticket, bytes, sizeof(ticket));
	/* Negative tests for the disposable guest. No fd crosses into JS. */
	int status;
	if (phase <= 1) {
		status = handle_ticket(controller, &ticket, phase == 1);
	} else if (phase == 2) {
		struct pilot_receipt reply = { .id = ticket.id, .status = -ECANCELED };
		status = ioctl(controller, PILOT_COMPLETE, &reply) ? -EIO : 1;
	} else if (phase == 3 && ticket.operation == PILOT_RMDIR) {
		status = fault_removal(controller, &ticket);
	} else if (phase == 4 && ticket.operation == PILOT_RMDIR) {
		struct pilot_receipt reply = { .id = ticket.id };
		status = ioctl(controller, PILOT_COMPLETE, &reply) < 0 && errno == EPROTO ? 1 : -EIO;
	} else if (phase == 5 && ticket.operation == PILOT_RMDIR) {
		status = one_slot(controller, &ticket);
	} else {
		return error(env, "Invalid test phase");
	}
	if (status < 0)
		return error(env, "Operation ticket rejected");
	if (napi_get_boolean(env, status > 0, &result))
		return error(env, "Cannot report broker status");
	return result;
}

static napi_value exchange(napi_env env, napi_callback_info info)
{
	size_t argc = 3;
	napi_value args[3], result;
	/* A test can omit the ancillary buffer to force MSG_CTRUNC. */
	bool receive_fd = true;
	uint32_t op, slot;
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) || argc < 2 ||
	    (argc == 3 && napi_get_value_bool(env, args[2], &receive_fd)) ||
	    napi_get_value_uint32(env, args[0], &op) || napi_get_value_uint32(env, args[1], &slot))
		return error(env, "Expected broker operation and slot");
	if (napi_create_int32(env, request(op, slot, receive_fd), &result))
		return error(env, "Invalid broker reply");
	return result;
}

struct watcher {
	uv_poll_t poll;
	napi_env env;
	napi_ref callback;
	int fd;
};
static struct watcher *active[SLOTS];

static bool policy_event(struct watcher *w, int status, const void *bytes, size_t length)
{
	napi_env env = w->env;
	napi_handle_scope scope;
	napi_value callback, global, args[2];
	if (napi_open_handle_scope(env, &scope))
		return false;
	bool ok = !napi_get_reference_value(env, w->callback, &callback) &&
		!napi_get_global(env, &global) && !napi_create_int32(env, status, &args[0]) &&
		!napi_create_buffer_copy(env, length, bytes, NULL, &args[1]) &&
		!napi_make_callback(env, NULL, global, callback, 2, args, NULL);
	napi_close_handle_scope(env, scope);
	return ok;
}

/* Only policy events and failures need a JS callback. Polling is level
 * triggered. Bound each turn and stop if a callback releases this lease.
 */
static void readable(uv_poll_t *poll, int status, int events)
{
	struct watcher *w = (struct watcher *)poll;
	int fd = w->fd;
	union {
		struct pilot_ticket ticket;
		char bytes[40 + 4096];
	} frame;
	(void)events;

	for (int i = 0; i < 16 && active[fd - FIRST] == w; i++) {
		if (status >= 0) {
			ssize_t n = read(fd, frame.bytes, sizeof(frame.bytes));
			if (n < 0 && (errno == EAGAIN || errno == EINTR))
				return;
			if (n == sizeof(frame.ticket)) {
				status = handle_ticket(fd, &frame.ticket, false);
				if (status >= 0)
					continue;
			} else if (n > 40) {
				if (!policy_event(w, 0, frame.bytes, n))
					goto failed;
				continue;
			} else {
				status = n < 0 ? -errno : -EPROTO;
			}
		}
		if (!policy_event(w, status, "", 0))
			goto failed;
		return;
	}
	return;
failed:
	/* A consumed policy miss cannot be replayed. Wake its waiter even
	 * when JS cannot receive the callback. Never stop a recycled slot.
	 */
	if (active[fd - FIRST] == w) {
		const uint32_t stop[] = { htole32(3), 0 };
		ssize_t sent = TEMP_FAILURE_RETRY(write(fd, stop, sizeof(stop)));
		(void)sent;
	}
}

static void dispose(uv_handle_t *handle)
{
	free(handle);
}

/* Passing null stops polling synchronously before JS closes the descriptor.
 * libuv defers freeing the handle itself until the next event loop turn. */
static napi_value watch(napi_env env, napi_callback_info info)
{
	size_t argc = 2;
	napi_value args[2], result;
	napi_valuetype type;
	uv_loop_t *loop;
	int32_t fd;
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) || argc != 2 ||
	    napi_get_value_int32(env, args[0], &fd) || fd < FIRST || fd >= FIRST + SLOTS ||
	    napi_typeof(env, args[1], &type) || napi_get_uv_event_loop(env, &loop) ||
	    napi_get_undefined(env, &result))
		return error(env, "Invalid controller watcher");
	struct watcher **slot = &active[fd - FIRST];
	if (type == napi_null && *slot) {
		struct watcher *w = *slot;
		*slot = NULL;
		uv_poll_stop(&w->poll);
		napi_delete_reference(env, w->callback);
		uv_close((uv_handle_t *)&w->poll, dispose);
		return result;
	}
	if (*slot || type != napi_function)
		return error(env, "Invalid poll lifecycle");
	struct watcher *w = calloc(1, sizeof(*w));
	if (!w || uv_poll_init(loop, &w->poll, fd)) {
		free(w);
		return error(env, "Cannot poll controller");
	}
	w->env = env;
	w->fd = fd;
	if (napi_create_reference(env, args[1], 1, &w->callback) ||
	    uv_poll_start(&w->poll, UV_READABLE, readable)) {
		if (w->callback)
			napi_delete_reference(env, w->callback);
		uv_close((uv_handle_t *)&w->poll, dispose);
		return error(env, "Cannot start controller poll");
	}
	*slot = w;
	return result;
}

NAPI_MODULE_INIT()
{
	const napi_property_descriptor methods[] = {
		{ .utf8name = "request", .method = exchange },
		{ .utf8name = "enable", .method = enable },
		{ .utf8name = "service", .method = service },
		{ .utf8name = "watch", .method = watch },
	};
	if (fcntl(BROKER, F_SETFD, FD_CLOEXEC) ||
	    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods))
		return error(env, "Cannot initialize guest transport");
	return exports;
}
