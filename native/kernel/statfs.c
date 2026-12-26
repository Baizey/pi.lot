// SPDX-License-Identifier: GPL-2.0-only
#include <linux/fs.h>
#include <linux/statfs.h>

#include "fs.h"

int pilot_statfs(struct dentry *entry, struct kstatfs *st)
{
	struct inode *inode = d_inode(entry);
	struct pilot_node *node = inode->i_private;
	struct kstatfs lower;
	int err = pilot_current_path(inode);

	/* Like getattr, this is a metadata query with no policy wait. Use the
	 * queried path so the lower VFS can apply its security and quota checks.
	 */
	if (err)
		return err;
	err = vfs_statfs(&node->lower, &lower);
	if (err)
		return err;

	/* Keep the upper type and fsid. The outer VFS supplies mount flags. */
	err = simple_statfs(entry, st);
	if (err)
		return err;
	st->f_bsize = lower.f_bsize;
	st->f_frsize = lower.f_frsize;
	st->f_blocks = lower.f_blocks;
	st->f_bfree = lower.f_bfree;
	st->f_bavail = lower.f_bavail;
	st->f_files = lower.f_files;
	st->f_ffree = lower.f_ffree;
	st->f_namelen = lower.f_namelen;
	return 0;
}
