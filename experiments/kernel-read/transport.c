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
#include <sys/socket.h>
#include <unistd.h>
#include <uv.h>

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
	bool acquired = (op == 1 || op == 6) && code == 0;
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
};
static struct watcher *active[SLOTS];

static void readable(uv_poll_t *poll, int status, int events)
{
	struct watcher *w = (struct watcher *)poll;
	napi_env env = w->env;
	napi_handle_scope scope;
	napi_value callback, global, code;
	(void)events;
	if (napi_open_handle_scope(env, &scope))
		return;
	if (!napi_get_reference_value(env, w->callback, &callback) &&
	    !napi_get_global(env, &global) && !napi_create_int32(env, status, &code))
		napi_make_callback(env, NULL, global, callback, 1, &code, NULL);
	napi_close_handle_scope(env, scope);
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
		{ .utf8name = "watch", .method = watch },
	};
	if (fcntl(BROKER, F_SETFD, FD_CLOEXEC) || napi_define_properties(env, exports, 2, methods))
		return error(env, "Cannot initialize guest transport");
	return exports;
}
