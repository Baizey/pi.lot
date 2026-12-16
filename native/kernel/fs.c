// SPDX-License-Identifier: GPL-2.0-only
/* Experimental read-only subtree. No write, link, mmap or splice operations. */
#include <linux/file.h>
#include <linux/fs.h>
#include <linux/fs_stack.h>
#include <linux/fs_struct.h>
#include <linux/magic.h>
#include <linux/module.h>
#include <linux/mount.h>
#include <linux/namei.h>
#include <linux/pagemap.h>
#include <linux/slab.h>
#include <linux/uio.h>

#include "fs.h"
#include "control.h"

struct pilot_source {
	const char *name;
	const char *options;
};

struct pilot_node {
	struct path lower;
	char name[];
};

static const struct file_operations directory_ops, regular_ops;
static const struct inode_operations directory_inode_ops, regular_inode_ops;

/* An absolute name is also a policy key. Never normalize a supplied key. */
static bool canonical_source(const char *name)
{
	size_t len;

	if (!name || name[0] != '/')
		return false;
	len = strnlen(name, PATH_MAX);
	return len > 1 && len < PATH_MAX && name[len - 1] != '/' &&
		!strstr(name, "//") && !strstr(name, "/./") && !strstr(name, "/../") &&
		strcmp(name + len - 2, "/.") && (len < 3 || strcmp(name + len - 3, "/.."));
}

/* The worker can have a different root which contains this very filesystem.
 * Anchor name resolution at the original root and use the caller's credentials.
 */
static int lower_lookup(const struct pilot_mount *mount, const char *name,
			struct path *result)
{
	return vfs_path_lookup(mount->root.dentry, mount->root.mnt, name + 1,
			       LOOKUP_NO_XDEV | LOOKUP_NO_SYMLINKS, result);
}

static bool supported(const struct pilot_mount *mount, const struct path *path)
{
	struct inode *inode = d_inode(path->dentry);

	return path->mnt == mount->source.mnt && path_is_under(path, &mount->source) &&
		!IS_ENCRYPTED(inode) && (S_ISDIR(inode->i_mode) ||
			(S_ISREG(inode->i_mode) && inode->i_nlink == 1));
}

/* The pinned path prevents reuse of the old inode. Recheck after any policy
 * wait, including on retained handles. This is not atomic with the lower I/O.
 */
static int current_path(const struct inode *inode)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;
	struct path p;
	int err = lower_lookup(mount, node->name, &p);

	if (err)
		return err;
	err = path_equal(&p, &node->lower) && supported(mount, &p) ? 0 : -ESTALE;
	path_put(&p);
	return err;
}

static int revalidate(struct dentry *entry, unsigned int flags)
{
	if (flags & LOOKUP_RCU)
		return -ECHILD;
	return d_really_is_positive(entry) && !current_path(d_inode(entry));
}

static const struct dentry_operations cache_ops = { .d_revalidate = revalidate };

static struct inode *wrap(struct super_block *sb, const struct pilot_node *parent,
			  const char *name)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct inode *inode, *backing;
	struct pilot_node *node;
	size_t len = strlen(name);
	int err;

	if (parent)
		len += strlen(parent->name) + 1;
	if (len >= PATH_MAX)
		return ERR_PTR(-ENAMETOOLONG);
	node = kmalloc(struct_size(node, name, len + 1), GFP_KERNEL);
	if (!node)
		return ERR_PTR(-ENOMEM);
	if (parent) {
		struct dentry *actual;
		bool matches;

		snprintf(node->name, len + 1, "%s/%s", parent->name, name);
		err = lower_lookup(mount, node->name, &node->lower);
		if (err)
			goto discard;
		actual = dget_parent(node->lower.dentry);
		matches = actual == parent->lower.dentry;
		dput(actual);
		err = -ESTALE;
		if (!matches)
			goto release;
	} else {
		memcpy(node->name, name, len + 1);
		node->lower = mount->source;
		path_get(&node->lower);
	}
	err = -EACCES;
	if (!supported(mount, &node->lower))
		goto release;

	backing = d_inode(node->lower.dentry);
	inode = new_inode(sb);
	err = -ENOMEM;
	if (!inode)
		goto release;
	inode->i_private = node;
	inode->i_ino = backing->i_ino;
	fsstack_copy_attr_all(inode, backing);
	fsstack_copy_inode_size(inode, backing);
	if (S_ISDIR(backing->i_mode)) {
		inode->i_op = &directory_inode_ops;
		inode->i_fop = &directory_ops;
	} else {
		inode->i_op = &regular_inode_ops;
		inode->i_fop = &regular_ops;
	}
	return inode;
