// SPDX-License-Identifier: GPL-2.0-only
/* A controller is bound to exactly one superblock. The open file
 * and the mount own independent references. Either endpoint can end access.
 */
#include <linux/file.h>
#include <linux/fs.h>
#include <linux/kref.h>
#include <linux/miscdevice.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/poll.h>
#include <linux/slab.h>
#include <linux/uaccess.h>
#include <linux/unaligned.h>
#include <linux/wait.h>

#include "control.h"
#include "channel.h"
#include "fs.h"

/* NativeFilesystemPolicyProtocol. Each read or write is one complete message.
 * Base snapshots are sent verbatim. STOP explicitly wakes a blocked reader.
 */
enum { MISS = 1, DENIAL = 2 };
enum { ONCE = 1, RESOLUTION = 2, STOP = 3 };
#define FRAME_HEADER 8
#define EVENT_HEADER 32
#define MAX_PENDING_BYTES (64U * 1024)

struct pilot_event {
	struct list_head link;
	size_t size;
	u8 data[];
};

void pilot_shutdown_locked(struct pilot_control *ctl)
{
	ctl->closed = true;
	wake_up_all(&ctl->wait);
}

static void destroy(struct kref *refs)
{
	struct pilot_control *ctl = container_of(refs, struct pilot_control, refs);
	struct pilot_event *event, *tmp;

	list_for_each_entry_safe(event, tmp, &ctl->events, link) {
		list_del(&event->link);
		kfree(event);
	}
	pilot_policy_free(ctl->base);
	pilot_policy_free(ctl->once);
	put_pid(ctl->broker);
	kfree(ctl);
}

static void disconnect(struct pilot_control *ctl, bool controller_closed)
{
	mutex_lock(&ctl->lock);
	pilot_shutdown_locked(ctl);
	if (controller_closed)
		pilot_broker_closed_locked(ctl);
	mutex_unlock(&ctl->lock);
	kref_put(&ctl->refs, destroy);
}

static int open_controller(struct inode *inode, struct file *file)
{
	struct pilot_control *ctl;

	if (!capable(CAP_SYS_ADMIN))
		return -EPERM;
	ctl = kzalloc(sizeof(*ctl), GFP_KERNEL_ACCOUNT);
	if (!ctl)
		return -ENOMEM;
	kref_init(&ctl->refs);
	mutex_init(&ctl->lock);
	mutex_init(&ctl->misses);
	mutex_init(&ctl->operations);
	init_waitqueue_head(&ctl->wait);
	INIT_LIST_HEAD(&ctl->events);
	file->private_data = ctl;
	return stream_open(inode, file);
}

static int release_controller(struct inode *inode, struct file *file)
{
	disconnect(file->private_data, true);
	return 0;
}

/* The file is owned by the trusted controller. Never allow malformed input
 * or a failed update to leave an older permissive snapshot in service.
 */
static int publish(struct pilot_control *ctl, const u8 *buf, size_t size)
{
	const u8 *payload = buf + FRAME_HEADER;

	if (!memcmp(buf, "PILOTNP2", 8))
		return pilot_policy_replace(&ctl->base, buf, size, true);
	size -= FRAME_HEADER;
	if (get_unaligned_le32(buf + 4) != size)
		return -EINVAL;
	switch (get_unaligned_le32(buf)) {
	case ONCE:
		return pilot_policy_replace(&ctl->once, payload, size, false);
	case RESOLUTION:
		if (size != 25 || !ctl->pending || !ctl->delivered ||
		    get_unaligned_le64(payload) != ctl->pending ||
		    get_unaligned_le64(payload + 8) != pilot_revision(ctl->base) ||
		    get_unaligned_le64(payload + 16) != pilot_revision(ctl->once) ||
		    (payload[24] != PILOT_ALLOW && payload[24] != PILOT_DENY))
			return -EPROTO;
		ctl->approved = payload[24] == PILOT_ALLOW;
		ctl->pending = 0;
		wake_up_all(&ctl->wait);
		return 0;
	case STOP:
		if (size)
			return -EINVAL;
		pilot_shutdown_locked(ctl);
		return 0;
	default:
		return -EINVAL;
	}
}

static ssize_t control_write(struct file *file, const char __user *data,
			     size_t size, loff_t *offset)
{
	struct pilot_control *ctl = file->private_data;
	u8 *buf;
	int err;

	if (size < FRAME_HEADER || size > PILOT_MAX_SNAPSHOT_BYTES + FRAME_HEADER)
		buf = ERR_PTR(-EINVAL);
	else
		buf = vmemdup_user(data, size);
	mutex_lock(&ctl->lock);
	if (ctl->closed || !ctl->attached)
		err = -EPIPE;
	else if (IS_ERR(buf))
		err = PTR_ERR(buf);
	else
		err = publish(ctl, buf, size);
	if (err)
		pilot_shutdown_locked(ctl);
	mutex_unlock(&ctl->lock);
	if (!IS_ERR(buf))
		kvfree(buf);
	return err ? err : (ssize_t)size;
}

