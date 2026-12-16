// SPDX-License-Identifier: GPL-2.0-only
/* Descriptor-only operations in the disposable, single-tenant guest.
 * The root mount provider never executes a worker's metadata syscall.
 */
#include <linux/cred.h>
#include <linux/file.h>
#include <linux/fs.h>
#include <linux/namei.h>
#include <linux/pid.h>
#include <linux/sched/signal.h>
#include <linux/uaccess.h>

#include "control.h"
#include "channel.h"
#include "fs.h"

/* Do not reuse a ticket after closing a controller and recycling its slot. */
static atomic64_t sequence = ATOMIC64_INIT(0);

/* All edit views share one fixed tree. Positive counts are kernel renames
 * and unlinks, negative counts are claimed metadata operations. Operations
 * of the same kind may overlap. The broker takes a reservation at claim
 * and completion or controller close releases it. A queued ticket owns
 * nothing. No task returns to userspace holding a kernel lock.
 */
static atomic_t edits = ATOMIC_INIT(0);
static DECLARE_WAIT_QUEUE_HEAD(changes);

int pilot_begin_name_change(void)
{
	long wait = wait_event_killable_timeout(changes, atomic_inc_unless_negative(&edits), HZ);

	return wait > 0 ? 0 : wait < 0 ? -EINTR : -EBUSY;
}

void pilot_end_name_change(void)
{
	if (atomic_dec_and_test(&edits))
		wake_up_all(&changes);
}

static void release_claim(void)
{
	if (atomic_inc_and_test(&edits))
		wake_up_all(&changes);
}

static bool guest_identity(void)
{
	return uid_eq(current_fsuid(), KUIDT_INIT(1000)) &&
		gid_eq(current_fsgid(), KGIDT_INIT(1000));
}

static bool controller_identity(void)
{
	const struct cred *c = current_cred();

	return guest_identity() && c->user_ns == &init_user_ns &&
		uid_eq(c->uid, c->fsuid) && uid_eq(c->euid, c->fsuid) &&
		gid_eq(c->gid, c->fsgid) && gid_eq(c->egid, c->fsgid) &&
		cap_isclear(c->cap_effective) && cap_isclear(c->cap_permitted);
}

static bool owned(struct pilot_node *node)
{
	struct dentry *d = node->lower.dentry;
	struct inode *inode = d_inode(d);

	return !pilot_retired(node) && !d_unlinked(d) && !d_mountpoint(d) &&
		!IS_APPEND(inode) && !IS_IMMUTABLE(inode) && !(inode->i_mode & 07000) &&
		uid_eq(inode->i_uid, current_fsuid()) && gid_eq(inode->i_gid, current_fsgid()) &&
		((S_ISREG(inode->i_mode) && inode->i_nlink == 1) ||
		 (S_ISDIR(inode->i_mode) && !IS_DEADDIR(inode)));
}

static bool permitted(struct pilot_control *ctl, struct pilot_node *node)
{
	if (!owned(node) || pilot_decide(ctl->base, ctl->once, node->name, PILOT_WRITE) != PILOT_ALLOW)
		return false;
	return !d_is_dir(node->lower.dentry) ||
		(!pilot_has_child_policy(ctl->base, node->name) &&
		 !pilot_has_child_policy(ctl->once, node->name));
}

/* The calling VFS operation pins the inode. The channel can borrow its node
 * only under ctl->lock, until the caller clears the slot under that same lock.
 * No lower VFS lock is held during the round trip. Dispatches serialize
 * only within a single controller, independently of policy misses.
 */
int pilot_dispatch(struct inode *inode, u32 operation, u32 value)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_control *ctl = mount->control;
	struct pilot_operation *job = &ctl->operation;
	struct pilot_node *node = inode->i_private;
	int err = -EACCES;
	long wait;

	if (!guest_identity())
		return -EACCES;
	if (mutex_lock_interruptible(&ctl->operations))
		return -EINTR;
	if (pilot_current_path(inode))
		goto unlock;
	mutex_lock(&ctl->lock);
	if (!ctl->broker || !ctl->editable || ctl->closed || job->phase != IDLE ||
	    !permitted(ctl, node))
		goto out;
	job->ticket = (struct pilot_ticket) {
		.type = PILOT_OPERATION, .length = sizeof(job->ticket) - 8,
		.id = atomic64_inc_return(&sequence), .operation = operation, .value = value,
	};
	job->base = pilot_revision(ctl->base);
	job->once = pilot_revision(ctl->once);
	job->node = node;
	job->phase = QUEUED;
	wake_up_all(&ctl->wait);
	mutex_unlock(&ctl->lock);

	wait = wait_event_interruptible_timeout(ctl->wait,
		READ_ONCE(ctl->closed) || READ_ONCE(job->phase) == DONE, 5 * HZ);
	mutex_lock(&ctl->lock);
	/* A claim commits the request. A signal must never cause a retry while
	 * the broker can still complete the exact operation. Bound lost replies.
	 */
	if (job->phase == CLAIMED) {
		mutex_unlock(&ctl->lock);
		wait_event_timeout(ctl->wait, READ_ONCE(job->phase) == DONE, HZ);
		mutex_lock(&ctl->lock);
	}
	if (job->phase == DONE) {
		err = job->status;
	} else {
		err = job->phase == CLAIMED ? -EIO : wait < 0 ? -EINTR : -EACCES;
		pilot_shutdown_locked(ctl);
	}
	job->node = NULL;
	/* A timed-out caller cannot invalidate the broker's descriptor.
	 * Release its name reservation only on a late receipt or real close.
	 * No upper inode reference survives the return to the worker.
	 */
	if (job->phase != CLAIMED)
		job->phase = IDLE;
