// SPDX-License-Identifier: GPL-2.0-only
/* Disposable guest only. This table is never used by a read-only view. */
#include <linux/file.h>
#include <linux/fs_stack.h>
#include <linux/mount.h>
#include <linux/namei.h>
#include <linux/pagemap.h>
#include <linux/security.h>
#include <linux/slab.h>
#include <linux/uio.h>

#include "fs.h"
#include "control.h"

/* Do not return ESTALE for a changed target after a prompt. A namei retry
 * could otherwise apply the grant to the replacement at the same name.
 */
int pilot_permit_write(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;
	struct inode *backing = d_inode(node->lower.dentry);
	int err;

	if (!S_ISREG(inode->i_mode))
		return -EACCES;
	err = pilot_authorize(inode->i_sb, node->name, PILOT_WRITE);
	if (err)
		return err;
	if (pilot_current_path(inode) || IS_IMMUTABLE(backing) || IS_APPEND(backing) ||
	    (backing->i_mode & (S_ISUID | S_ISGID)))
		return -EACCES;
	return path_permission(&node->lower, MAY_WRITE);
}

/* Never propagate new timestamps into an existing upper mapping cache
 * without invalidating the old pages. Keep the ordinary write path cheap
 * for files that have never been mapped.
 */
static void changed(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;
	struct address_space *mapping = inode->i_mapping;

	filemap_invalidate_lock(mapping);
	if (mapping->nrpages)
		truncate_inode_pages(mapping, 0);
	fsstack_copy_inode_size(inode, d_inode(node->lower.dentry));
	filemap_invalidate_unlock(mapping);
}

static ssize_t write_iter(struct kiocb *io, struct iov_iter *src)
{
	struct file *file = io->ki_filp;
	struct inode *inode = file_inode(file);
	rwf_t flags;
	ssize_t ret;

	if (!is_sync_kiocb(io) || (io->ki_flags & (IOCB_NOWAIT | IOCB_DIRECT)))
		return -EOPNOTSUPP;
	ret = pilot_permit_write(inode);
	if (ret)
		return ret;
	/* The lower filesystem owns EOF. In particular do not emulate append
	 * with a seek followed by a write. Respect changes made with F_SETFL.
	 */
	flags = (__force rwf_t)(io->ki_flags & (IOCB_APPEND | IOCB_SYNC | IOCB_DSYNC));
	ret = vfs_iter_write(file->private_data, src, &io->ki_pos, flags);
	if (ret > 0)
		changed(inode);
	return ret;
}

static int sync_file(struct file *file, loff_t start, loff_t end, int datasync)
{
	int err = pilot_permit_file(file);

	return err ? err : vfs_fsync_range(file->private_data, start, end, datasync);
}

static int resize(struct mnt_idmap *idmap, struct dentry *entry, struct iattr *attr)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *node = inode->i_private;
	int err;

	/* Only VFS size changes, including O_TRUNC. Never pass upper file
	 * pointers, uid, mode or explicit timestamps to the lower filesystem.
	 */
	if (!(attr->ia_valid & ATTR_SIZE) ||
	    attr->ia_valid & ~(ATTR_SIZE | ATTR_OPEN | ATTR_FILE | ATTR_MTIME |
			       ATTR_CTIME | ATTR_KILL_SUID | ATTR_KILL_SGID |
			       ATTR_KILL_PRIV | ATTR_FORCE))
		return -EOPNOTSUPP;
	err = pilot_permit_write(inode);
	if (!err)
		err = vfs_truncate(&node->lower, attr->ia_size);
	if (!err)
		changed(inode);
	return err;
}

const struct file_operations pilot_edit_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read_iter = pilot_read, .llseek = pilot_seek, .mmap = pilot_mmap,
	.splice_read = copy_splice_read, .write_iter = write_iter, .fsync = sync_file,
};

const struct inode_operations pilot_edit_files = {
	.getattr = pilot_attributes, .setattr = resize, .permission = pilot_permission,
};

/* No lower directory lock or mount write reference is held over a policy
 * round trip. Resolve the name again under the lower parent lock. Compare
 * both positive and negative upper entries and reject changed targets.
 */
