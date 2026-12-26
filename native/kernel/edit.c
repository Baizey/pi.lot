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
#include "operation.h"

static bool writable_metadata(struct inode *lower)
{
	return ((S_ISREG(lower->i_mode) && lower->i_nlink == 1) ||
		(S_ISDIR(lower->i_mode) && !IS_DEADDIR(lower))) &&
		!IS_IMMUTABLE(lower) && !IS_APPEND(lower) &&
		!(lower->i_mode & (S_ISUID | S_ISGID));
}

/* Do not return ESTALE for a changed target after a prompt. A namei retry
 * could otherwise apply the grant to the replacement at the same name.
 */
int pilot_recheck_metadata_write(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;
	struct inode *backing = d_inode(node->lower.dentry);

	if (pilot_current_path(inode) || !writable_metadata(backing))
		return -EACCES;
	return path_permission(&node->lower, MAY_WRITE);
}

int pilot_recheck_write(struct inode *inode)
{
	return S_ISREG(inode->i_mode) ? pilot_recheck_metadata_write(inode) : -EACCES;
}

int pilot_permit_write(struct inode *inode, struct file *file)
{
	struct pilot_node *node = inode->i_private;
	int err = pilot_authorize(inode->i_sb, node->name, PILOT_WRITE);

	if (err)
		return err;
	if (file && pilot_initial_writer(file)) {
		struct inode *backing = d_inode(node->lower.dentry);

		/* Like an exclusive open on the lower fs, only the creating
		 * handle can populate this read-only file. Recheck both grants,
		 * the precise mode, ownership and the pinned single-link inode.
		 */
		if (pilot_current_path(inode) || !writable_metadata(backing) ||
		    backing->i_mode != node->creator_mode ||
		    !uid_eq(backing->i_uid, current_fsuid()) ||
		    !pilot_read_write_allowed(inode->i_sb, node->name, NULL))
			return -EACCES;
		return path_permission(&node->lower, MAY_READ);
	}
	return pilot_recheck_write(inode);
}

/* Never propagate new timestamps into an existing upper mapping cache
 * without invalidating the old pages. Keep the ordinary write path cheap
 * for files that have never been mapped.
 */
static void changed(struct inode *inode, bool resized)
{
	struct pilot_node *node = inode->i_private;
	struct address_space *mapping = inode->i_mapping;

	filemap_invalidate_lock(mapping);
	fsstack_copy_inode_size(inode, d_inode(node->lower.dentry));
	/* Private copies beyond EOF may exist with no cached file pages.
	 * Ordinary writes must leave those private copies alone.
	 */
	if (resized && mapping_mapped(mapping))
		truncate_pagecache(inode, i_size_read(inode));
	if (mapping->nrpages)
		truncate_inode_pages(mapping, 0);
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
	ret = pilot_permit_write(inode, file);
	if (ret)
		return ret;
	/* The lower filesystem owns EOF. In particular do not emulate append
	 * with a seek followed by a write. Respect changes made with F_SETFL.
	 */
	flags = (__force rwf_t)(io->ki_flags & (IOCB_APPEND | IOCB_SYNC | IOCB_DSYNC));
	ret = vfs_iter_write(file->private_data, src, &io->ki_pos, flags);
	if (ret > 0)
		changed(inode, false);
	return ret;
}

int pilot_sync_file(struct file *file, loff_t start, loff_t end, int datasync)
{
	int err = pilot_permit_file(file);

	return err ? err : vfs_fsync_range(file->private_data, start, end, datasync);
}

/* A node can move while we wait for its lock. Check the absolute name
 * from the pinned ext4 root without walking back into a locked directory.
 */
static bool same_location(struct pilot_node *node)
{
	struct dentry *d = node->lower.dentry;
	char *buf, *name;
	bool matches;

	if (d_unlinked(d) || IS_DEADDIR(d_inode(d)) || pilot_retired(node))
		return false;
	buf = __getname();
	if (!buf)
		return false;
	name = dentry_path_raw(d, buf, PATH_MAX);
	matches = !IS_ERR(name) && !strcmp(name, node->name);
	__putname(buf);
	return matches;
}