out:
	mutex_unlock(&ctl->lock);
unlock:
	mutex_unlock(&ctl->operations);
	return err;
}

static void complete_locked(struct pilot_control *ctl, int status)
{
	if (ctl->operation.phase == CLAIMED)
		release_claim();
	ctl->operation.status = status;
	ctl->operation.phase = DONE;
	wake_up_all(&ctl->wait);
}

void pilot_broker_closed_locked(struct pilot_control *ctl)
{
	if (ctl->operation.phase == CLAIMED)
		complete_locked(ctl, -EIO);
}

/* Open in the unprivileged broker's own namespace and credentials. Compare
 * both mount and dentry with the worker's pinned lower object. Do not copy
 * the worker's pathname to userspace or give the worker a lower descriptor.
 * Enter and leave with ctl->lock held. Never retain a node over the unlock.
 */
static int claim_locked(struct pilot_control *ctl, const struct pilot_ticket *ticket)
{
	struct pilot_operation *job = &ctl->operation;
	struct file *file = NULL;
	struct path path;
	char *name, *actual;
	int fd = -1, err = -ESTALE;
	bool reserved;

	if (job->phase != DELIVERED || memcmp(ticket, &job->ticket, sizeof(*ticket)))
		return -EPROTO;
	name = __getname();
	if (!name)
		return -ENOMEM;
	if (strscpy(name, job->node->name, PATH_MAX) < 0) {
		__putname(name);
		return -ENAMETOOLONG;
	}
	mutex_unlock(&ctl->lock);
	reserved = wait_event_killable_timeout(changes,
					atomic_dec_unless_positive(&edits), HZ) > 0;
	if (reserved && !kern_path(name, LOOKUP_NO_XDEV | LOOKUP_NO_SYMLINKS, &path)) {
		file = dentry_open(&path, O_PATH, current_cred());
		path_put(&path);
		if (!IS_ERR(file))
			fd = get_unused_fd_flags(O_CLOEXEC);
	}
	mutex_lock(&ctl->lock);
	if (ctl->closed || job->phase != DELIVERED || job->ticket.id != ticket->id) {
		err = -EPIPE;
		goto discard;
	}
	if (fd < 0 || !path_equal(&file->f_path, &job->node->lower) ||
	    job->base != pilot_revision(ctl->base) || job->once != pilot_revision(ctl->once) ||
	    !permitted(ctl, job->node))
		goto denied;
	actual = dentry_path_raw(file->f_path.dentry, name, PATH_MAX);
	if (IS_ERR(actual) || strcmp(actual, job->node->name))
		goto denied;
	job->phase = CLAIMED;
	__putname(name);
	fd_install(fd, file);
	return fd;
denied:
	complete_locked(ctl, -EACCES);
discard:
	mutex_unlock(&ctl->lock);
	if (reserved)
		release_claim();
	if (fd >= 0)
		put_unused_fd(fd);
	if (!IS_ERR_OR_NULL(file))
		fput(file);
	__putname(name);
	mutex_lock(&ctl->lock);
	return err;
}

long pilot_control_ioctl(struct file *file, unsigned int cmd, unsigned long arg)
{
	struct pilot_control *ctl = file->private_data;
	struct pilot_receipt reply;
	struct pilot_ticket ticket;
	void __user *data = (void __user *)arg;
	int result = -EPROTO;

	if (cmd != PILOT_ENABLE && cmd != PILOT_CLAIM && cmd != PILOT_COMPLETE)
		return -ENOTTY;
	if (!controller_identity())
		return -EPERM;
	if ((cmd == PILOT_CLAIM && copy_from_user(&ticket, data, sizeof(ticket))) ||
	    (cmd == PILOT_COMPLETE && copy_from_user(&reply, data, sizeof(reply))))
		return -EFAULT;
	mutex_lock(&ctl->lock);
	if (!ctl->editable || !ctl->attached || (ctl->closed && cmd != PILOT_COMPLETE))
		result = -EPIPE;
	else if (cmd == PILOT_ENABLE) {
		if (!ctl->broker && !arg) {
			ctl->broker = get_pid(task_pid(current));
			result = 0;
		}
	} else if (ctl->broker == task_pid(current)) {
		if (cmd == PILOT_CLAIM)
			result = claim_locked(ctl, &ticket);
		else if (ctl->operation.phase == CLAIMED && !reply.reserved &&
			 reply.id == ctl->operation.ticket.id && reply.status <= 0 &&
			 reply.status >= -255 && reply.status != -ESTALE) {
			complete_locked(ctl, reply.status);
			result = 0;
		}
	}
	if (result < 0 && result != -ESTALE)
		pilot_shutdown_locked(ctl);
	mutex_unlock(&ctl->lock);
	return result;
}
