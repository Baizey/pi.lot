/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_RO_FS_H
#define PILOT_RO_FS_H

#include <linux/path.h>
#include <linux/fs.h>
#include <linux/refcount.h>

struct pilot_mount {
	struct pilot_control *control;
	struct path root;
	struct path source;
	bool runtime;
};

struct pilot_node {
	struct pilot_node *parent;
	refcount_t refs;
	bool retired;
	/* Only directories supply a prefix for child policy keys. */
	union {
		u16 name_len;
		umode_t creator_mode;
	};
	struct path lower;
	u64 version;
	char name[];
};

/* FMODE_CREATED belongs to the original open description. A chmod on a
 * normally writable create must never turn it into a read-only create.
 */
static inline bool pilot_initial_writer(struct file *file)
{
	struct pilot_node *node = file_inode(file)->i_private;

	return (file->f_mode & FMODE_CREATED) && (file->f_mode & FMODE_WRITE) &&
		S_ISREG(file_inode(file)->i_mode) && node->creator_mode;
}

int pilot_statfs(struct dentry *entry, struct kstatfs *st);
bool pilot_retired(const struct pilot_node *node);
int pilot_current_path(const struct inode *inode);
struct pilot_node *pilot_alloc_node(struct pilot_node *parent, const char *name);
void pilot_init_inode(struct inode *inode, struct pilot_node *node);
extern const struct inode_operations pilot_edit_dirs;
extern const struct inode_operations pilot_edit_files;
extern const struct file_operations pilot_edit_ops;
extern const struct xattr_handler * const pilot_xattr_handlers[];
extern const struct xattr_handler * const pilot_ro_xattr_handlers[];
ssize_t pilot_listxattr(struct dentry *entry, char *buffer, size_t size);
int pilot_sync_file(struct file *file, loff_t start, loff_t end, int datasync);
int pilot_recheck_write(struct inode *inode);
int pilot_recheck_metadata_write(struct inode *inode);
int pilot_open(struct inode *inode, struct file *file);
int pilot_release(struct inode *inode, struct file *file);
ssize_t pilot_read(struct kiocb *io, struct iov_iter *dst);
loff_t pilot_seek(struct file *file, loff_t off, int whence);
int pilot_mmap(struct file *file, struct vm_area_struct *vma);
int pilot_permission(struct mnt_idmap *idmap, struct inode *inode, int mask);
int pilot_attributes(struct mnt_idmap *idmap, const struct path *path, struct kstat *st,
		     u32 mask, unsigned int flags);
struct dentry *pilot_lookup(struct inode *parent, struct dentry *entry, unsigned int flags);
int pilot_no_change(struct mnt_idmap *idmap, struct dentry *entry, struct iattr *attrs);
int pilot_permit_file(struct file *file);
int pilot_permit_write(struct inode *inode, struct file *file);
#endif