static int set_times(struct inode *inode, const struct iattr *attr)
{
	struct pilot_node *node = inode->i_private;
	struct inode *lower = d_inode(node->lower.dentry);
	struct iattr times = {
		.ia_valid = attr->ia_valid,
		.ia_atime = attr->ia_atime,
		.ia_mtime = attr->ia_mtime,
	};
	int err;

	if (!(attr->ia_valid & (ATTR_ATIME | ATTR_MTIME)) ||
	    attr->ia_valid & ~(ATTR_ATIME | ATTR_MTIME | ATTR_CTIME | ATTR_TIMES_SET |
			       ATTR_ATIME_SET | ATTR_MTIME_SET))
		return -EOPNOTSUPP;
	err = pilot_authorize(inode->i_sb, node->name, PILOT_WRITE);
	if (err)
		return err;
	err = mnt_want_write(node->lower.mnt);
	if (err)
		return err;
	err = pilot_recheck_metadata_write(inode);
	if (err)
		goto drop;
	inode_lock(lower);
	if (!same_location(node) || !writable_metadata(lower) ||
	    !pilot_allowed(inode->i_sb, node->name, PILOT_WRITE))
		err = -EACCES;
	if (!err)
		err = notify_change(&nop_mnt_idmap, node->lower.dentry, &times, NULL);
	inode_unlock(lower);
drop:
	mnt_drop_write(node->lower.mnt);
	return err;
}

static int change_owner_mode(struct mnt_idmap *idmap, struct dentry *entry, struct iattr *attr)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *node = inode->i_private;
	unsigned int flags = attr->ia_valid;
	u32 operation, value;
	int err;

	if (!node->parent || idmap != &nop_mnt_idmap)
		return -EPERM;
	if (flags & ATTR_MODE) {
		if ((flags & ~(ATTR_MODE | ATTR_CTIME)) || (attr->ia_mode & 07000))
			return -EPERM;
		operation = PILOT_CHMOD;
		value = attr->ia_mode & 0777;
	} else {
		/* Preserve the kernel's ordinary chown processing, even when the
		 * IDs stay the same. Never transfer ownership through this broker.
		 */
		if ((flags & ~(ATTR_UID | ATTR_GID | ATTR_CTIME | ATTR_KILL_PRIV |
			       ATTR_KILL_SUID | ATTR_KILL_SGID)) ||
		    ((flags & ATTR_UID) && !uid_eq(attr->ia_uid, current_fsuid())) ||
		    ((flags & ATTR_GID) && !gid_eq(attr->ia_gid, current_fsgid())))
			return -EPERM;
		operation = PILOT_CHOWN;
		value = (flags & ATTR_UID ? PILOT_SET_UID : 0) |
			(flags & ATTR_GID ? PILOT_SET_GID : 0);
	}
	err = setattr_prepare(idmap, entry, attr);
	if (err)
		return err;
	err = pilot_authorize(inode->i_sb, node->name, PILOT_WRITE);
	if (err)
		return err;
	err = pilot_dispatch(inode, operation, value);
	/* Leave the upper cache version and timestamps alone. A concurrent
	 * same-size lower write must still be noticed on the next page fault.
	 */
	if (!err)
		inode->i_mode = d_inode(node->lower.dentry)->i_mode;
	return err;
}

static int edit_attrs(struct mnt_idmap *idmap, struct dentry *entry, struct iattr *attr)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *node = inode->i_private;
	int err;

	if (attr->ia_valid & (ATTR_MODE | ATTR_UID | ATTR_GID))
		return change_owner_mode(idmap, entry, attr);
	if (!(attr->ia_valid & ATTR_SIZE))
		return set_times(inode, attr);
	/* Never pass upper file pointers or privilege flags to the lower fs. */
	if (attr->ia_valid & ~(ATTR_SIZE | ATTR_OPEN | ATTR_FILE | ATTR_MTIME |
			       ATTR_CTIME | ATTR_KILL_SUID | ATTR_KILL_SGID |
			       ATTR_KILL_PRIV | ATTR_FORCE))
		return -EOPNOTSUPP;
	err = pilot_permit_write(inode, NULL);
	if (!err)
		err = vfs_truncate(&node->lower, attr->ia_size);
	if (!err)
		changed(inode, true);
	return err;
}

const struct file_operations pilot_edit_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read_iter = pilot_read, .llseek = pilot_seek, .mmap = pilot_mmap,
	.splice_read = copy_splice_read, .splice_write = iter_file_splice_write,
	.write_iter = write_iter, .fsync = pilot_sync_file,
};

const struct inode_operations pilot_edit_files = {
	.getattr = pilot_attributes, .setattr = edit_attrs, .permission = pilot_permission,
	.listxattr = pilot_listxattr,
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
	    (lower != node->lower.dentry || pilot_retired(node) ||
	     (S_ISDIR(inode->i_mode) ? !d_is_dir(lower) :
	      (!d_is_reg(lower) || d_inode(lower)->i_nlink != 1))) :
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
	if (err)
		return err;
	inode_lock_nested(d_inode(parent->lower.dentry), I_MUTEX_PARENT);
	if (same_location(parent))
		return 0;
	inode_unlock(d_inode(parent->lower.dentry));
	mnt_drop_write(parent->lower.mnt);
	return -EACCES;
}