release:
	path_put(&node->lower);
discard:
	kfree(node);
	return ERR_PTR(err);
}

static struct dentry *lookup(struct inode *parent, struct dentry *entry, unsigned int flags)
{
	struct inode *inode = wrap(parent->i_sb, parent->i_private, entry->d_name.name);

	if (IS_ERR(inode))
		return ERR_CAST(inode);
	d_add(entry, inode);
	return NULL;
}

static int attributes(struct mnt_idmap *idmap, const struct path *path, struct kstat *st,
		      u32 mask, unsigned int flags)
{
	struct inode *inode = d_inode(path->dentry);
	struct pilot_node *node = inode->i_private;
	int err = current_path(inode);

	/* Never forward AT_GETATTR_NOSEC. The lower path needs its own check. */
	if (!err)
		err = vfs_getattr(&node->lower, st, mask, flags & AT_STATX_SYNC_TYPE);
	if (!err)
		st->dev = inode->i_sb->s_dev;
	return err;
}

static int no_change(struct mnt_idmap *map, struct dentry *d, struct iattr *attrs)
{
	return -EROFS;
}

static const struct inode_operations directory_inode_ops = {
	.lookup = lookup, .getattr = attributes, .setattr = no_change,
};

static const struct inode_operations regular_inode_ops = {
	.getattr = attributes, .setattr = no_change,
};

static int permit(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;
	int err = pilot_authorize(inode->i_sb, node->name);

	return err ? err : current_path(inode);
}

static int pilot_open(struct inode *inode, struct file *file)
{
	struct pilot_node *node = inode->i_private;
	struct file *lower;
	int err;

	if ((file->f_mode & (FMODE_WRITE | FMODE_EXEC)) ||
	    (file->f_flags & (O_TRUNC | O_CREAT | O_DIRECT)))
		return -EROFS;
	err = permit(inode);
	if (err)
		return err;
	/* Upper mode bits can be stale and do not capture lower ACLs. */
	err = path_permission(&node->lower, MAY_READ);
	if (err)
		return err;
	lower = dentry_open(&node->lower, O_RDONLY | O_NONBLOCK, current_cred());
	if (IS_ERR(lower))
		return PTR_ERR(lower);
	file->private_data = lower;
	return 0;
}

static int pilot_release(struct inode *inode, struct file *file)
{
	fput(file->private_data);
	return 0;
}

static ssize_t pilot_read(struct kiocb *io, struct iov_iter *dst)
{
	struct file *file = io->ki_filp;
	int err;

	if (!is_sync_kiocb(io) || (io->ki_flags & IOCB_NOWAIT))
		return -EOPNOTSUPP;
	err = permit(file_inode(file));
	return err ? err : vfs_iter_read(file->private_data, dst, &io->ki_pos, 0);
}

static const struct file_operations regular_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read_iter = pilot_read, .llseek = generic_file_llseek,
};

static int list(struct file *file, struct dir_context *ctx)
{
	struct file *lower = file->private_data;
	int err = permit(file_inode(file));

	if (err)
		return err;
	lower->f_pos = ctx->pos;
	return iterate_dir(lower, ctx);
}

