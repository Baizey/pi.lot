// SPDX-License-Identifier: GPL-2.0-only
/* Regular files and directories forward only user.*. */
#include <linux/limits.h>
#include <linux/mount.h>
#include <linux/xattr.h>

#include "fs.h"
#include "control.h"

/* The VFS can call us with the upper inode locked. Never wait for a
 * userspace decision or take a lower inode lock around a VFS operation.
 */
static int permit_xattr(struct inode *inode, enum pilot_access access)
{
	struct pilot_node *node = inode->i_private;

	if (!S_ISREG(inode->i_mode) && !S_ISDIR(inode->i_mode))
		return -EOPNOTSUPP;
	if (!pilot_allowed(inode->i_sb, node->name, access))
		return -EACCES;
	if (access == PILOT_WRITE)
		return pilot_recheck_metadata_write(inode);
	if (pilot_current_path(inode) || IS_DEADDIR(d_inode(node->lower.dentry)))
		return -EACCES;
	return path_permission(&node->lower, MAY_READ);
}

static int get_user_xattr(const struct xattr_handler *handler, struct dentry *entry,
			  struct inode *inode, const char *name, void *buffer, size_t size)
{
	struct pilot_node *node = inode->i_private;
	int err = permit_xattr(inode, PILOT_READ);

	if (err)
		return err;
	return vfs_getxattr(&nop_mnt_idmap, node->lower.dentry,
			    xattr_full_name(handler, name), buffer, size);
}

static int set_user_xattr(const struct xattr_handler *handler, struct mnt_idmap *idmap,
			  struct dentry *entry, struct inode *inode, const char *name,
			  const void *value, size_t size, int flags)
{
	struct pilot_node *node = inode->i_private;
	int err;

	if (!S_ISREG(inode->i_mode) && !S_ISDIR(inode->i_mode))
		return -EOPNOTSUPP;
	if (!pilot_allowed(inode->i_sb, node->name, PILOT_WRITE))
		return -EACCES;
	err = mnt_want_write(node->lower.mnt);
	if (err)
		return err;
	/* A frozen lower filesystem can make the write hold wait. */
	err = permit_xattr(inode, PILOT_WRITE);
	if (err)
		goto drop;
	name = xattr_full_name(handler, name);
	/* Use the public VFS operations with the caller's credentials so the
	 * lower sticky-directory owner check also runs for removals. Only a
	 * removal has a NULL value, even when setting a zero-length attribute.
	 */
	if (value)
		err = vfs_setxattr(&nop_mnt_idmap, node->lower.dentry, name, value, size, flags);
	else
		err = vfs_removexattr(&nop_mnt_idmap, node->lower.dentry, name);
drop:
	mnt_drop_write(node->lower.mnt);
	return err;
}

static const struct xattr_handler user_handler = {
	.prefix = XATTR_USER_PREFIX,
	.get = get_user_xattr,
	.set = set_user_xattr,
};

const struct xattr_handler * const pilot_xattr_handlers[] = { &user_handler, NULL };

static const struct xattr_handler read_handler = {
	.prefix = XATTR_USER_PREFIX,
	.get = get_user_xattr,
};

const struct xattr_handler * const pilot_ro_xattr_handlers[] = { &read_handler, NULL };

/* Filter even size probes. Never place a lower ACL, label or trusted name
 * in the caller's buffer, including on an error path.
 */
ssize_t pilot_listxattr(struct dentry *entry, char *buffer, size_t size)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *node = inode->i_private;
	char *names;
	size_t off = 0, out = 0, capacity;
	ssize_t ret = permit_xattr(inode, PILOT_READ);

	if (ret)
		return ret;
	ret = vfs_listxattr(node->lower.dentry, NULL, 0);
	if (ret <= 0)
		return ret;
	if (ret > XATTR_LIST_MAX)
		return -E2BIG;
	capacity = ret;
	names = kvmalloc(capacity, GFP_KERNEL_ACCOUNT);
	if (!names)
		return -ENOMEM;
	ret = permit_xattr(inode, PILOT_READ);
	if (ret)
		goto done;
	ret = vfs_listxattr(node->lower.dentry, names, capacity);
	if (ret < 0)
		goto done;
	if (ret > capacity) {
		ret = -ERANGE;
		goto done;
	}
	while (off < ret) {
		const char *name = names + off;
		size_t len = strnlen(name, ret - off);

		if (!len || len == ret - off) {
			ret = -EIO;
			goto done;
		}
		off += len + 1;
		if (len <= XATTR_USER_PREFIX_LEN ||
		    memcmp(name, XATTR_USER_PREFIX, XATTR_USER_PREFIX_LEN))
			continue;
		if (buffer) {
			if (len + 1 > size - out) {
				ret = -ERANGE;
				goto done;
			}
			memcpy(buffer + out, name, len + 1);
		}
		out += len + 1;
	}
	ret = out;
done:
	kvfree(names);
	return ret;
}