static void unlock_parent(struct pilot_node *parent)
{
	inode_unlock(d_inode(parent->lower.dentry));
	mnt_drop_write(parent->lower.mnt);
}

enum create_access { CREATE_WRITE, CREATE_BOTH, CREATE_READONLY_OBJECT };

/* Preallocate both pieces of the upper inode before changing the lower
 * directory. After creation attach that precise lower dentry.
 */
static int create_node(struct inode *dir, struct dentry *entry, umode_t mode,
		       enum create_access access)
{
	struct pilot_node *parent = dir->i_private;
	struct pilot_node *node = pilot_alloc_node(parent, entry->d_name.name);
	struct dentry *lower;
	struct inode *inode;
	bool directory = S_ISDIR(mode);
	bool need_read = access != CREATE_WRITE;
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
	if (need_read ? !pilot_read_write_allowed(dir->i_sb, node->name, NULL) :
	    !pilot_allowed(dir->i_sb, node->name, PILOT_WRITE))
		goto release;
	if (directory) {
		mode &= 01777;
		err = security_path_mkdir(&parent->lower, lower, mode);
		if (!err)
			err = vfs_mkdir(&nop_mnt_idmap, d_inode(parent->lower.dentry),
					lower, mode);
		if (!err)
			set_nlink(dir, d_inode(parent->lower.dentry)->i_nlink);
	} else {
		mode = S_IFREG | (mode & 0777);
		err = security_path_mknod(&parent->lower, lower, mode, 0);
		if (!err)
			err = vfs_create(&nop_mnt_idmap, d_inode(parent->lower.dentry),
					 lower, mode, true);
	}
	if (!err) {
		node->lower = (struct path){ .mnt = parent->lower.mnt, .dentry = lower };
		path_get(&node->lower);
		pilot_init_inode(inode, node);
		if (access == CREATE_READONLY_OBJECT)
			node->creator_mode = mode;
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
		enum create_access create = access == O_RDONLY ? CREATE_BOTH : CREATE_WRITE;

		/* Git creates loose objects exclusively with O_RDWR and 0444.
		 * Never temporarily make the backing file writable. Reject other
		 * incompatible opens before changing the lower directory.
		 */
		if (original & O_DIRECT || access == O_ACCMODE ||
		    (access == O_RDONLY && (original & O_TRUNC)) ||
		    (access != O_WRONLY && !(mode & S_IRUSR)))
			return -EACCES;
		if (access != O_RDONLY && !(mode & S_IWUSR)) {
			if (access != O_RDWR || !(original & O_EXCL) ||
			    (original & (O_TRUNC | O_APPEND)) || (mode & 07333))
				return -EACCES;
			create = CREATE_READONLY_OBJECT;
		}
		err = create_node(dir, entry, S_IFREG | (mode & 0777), create);
		if (err)
			return err;
		file->f_mode |= FMODE_CREATED;
	}
	return finish_no_open(file, NULL);
}

static int make_dir(struct mnt_idmap *map, struct inode *dir, struct dentry *entry, umode_t mode)
{
	return create_node(dir, entry, S_IFDIR | (mode & 01777), CREATE_WRITE);
}

/* Linux dispatches mknod(S_IFREG) through .create. Unlike atomic_open this
 * callback has no access flags, so require both grants and owner access.
 * Leave .mknod unset. No special file can enter the view through this path.
 */
static int make_regular(struct mnt_idmap *map, struct inode *dir, struct dentry *entry,
			umode_t mode, bool excl)
{
	if (!S_ISREG(mode) || (mode & 07000) || (mode & 0600) != 0600)
		return -EACCES;
	return create_node(dir, entry, mode, CREATE_BOTH);
}

static int remove_dir(struct inode *dir, struct dentry *entry)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *parent = dir->i_private, *node = inode->i_private;
	int err;

	if (node->parent != parent || !d_is_dir(entry))
		return -EACCES;
	err = pilot_authorize(dir->i_sb, node->name, PILOT_WRITE);
	if (err)
		return err;
	/* A replacement parent can contain the very same child inode. Never
	 * return ESTALE here, as namei could retry against a replacement.
	 */
	if (pilot_current_path(dir) || path_permission(&parent->lower, MAY_WRITE | MAY_EXEC))
		return -EACCES;
	err = pilot_dispatch(inode, PILOT_RMDIR, 0);
	if (!err) {
		WRITE_ONCE(node->retired, true);
		clear_nlink(inode);
		set_nlink(dir, d_inode(parent->lower.dentry)->i_nlink);
	}
	return err;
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
	err = pilot_begin_name_change();
	if (err)
		return err;
	err = lock_parent(dir);
	if (err)
		goto out;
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
out:
	pilot_end_name_change();
	return err;
}