static ssize_t control_read(struct file *file, char __user *data,
			    size_t size, loff_t *offset)
{
	struct pilot_control *ctl = file->private_data;
	struct pilot_event *event;
	ssize_t ret;

	for (;;) {
		mutex_lock(&ctl->lock);
		if (ctl->closed) {
			mutex_unlock(&ctl->lock);
			return 0;
		}
		if (ctl->operation.phase == QUEUED || !list_empty(&ctl->events))
			break;
		mutex_unlock(&ctl->lock);
		if (file->f_flags & O_NONBLOCK)
			return -EAGAIN;
		ret = wait_event_interruptible(ctl->wait,
				READ_ONCE(ctl->closed) || READ_ONCE(ctl->queued) ||
				READ_ONCE(ctl->operation.phase) == QUEUED);
		if (ret)
			return ret;
	}

	if (ctl->operation.phase == QUEUED) {
		struct pilot_ticket ticket = ctl->operation.ticket;

		if (size < sizeof(ticket)) {
			mutex_unlock(&ctl->lock);
			return -EMSGSIZE;
		}
		ctl->operation.phase = DELIVERED;
		mutex_unlock(&ctl->lock);
		if (!copy_to_user(data, &ticket, sizeof(ticket)))
			return sizeof(ticket);
		mutex_lock(&ctl->lock);
		pilot_shutdown_locked(ctl);
		mutex_unlock(&ctl->lock);
		return -EFAULT;
	}
	event = list_first_entry(&ctl->events, struct pilot_event, link);
	if (size < event->size) {
		mutex_unlock(&ctl->lock);
		return -EMSGSIZE;
	}
	ctl->queued -= event->size;
	list_del(&event->link);
	if (get_unaligned_le32(event->data) == MISS)
		ctl->delivered = true;
	mutex_unlock(&ctl->lock);

	ret = event->size;
	if (copy_to_user(data, event->data, ret)) {
		mutex_lock(&ctl->lock);
		pilot_shutdown_locked(ctl);
		mutex_unlock(&ctl->lock);
		ret = -EFAULT;
	}
	kfree(event);
	return ret;
}

static __poll_t control_poll(struct file *file, poll_table *wait)
{
	struct pilot_control *ctl = file->private_data;
	__poll_t mask = 0;

	poll_wait(file, &ctl->wait, wait);
	mutex_lock(&ctl->lock);
	if (ctl->closed)
		mask = EPOLLHUP | EPOLLERR;
	else if (ctl->queued || ctl->operation.phase == QUEUED)
		mask = EPOLLIN | EPOLLRDNORM;
	mutex_unlock(&ctl->lock);
	return mask;
}

static const struct file_operations ops = {
	.owner = THIS_MODULE, .open = open_controller, .release = release_controller,
	.read = control_read, .write = control_write, .poll = control_poll,
	.unlocked_ioctl = pilot_control_ioctl,
};

static struct miscdevice device = {
	.minor = MISC_DYNAMIC_MINOR, .name = "pilot_ro", .mode = 0600, .fops = &ops,
};

int pilot_attach(struct super_block *sb, const char *data)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl;
	struct file *file;
	unsigned int fd;
	int err = -EBUSY;

	if (strncmp(data, "fd=", 3) || kstrtouint(data + 3, 10, &fd))
		return -EINVAL;
	file = fget(fd);
	if (!file)
		return -EBADF;
	if (file->f_op != &ops) {
		fput(file);
		return -EINVAL;
	}
	ctl = file->private_data;
	mutex_lock(&ctl->lock);
	if (!ctl->attached && !ctl->closed) {
		ctl->attached = true;
		ctl->editable = !sb_rdonly(sb);
		kref_get(&ctl->refs);
		mount->control = ctl;
		err = 0;
	}
	mutex_unlock(&ctl->lock);
	fput(file);
	return err;
}

void pilot_detach(struct super_block *sb)
{
	struct pilot_mount *mount = sb->s_fs_info;

	disconnect(mount->control, false);
}

static void enqueue(struct pilot_control *ctl, const char *path, enum pilot_access access,
		    u32 type, u64 id)
{
	struct pilot_event *event;
	size_t len = strlen(path), size = FRAME_HEADER + EVENT_HEADER + len;
	u8 *data;

	if (size > MAX_PENDING_BYTES - ctl->queued)
		goto fail;
	event = kzalloc(struct_size(event, data, size), GFP_KERNEL_ACCOUNT);
	if (!event)
		goto fail;
	event->size = size;
	data = event->data;
	put_unaligned_le32(type, data);
	put_unaligned_le32(EVENT_HEADER + len, data + 4);
	put_unaligned_le64(id, data + 8);
	put_unaligned_le64(pilot_revision(ctl->base), data + 16);
	put_unaligned_le64(pilot_revision(ctl->once), data + 24);
	data[32] = access;
	put_unaligned_le32(len, data + 36);
	memcpy(data + 40, path, len);
	list_add_tail(&event->link, &ctl->events);
	ctl->queued += size;
	wake_up_all(&ctl->wait);
	return;
fail:
	pilot_shutdown_locked(ctl);
}