static struct dentry *locked_child(struct pilot_node *parent, struct dentry *upper)
{
	struct dentry *lower;
	struct inode *inode = d_inode(upper);
	struct pilot_node *node = inode ? inode->i_private : NULL;

	lower = lookup_one_len(upper->d_name.name, parent->lower.dentry, upper->d_name.len);
	if (IS_ERR(lower))
		return lower;
	if (d_mountpoint(lower) || (node ?
	    (lower != node->lower.dentry || !d_is_reg(lower) || d_inode(lower)->i_nlink != 1) :
	    d_really_is_positive(lower))) {
		dput(lower);
		return ERR_PTR(-EACCES);
	}
	return lower;
}

static int lock_parent(struct inode *dir)
{
	struct pilot_node *parent = dir->i_private;
	int err;

	if (pilot_current_path(dir))
		return -EACCES;
	err = mnt_want_write(parent->lower.mnt);
	if (!err)
		inode_lock_nested(d_inode(parent->lower.dentry), I_MUTEX_PARENT);
	return err;
}

static void unlock_parent(struct pilot_node *parent)
{
	inode_unlock(d_inode(parent->lower.dentry));
	mnt_drop_write(parent->lower.mnt);
}

/* Preallocate both pieces of the upper inode before changing the lower
 * directory. After vfs_create succeeds attach that precise lower dentry.
 */
static int create_file(struct inode *dir, struct dentry *entry, umode_t mode, int flags)
{
	struct pilot_node *parent = dir->i_private;
	struct pilot_node *node = pilot_alloc_node(parent, entry->d_name.name);
	struct dentry *lower;
	struct inode *inode;
	bool need_read = (flags & O_ACCMODE) == O_RDONLY;
	int err;

	if (IS_ERR(node))
		return PTR_ERR(node);
	err = pilot_authorize(dir->i_sb, node->name, PILOT_WRITE);
	if (!err && need_read)
		err = pilot_authorize(dir->i_sb, node->name, PILOT_READ);
	if (err)
		goto discard;
	inode = new_inode(dir->i_sb);
	if (!inode) {
		err = -ENOMEM;
		goto discard;
	}
	err = lock_parent(dir);
	if (err)
		goto drop;
	lower = locked_child(parent, entry);
	if (IS_ERR(lower)) {
		err = PTR_ERR(lower);
		goto unlock;
	}
	err = -EACCES;
	if (need_read ? !pilot_both_allowed(dir->i_sb, node->name, node->name, PILOT_READ) :
	    !pilot_allowed(dir->i_sb, node->name, PILOT_WRITE))
		goto release;
	mode = S_IFREG | (mode & 0777);
	err = security_path_mknod(&parent->lower, lower, mode, 0);
	if (!err)
		err = vfs_create(&nop_mnt_idmap, d_inode(parent->lower.dentry),
				 lower, mode, true);
	if (!err) {
		node->lower = (struct path){ .mnt = parent->lower.mnt, .dentry = lower };
		path_get(&node->lower);
		pilot_init_inode(inode, node);
		d_instantiate(entry, inode);
	}
release:
	dput(lower);
unlock:
	unlock_parent(parent);
	if (!err)
		return 0;
drop:
	iput(inode);
discard:
	kfree(node);
	return err;
}

/* The plain .create callback lacks the access mode. Check READ as well
 * before O_RDONLY|O_CREAT can create a file. Finish through normal .open.
 */
static int edit_open(struct inode *dir, struct dentry *entry, struct file *file,
		     unsigned int flags, umode_t mode)
{
	int err;

	if (d_in_lookup(entry)) {
		struct dentry *result = pilot_lookup(dir, entry, 0);

		if (IS_ERR(result))
			return PTR_ERR(result);
	}
	if (d_is_negative(entry) && (flags & O_CREAT)) {
		unsigned int original = file->f_flags;
		unsigned int access = original & O_ACCMODE;

		/* The VFS can normalize flags for atomic_open. Reject modes that
		 * would fail our subsequent backing open before creating anything.
		 */
		if (original & O_DIRECT || access == O_ACCMODE ||
		    (access == O_RDONLY && (original & O_TRUNC)) ||
		    (access != O_WRONLY && !(mode & S_IRUSR)) ||
		    (access != O_RDONLY && !(mode & S_IWUSR)))
			return -EACCES;
		err = create_file(dir, entry, mode, original);
		if (err)
			return err;
		file->f_mode |= FMODE_CREATED;
	}
	return finish_no_open(file, NULL);
}