static loff_t dir_seek(struct file *file, loff_t off, int whence)
{
	loff_t result = vfs_llseek(file->private_data, off, whence);

	if (result >= 0)
		file->f_pos = result;
	return result;
}

static const struct file_operations directory_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read = generic_read_dir, .iterate_shared = list, .llseek = dir_seek,
};

static void evict(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;

	truncate_inode_pages_final(&inode->i_data);
	clear_inode(inode);
	if (node) {
		path_put(&node->lower);
		kfree(node);
	}
}

static int no_remount(struct super_block *sb, int *flags, char *data)
{
	return -EROFS;
}

static const struct super_operations super_ops = {
	.statfs = simple_statfs, .drop_inode = generic_delete_inode, .evict_inode = evict,
	.remount_fs = no_remount,
};

static int fill(struct super_block *sb, void *data, int silent)
{
	const struct pilot_source *source = data;
	struct pilot_mount *mount;
	struct inode *root;
	struct super_block *backing;
	struct path lower;
	int err;

	mount = kzalloc(sizeof(*mount), GFP_KERNEL);
	if (!mount)
		return -ENOMEM;
	sb->s_fs_info = mount;
	sb->s_flags |= SB_RDONLY;
	sb->s_iflags |= SB_I_NOEXEC | SB_I_NODEV | SB_I_NOIDMAP;
	sb->s_magic = 0x50494c54;
	sb->s_maxbytes = MAX_LFS_FILESIZE;
	sb->s_op = &super_ops;
	sb->s_d_op = &cache_ops;
	sb->s_stack_depth = 1;

	get_fs_root(current->fs, &mount->root);
	backing = mount->root.dentry->d_sb;
	if (mount->root.dentry != backing->s_root || backing->s_magic != EXT4_SUPER_MAGIC ||
	    backing->s_stack_depth || sb_has_encoding(backing) ||
	    mnt_idmap(mount->root.mnt) != &nop_mnt_idmap)
		return -EXDEV;
	err = lower_lookup(mount, source->name, &lower);
	if (err)
		return err;
	mount->source = lower;
	if (!d_is_dir(mount->source.dentry))
		return -ENOTDIR;
	root = wrap(sb, NULL, source->name);
	if (IS_ERR(root))
		return PTR_ERR(root);
	sb->s_root = d_make_root(root);
	if (!sb->s_root)
		return -ENOMEM;
	return pilot_attach(sb, source->options);
}

/* Also called by mount_nodev when fill fails partway through setup. */
static void unmount(struct super_block *sb)
{
	struct pilot_mount *mount = sb->s_fs_info;

	if (mount && mount->control)
		pilot_detach(sb);
	kill_anon_super(sb);
	if (!mount)
		return;
	if (mount->source.dentry)
		path_put(&mount->source);
	path_put(&mount->root);
	sb->s_fs_info = NULL;
	kfree(mount);
}

static struct dentry *pilot_mount_tree(struct file_system_type *type, int flags,
				       const char *source, void *data)
{
	struct pilot_source params = { .name = source, .options = data };

	if (!(flags & SB_RDONLY) || !capable(CAP_SYS_ADMIN))
		return ERR_PTR(-EPERM);
	if (!canonical_source(source) || !data)
		return ERR_PTR(-EINVAL);
	return mount_nodev(type, flags, &params, fill);
}

static struct file_system_type pilot_fs = {
	.owner = THIS_MODULE, .name = "pilot_ro",
	.mount = pilot_mount_tree, .kill_sb = unmount,
};

static int __init start(void)
{
	int err = pilot_control_start();

	if (err)
		return err;
	err = register_filesystem(&pilot_fs);
	if (err)
		pilot_control_stop();
	return err;
}

static void __exit stop(void)
{
	unregister_filesystem(&pilot_fs);
	pilot_control_stop();
}

module_init(start);
module_exit(stop);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Experimental pi.lot read-only filesystem");
