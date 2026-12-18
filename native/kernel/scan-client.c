// SPDX-License-Identifier: GPL-2.0-only
/* Unprivileged read-only client. Each connection owns one mount until
 * release or disconnect. No inherited descriptors or paths sent to root.
 */
#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/vfs.h>
#include <unistd.h>
#include <uv.h>

#include "scan-tree.h"

enum { SLOTS = 16, DEADLINE_MS = 750 };

struct lease {
	int fd, socket, pin;
	napi_env env;
	napi_ref callback;
	uv_poll_t controller, broker;
	unsigned handles;
};

/* State belongs to one Node environment, including when loaded by workers. */
struct client {
	struct lease *slots[SLOTS];
};

static napi_value error(napi_env env, const char *message)
{
	napi_throw_error(env, NULL, message);
	return NULL;
}

/* validate() is a compatibility probe on the operator's published root.
 * No lease is needed until it completes. One job and its JS cancel function
 * each hold one reference, both released on the JS thread. A detached or
 * repeatedly invoked cancel callback cannot affect another validation.
 */
struct validation {
	napi_deferred result;
	napi_async_work work;
	unsigned refs;
	atomic_bool cancelled;
	bool valid;
	char *target;
	char source[];
};

static void drop_validation(napi_env env, void *data, void *hint)
{
	(void)env;
	(void)hint;
	struct validation *job = data;
	if (!--job->refs)
		free(job);
}

static napi_value cancel_validation(napi_env env, napi_callback_info info)
{
	void *data;
	napi_value result;
	if (napi_get_cb_info(env, info, NULL, NULL, NULL, &data) || napi_get_undefined(env, &result))
		return error(env, "Cannot cancel scan validation");
	struct validation *job = data;
	/* A queued job may be cancelled outright. A running job observes the
	 * flag during traversal and closes all descriptors before completion.
	 */
	if (job->work && !atomic_exchange(&job->cancelled, true))
		napi_cancel_async_work(env, job->work);
	return result;
}

static void walk_tree(napi_env env, void *data)
{
	(void)env;
	struct validation *job = data;
	uid_t uid = getuid();
	job->valid = uid && !atomic_load(&job->cancelled) &&
		     scan_tree(job->source, uid, job->target, &job->cancelled);
}

static void complete_validation(napi_env env, napi_status status, void *data)
{
	struct validation *job = data;
	bool valid = status == napi_ok && job->valid && !atomic_load(&job->cancelled);
	if (job->work)
		napi_delete_async_work(env, job->work);
	job->work = NULL;
	napi_value result;
	if (!napi_get_boolean(env, valid, &result))
		napi_resolve_deferred(env, job->result, result);
	drop_validation(env, job, NULL);
}

static napi_value validate(napi_env env, napi_callback_info info)
{
	napi_value args[2], result, cancel, name;
	size_t argc = 2, bytes = 0, target = 0, copied = 0;
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL))
		return error(env, "Cannot read scan validation path");
	bool valid = argc == 2 && !napi_get_value_string_utf8(env, args[0], NULL, 0, &bytes) &&
		     !napi_get_value_string_utf8(env, args[1], NULL, 0, &target) &&
		     bytes > 1 && bytes < PATH_MAX && target && target < PATH_MAX;
	struct validation *job = calloc(1, sizeof(*job) + (valid ? bytes + target + 2 : 0));
	if (!job)
		return error(env, "Cannot allocate scan validation");
	if (valid)
		job->target = job->source + bytes + 1;
	atomic_init(&job->cancelled, false);
	job->refs = 1;
	if (napi_create_promise(env, &job->result, &result) ||
	    napi_create_function(env, "cancel", NAPI_AUTO_LENGTH, cancel_validation, job, &cancel) ||
	    napi_add_finalizer(env, cancel, job, drop_validation, NULL, NULL)) {
		free(job);
		return error(env, "Cannot initialize scan validation");
	}
	job->refs++;
	const napi_property_descriptor method = { .utf8name = "cancel", .value = cancel };
	if (napi_define_properties(env, result, 1, &method)) {
		drop_validation(env, job, NULL);
		return error(env, "Cannot attach scan cancellation");
	}
	if (!valid || napi_get_value_string_utf8(env, args[0], job->source, bytes + 1, &copied) ||
	    copied != bytes || memchr(job->source, 0, bytes) ||
	    napi_get_value_string_utf8(env, args[1], job->target, target + 1, &copied) ||
	    copied != target || memchr(job->target, 0, target) ||
	    napi_create_string_utf8(env, "pilot:scan", NAPI_AUTO_LENGTH, &name) ||
	    napi_create_async_work(env, NULL, name, walk_tree, complete_validation, job, &job->work) ||
	    napi_queue_async_work(env, job->work))
		complete_validation(env, napi_generic_failure, job);
	return result;
}