static int remove_file(struct inode *dir, struct dentry *entry)
{
	struct pilot_node *parent = dir->i_private;
	struct pilot_node *node = d_inode(entry)->i_private;
	struct dentry *lower;
	int err = pilot_authorize(dir->i_sb, node->name, PILOT_WRITE);

	if (err)
		return err;
	if (pilot_current_path(d_inode(entry)))
		return -EACCES;
	err = lock_parent(dir);
	if (err)
		return err;
	lower = locked_child(parent, entry);
	if (IS_ERR(lower)) {
		err = PTR_ERR(lower);
	} else {
		err = -EACCES;
		if (pilot_allowed(dir->i_sb, node->name, PILOT_WRITE))
			err = security_path_unlink(&parent->lower, lower);
		if (!err)
			err = vfs_unlink(&nop_mnt_idmap, d_inode(parent->lower.dentry), lower, NULL);
		if (!err)
			clear_nlink(d_inode(entry));
		dput(lower);
	}
	unlock_parent(parent);
	return err;
}

static int move_file(struct mnt_idmap *map, struct inode *dir, struct dentry *src,
		     struct inode *to, struct dentry *dst, unsigned int flags)
{
	struct pilot_node *parent = dir->i_private;
	struct pilot_node *old = d_inode(src)->i_private;
	struct pilot_node *next;
	struct dentry *from, *target;
	int err;

	if (dir != to)
		return -EXDEV;
	if ((flags & ~RENAME_NOREPLACE) || !d_is_reg(src) ||
	    (d_is_positive(dst) && !d_is_reg(dst)))
		return -EOPNOTSUPP;
	next = pilot_alloc_node(parent, dst->d_name.name);
	if (IS_ERR(next))
		return PTR_ERR(next);
	err = pilot_authorize(dir->i_sb, old->name, PILOT_WRITE);
	if (!err)
		err = pilot_authorize(dir->i_sb, next->name, PILOT_WRITE);
	if (err)
		goto out;
	if (pilot_current_path(d_inode(src)) ||
	    (d_inode(dst) && pilot_current_path(d_inode(dst)))) {
		err = -EACCES;
		goto out;
	}
	err = lock_parent(dir);
	if (err)
		goto out;
	from = locked_child(parent, src);
	if (IS_ERR(from)) {
		err = PTR_ERR(from);
		goto unlock;
	}
	target = locked_child(parent, dst);
	if (IS_ERR(target)) {
		err = PTR_ERR(target);
		goto put_from;
	}
	err = -EACCES;
	if (pilot_both_allowed(dir->i_sb, old->name, next->name, PILOT_WRITE))
		err = security_path_rename(&parent->lower, from, &parent->lower, target, flags);
	if (!err) {
		struct renamedata rd = {
			.old_mnt_idmap = &nop_mnt_idmap, .new_mnt_idmap = &nop_mnt_idmap,
			.old_dir = d_inode(parent->lower.dentry), .old_dentry = from,
			.new_dir = d_inode(parent->lower.dentry), .new_dentry = target,
			.flags = flags,
		};

		err = vfs_rename(&rd);
		if (!err) {
			WRITE_ONCE(old->retired, true);
			if (d_inode(dst))
				clear_nlink(d_inode(dst));
		}
	}
	/* A lower rename back must never revive the moved wrapper. The
	 * destination will be wrapped with its own key on the next lookup.
	 */
	dput(target);
put_from:
	dput(from);
unlock:
	unlock_parent(parent);
out:
	kfree(next);
	return err;
}

const struct inode_operations pilot_edit_dirs = {
	.permission = pilot_permission, .getattr = pilot_attributes,
	.lookup = pilot_lookup, .atomic_open = edit_open, .unlink = remove_file,
	.setattr = pilot_no_change,
	.rename = move_file,
};