static int move_node(struct mnt_idmap *map, struct inode *dir, struct dentry *src,
		     struct inode *to, struct dentry *dst, unsigned int flags)
{
	struct pilot_node *parent = dir->i_private;
	struct pilot_node *dest = to->i_private;
	struct pilot_node *old = d_inode(src)->i_private;
	struct pilot_node *next;
	struct dentry *from, *target, *trap;
	bool directory = d_is_dir(src);
	int err;

	if (parent->lower.mnt != dest->lower.mnt)
		return -EXDEV;
	if ((flags & ~RENAME_NOREPLACE) || (!directory && !d_is_reg(src)) ||
	    (d_is_positive(dst) && (directory ? !d_is_dir(dst) : !d_is_reg(dst))))
		return -EOPNOTSUPP;
	next = pilot_alloc_node(dest, dst->d_name.name);
	if (IS_ERR(next))
		return PTR_ERR(next);
	err = pilot_authorize(dir->i_sb, old->name, PILOT_WRITE);
	/* A move can expose the source bytes under a readable name. */
	if (!err)
		err = pilot_authorize(dir->i_sb, old->name, PILOT_READ);
	if (!err)
		err = pilot_authorize(dir->i_sb, next->name, PILOT_WRITE);
	if (!err && directory)
		err = pilot_authorize(dir->i_sb, next->name, PILOT_READ);
	if (err)
		goto out;
	if (pilot_current_path(dir) || (dir != to && pilot_current_path(to)) ||
	    pilot_current_path(d_inode(src)) ||
	    (d_inode(dst) && pilot_current_path(d_inode(dst)))) {
		err = -EACCES;
		goto out;
	}
	err = pilot_begin_name_change();
	if (err)
		goto out;
	err = mnt_want_write(parent->lower.mnt);
	if (err)
		goto release_names;
	trap = lock_rename(dest->lower.dentry, parent->lower.dentry);
	if (IS_ERR(trap)) {
		err = PTR_ERR(trap);
		goto drop;
	}
	err = -EACCES;
	if (!same_location(parent) || (dir != to && !same_location(dest)))
		goto unlock;
	from = locked_child(parent, src);
	if (IS_ERR(from)) {
		err = PTR_ERR(from);
		goto unlock;
	}
	target = locked_child(dest, dst);
	if (IS_ERR(target)) {
		err = PTR_ERR(target);
		goto put_from;
	}
	err = -EACCES;
	if (trap != from && trap != target &&
	    !((flags & RENAME_NOREPLACE) && d_really_is_positive(target)) &&
	    !path_permission(&old->lower, directory ? MAY_READ | MAY_EXEC : MAY_READ) &&
	    (directory ? pilot_tree_move_allowed(dir->i_sb, old->name, next->name) :
			 pilot_read_write_allowed(dir->i_sb, old->name, next->name)))
		err = security_path_rename(&parent->lower, from, &dest->lower, target, flags);
	if (!err) {
		struct renamedata rd = {
			.old_mnt_idmap = &nop_mnt_idmap, .new_mnt_idmap = &nop_mnt_idmap,
			.old_dir = d_inode(parent->lower.dentry), .old_dentry = from,
			.new_dir = d_inode(dest->lower.dentry), .new_dentry = target,
			.flags = flags,
		};

		err = vfs_rename(&rd);
		if (!err) {
			WRITE_ONCE(old->retired, true);
			if (directory) {
				set_nlink(dir, rd.old_dir->i_nlink);
				if (dir != to)
					set_nlink(to, rd.new_dir->i_nlink);
			}
			if (d_inode(dst)) {
				struct pilot_node *replaced = d_inode(dst)->i_private;

				WRITE_ONCE(replaced->retired, true);
				clear_nlink(d_inode(dst));
			}
		}
	}
	/* A lower rename back must never revive the moved wrapper. The
	 * destination will be wrapped with its own key on the next lookup.
	 */
	dput(target);
put_from:
	dput(from);
unlock:
	unlock_rename(dest->lower.dentry, parent->lower.dentry);
drop:
	mnt_drop_write(parent->lower.mnt);
release_names:
	pilot_end_name_change();
out:
	kfree(next);
	return err;
}

const struct inode_operations pilot_edit_dirs = {
	.permission = pilot_permission, .getattr = pilot_attributes,
	.lookup = pilot_lookup, .atomic_open = edit_open, .unlink = remove_file,
	.setattr = edit_attrs, .listxattr = pilot_listxattr,
	.mkdir = make_dir, .rmdir = remove_dir, .create = make_regular, .rename = move_node,
};