static bool reply(int socket, int32_t *value, int *fd)
{
	struct pollfd wait = { .fd = socket, .events = POLLIN };
	if (poll(&wait, 1, DEADLINE_MS) != 1 || !(wait.revents & (POLLIN | POLLHUP)))
		return false;

	uint32_t word;
	struct iovec payload = { &word, sizeof(word) };
	struct msghdr msg = { .msg_iov = &payload, .msg_iovlen = 1 };
	union {
		struct cmsghdr align;
		char bytes[CMSG_SPACE(sizeof(int))];
	} control;
	if (fd) {
		msg.msg_control = control.bytes;
		msg.msg_controllen = sizeof(control.bytes);
	}
	ssize_t n = recvmsg(socket, &msg, MSG_CMSG_CLOEXEC | MSG_DONTWAIT);
	/* A connection queued behind the last draining client can close
	 * before accept. Only a clean pre-lease disconnect is unavailable.
	 * Keep malformed replies and lost release confirmations fatal.
	 */
	if (fd && ((n < 0 && errno == ECONNRESET) ||
		   (!n && (wait.revents & POLLHUP) && !msg.msg_controllen &&
		    !(msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC))))) {
		*value = -ENODEV;
		return true;
	}
	if (n < 0)
		return false;
	bool valid = n == sizeof(word) && !(msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC));
	struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
	if (header) {
		if (!fd || header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS)
			return false;
		/* Even a buffer sized for one descriptor can fit two in its
		 * alignment padding. Close every delivered fd on a bad reply.
		 */
		int *received = (int *)CMSG_DATA(header);
		size_t count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
		if (!valid || count != 1) {
			for (size_t i = 0; i < count; ++i)
				close(received[i]);
			return false;
		}
		*fd = received[0];
	}
	if (valid)
		*value = (int32_t)le32toh(word);
	return valid;
}