static bool allowed_locked(struct pilot_control *ctl, const char *path,
			   enum pilot_access access)
{
	return !ctl->closed && pilot_decide(ctl->base, ctl->once, path, access) == PILOT_ALLOW;
}

/* Faults and final checks under filesystem locks cannot prompt. */
bool pilot_allowed(struct super_block *sb, const char *path, enum pilot_access access)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool allowed;

	if (access == PILOT_MMAP || (access == PILOT_WRITE && sb_rdonly(sb)))
		return false;
	mutex_lock(&ctl->lock);
	allowed = allowed_locked(ctl, path, access);
	mutex_unlock(&ctl->lock);
	return allowed;
}

bool pilot_link_allowed(struct super_block *sb, const char *path, const char *target)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool allowed;

	mutex_lock(&ctl->lock);
	allowed = sb_rdonly(sb) && allowed_locked(ctl, path, PILOT_READ) &&
		  allowed_locked(ctl, target, PILOT_READ) &&
		  !pilot_has_child_policy(ctl->base, path) &&
		  !pilot_has_child_policy(ctl->once, path);
	mutex_unlock(&ctl->lock);
	return allowed;
}

/* Private writable mappings require all three grants in the same snapshots.
 * The caller holds the mmap lock, so never wait for a userspace decision.
 */
bool pilot_private_allowed(struct super_block *sb, const char *path)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool allowed;

	if (sb_rdonly(sb))
		return false;
	mutex_lock(&ctl->lock);
	allowed = allowed_locked(ctl, path, PILOT_READ) &&
		  allowed_locked(ctl, path, PILOT_WRITE) &&
		  allowed_locked(ctl, path, PILOT_MMAP);
	mutex_unlock(&ctl->lock);
	return allowed;
}

/* A grant for create or rename may have changed during another prompt.
 * Require all grants in a single pair of current snapshots.
 */
bool pilot_read_write_allowed(struct super_block *sb, const char *path, const char *rename_to)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool allowed;

	if (sb_rdonly(sb))
		return false;
	mutex_lock(&ctl->lock);
	allowed = allowed_locked(ctl, path, PILOT_READ) &&
		  allowed_locked(ctl, path, PILOT_WRITE) &&
		  (!rename_to || allowed_locked(ctl, rename_to, PILOT_WRITE));
	mutex_unlock(&ctl->lock);
	return allowed;
}

/* Check both trees together after all prompts and under the rename locks. */
bool pilot_tree_move_allowed(struct super_block *sb, const char *path, const char *rename_to)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool allowed;

	if (sb_rdonly(sb))
		return false;
	mutex_lock(&ctl->lock);
	allowed = !ctl->closed &&
		  pilot_policy_allows_tree_move(ctl->base, ctl->once, path, rename_to);
	mutex_unlock(&ctl->lock);
	return allowed;
}

/* Never hold the snapshot lock while asking userspace. Serialize only misses
 * and recheck after waiting for a preceding approval. The reply alone cannot
 * grant access. The current snapshots must cover the exact operation too.
 */
int pilot_authorize(struct super_block *sb, const char *path, enum pilot_access access)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	bool serial = false;
	int decision, result = -EACCES;

	if (access == PILOT_WRITE && sb_rdonly(sb))
		return -EROFS;
	if (!path || (access != PILOT_READ && access != PILOT_WRITE))
		return -EACCES;
retry:
	mutex_lock(&ctl->lock);
	if (ctl->closed || !ctl->base || !ctl->once)
		goto out;
	decision = pilot_decide(ctl->base, ctl->once, path, access);
	if (decision == PILOT_ALLOW) {
		result = 0;
		goto out;
	}
	if (decision == PILOT_DENY) {
		enqueue(ctl, path, access, DENIAL, 0);
		goto out;
	}
	if (!serial) {
		mutex_unlock(&ctl->lock);
		if (mutex_lock_interruptible(&ctl->misses))
			return -EINTR;
		serial = true;
		goto retry;
	}
	ctl->delivered = false;
	ctl->approved = false;
	ctl->pending = ++ctl->sequence;
	enqueue(ctl, path, access, MISS, ctl->pending);
	mutex_unlock(&ctl->lock);
	decision = wait_event_interruptible(ctl->wait,
			READ_ONCE(ctl->closed) || !READ_ONCE(ctl->pending));
	mutex_lock(&ctl->lock);
	if (decision)
		pilot_shutdown_locked(ctl);
	if (ctl->approved && allowed_locked(ctl, path, access))
		result = 0;
out:
	mutex_unlock(&ctl->lock);
	if (serial)
		mutex_unlock(&ctl->misses);
	return result;
}

int pilot_control_start(void) { return misc_register(&device); }
void pilot_control_stop(void) { misc_deregister(&device); }