static bool controller_fd(int fd)
{
	struct stat expected, actual;
	int flags = fcntl(fd, F_GETFL);
	return flags >= 0 && (flags & O_ACCMODE) == O_RDWR &&
		fcntl(fd, F_GETFD) == FD_CLOEXEC && !fstat(fd, &actual) &&
		!lstat("/dev/pilot_ro", &expected) &&
		S_ISCHR(actual.st_mode) && S_ISCHR(expected.st_mode) &&
		actual.st_rdev == expected.st_rdev &&
		!fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void dispose(uv_handle_t *handle)
{
	struct lease *lease = handle->data;
	if (!--lease->handles)
		free(lease);
}

static void unwatch(struct lease *lease)
{
	if (!lease->callback)
		return;
	uv_poll_stop(&lease->controller);
	uv_poll_stop(&lease->broker);
	napi_delete_reference(lease->env, lease->callback);
	lease->callback = NULL;
}

/* Close both polls before either descriptor can be recycled. Only normal
 * release waits for the broker to confirm the unmount. An environment
 * teardown just disconnects so that the broker can reclaim the slot.
 */
static bool finish(struct lease *lease, bool confirm)
{
	int fd = lease->fd, socket = lease->socket, pin = lease->pin;
	unwatch(lease);
	if (lease->handles == 2)
		uv_close((uv_handle_t *)&lease->broker, dispose);
	if (lease->handles)
		uv_close((uv_handle_t *)&lease->controller, dispose);
	else
		free(lease);

	bool ok = !close(fd);
	if (close(pin))
		ok = false;
	if (confirm) {
		int32_t status;
		if (send(socket, "R", 1, MSG_NOSIGNAL | MSG_DONTWAIT) != 1 ||
		    !reply(socket, &status, NULL) || status)
			ok = false;
	}
	return !close(socket) && ok;
}

static void cleanup(void *data)
{
	struct client *client = data;
	for (int i = 0; i < SLOTS; ++i)
		if (client->slots[i])
			finish(client->slots[i], false);
	free(client);
}

static napi_value acquire(napi_env env, napi_callback_info info)
{
	const struct sockaddr_un address = { .sun_family = AF_UNIX, .sun_path = "/dev/pilot-scan/broker" };
	struct ucred peer;
	socklen_t length = sizeof(peer);
	void *data;
	napi_value result, number;
	uv_loop_t *loop;
	int fd = -1, pin = -1;
	int32_t slot;

	if (napi_get_cb_info(env, info, NULL, NULL, NULL, &data) ||
	    napi_get_uv_event_loop(env, &loop) || napi_get_null(env, &result))
		return error(env, "Cannot initialize scan lease");
	struct client *client = data;
	int sock = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	if (sock < 0)
		return error(env, "Cannot create scan socket");
	if (connect(sock, (const struct sockaddr *)&address, sizeof(address))) {
		if (errno == ENOENT || errno == ECONNREFUSED || errno == EAGAIN || errno == EACCES)
			goto unavailable;
		goto failed;
	}
	if (getsockopt(sock, SOL_SOCKET, SO_PEERCRED, &peer, &length) ||
	    length != sizeof(peer) || peer.uid != 0 || !reply(sock, &slot, &fd))
		goto failed;
	if (fd < 0 && (slot == -ENOSPC || slot == -EOPNOTSUPP || slot == -ENODEV || slot == -EXDEV))
		goto unavailable;
	if (slot < 0 || slot >= SLOTS || client->slots[slot] || fd < 0 || !controller_fd(fd))
		goto failed;
	/* Keep the service from unmounting and recycling this source while
	 * bubblewrap is still resolving it. This descriptor never enters a worker. */
	char path[48];
	struct statfs fs;
	snprintf(path, sizeof(path), "/dev/pilot-scan/view-%d", slot);
	pin = open(path, O_PATH | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
	if (pin < 0 || fstatfs(pin, &fs) || fs.f_type != 0x50494c54)
		goto failed;
	if (napi_create_object(env, &result) ||
	    napi_create_int32(env, fd, &number) || napi_set_named_property(env, result, "fd", number) ||
	    napi_create_int32(env, slot, &number) || napi_set_named_property(env, result, "slot", number))
		goto failed;
	struct lease *lease = calloc(1, sizeof(*lease));
	if (!lease)
		goto failed;
	lease->fd = fd;
	lease->pin = pin;
	lease->socket = sock;
	lease->env = env;
	if (uv_poll_init(loop, &lease->controller, fd)) {
		free(lease);
		goto failed;
	}
	lease->controller.data = lease;
	lease->handles = 1;
	if (uv_poll_init(loop, &lease->broker, sock)) {
		finish(lease, false);
		return error(env, "Cannot monitor scan broker");
	}
	lease->broker.data = lease;
	lease->handles = 2;
	client->slots[slot] = lease;
	return result;
unavailable:
	close(sock);
	return result;
failed:
	if (pin >= 0)
		close(pin);
	if (fd >= 0)
		close(fd);
	close(sock);
	return error(env, "Invalid or unavailable scan broker response");
}

static bool notify(struct lease *lease, int status, const void *bytes, size_t length)
{
	napi_env env = lease->env;
	napi_handle_scope scope;
	napi_value callback, global, args[2];
	if (napi_open_handle_scope(env, &scope))
		return false;
	bool ok = !napi_get_reference_value(env, lease->callback, &callback) &&
		!napi_get_global(env, &global) && !napi_create_int32(env, status, &args[0]) &&
		!napi_create_buffer_copy(env, length, bytes, NULL, &args[1]) &&
		!napi_make_callback(env, NULL, global, callback, 2, args, NULL);
	napi_close_handle_scope(env, scope);
	return ok;
}

static void readable(uv_poll_t *poll, int status, int events)
{
	struct lease *lease = poll->data;
	char bytes[40 + 4096];
	(void)events;
	/* No broker traffic is expected between acquisition and release. */
	if (poll == &lease->broker && status >= 0)
		status = -EPIPE;
	for (int i = 0; i < 16 && lease->callback; ++i) {
		if (status >= 0) {
			ssize_t n = read(lease->fd, bytes, sizeof(bytes));
			if (n < 0 && (errno == EAGAIN || errno == EINTR))
				return;
			uint32_t type, length;
			if (n > 40) {
				memcpy(&type, bytes, 4);
				memcpy(&length, bytes + 4, 4);
				if ((le32toh(type) == 1 || le32toh(type) == 2) &&
				    le32toh(length) == (uint32_t)n - 8 &&
				    notify(lease, 0, bytes, (size_t)n))
					continue;
			}
			status = n < 0 ? -errno : -EPROTO;
		}
		/* A callback may already have released this controller. libuv
		 * defers freeing its handles until the next event-loop turn.
		 */
		if (lease->callback) {
			uv_poll_stop(&lease->controller);
			uv_poll_stop(&lease->broker);
			const uint32_t stop[] = { htole32(3), 0 };
			ssize_t sent = write(lease->fd, stop, sizeof(stop));
			(void)sent;
			notify(lease, status, "", 0);
		}
		return;
	}
}

static struct lease **lookup(napi_env env, napi_callback_info info, size_t expected, napi_value *args)
{
	void *data;
	size_t argc = expected;
	double fd;
	if (napi_get_cb_info(env, info, &argc, args, NULL, &data) || argc != expected ||
	    napi_get_value_double(env, args[0], &fd))
		return NULL;
	struct client *client = data;
	for (int i = 0; i < SLOTS; ++i)
		if (client->slots[i] && client->slots[i]->fd == fd)
			return &client->slots[i];
	return NULL;
}

static napi_value watch(napi_env env, napi_callback_info info)
{
	napi_value args[2], result;
	napi_valuetype type;
	struct lease **slot = lookup(env, info, 2, args);
	if (!slot || napi_typeof(env, args[1], &type) || napi_get_undefined(env, &result))
		return error(env, "Invalid scan controller");
	struct lease *lease = *slot;
	if (type == napi_null) {
		unwatch(lease);
		return result;
	}
	if (type != napi_function || lease->callback ||
	    napi_create_reference(env, args[1], 1, &lease->callback))
		return error(env, "Invalid scan controller callback");
	if (uv_poll_start(&lease->controller, UV_READABLE, readable) ||
	    uv_poll_start(&lease->broker, UV_READABLE | UV_DISCONNECT, readable)) {
		unwatch(lease);
		return error(env, "Cannot monitor scan controller");
	}
	return result;
}

static napi_value release(napi_env env, napi_callback_info info)
{
	napi_value arg, result;
	struct lease **slot = lookup(env, info, 1, &arg);
	if (!slot || napi_get_undefined(env, &result))
		return error(env, "Invalid scan lease");
	struct lease *lease = *slot;
	*slot = NULL;
	if (!finish(lease, true))
		return error(env, "Scan broker failed to confirm release");
	return result;
}

NAPI_MODULE_INIT()
{
	struct client *client = calloc(1, sizeof(*client));
	if (!client || napi_add_env_cleanup_hook(env, cleanup, client)) {
		free(client);
		return error(env, "Cannot initialize scan client");
	}
	const napi_property_descriptor methods[] = {
		{ .utf8name = "validate", .method = validate, .data = client },
		{ .utf8name = "acquire", .method = acquire, .data = client },
		{ .utf8name = "watch", .method = watch, .data = client },
		{ .utf8name = "release", .method = release, .data = client },
	};
	if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods))
		return error(env, "Cannot export scan client");
	return exports;
}
