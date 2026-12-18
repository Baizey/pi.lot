// SPDX-License-Identifier: GPL-2.0-only
/* Experimental stackable subtrees. Only pilot_edit accepts mutations. */
#include <linux/file.h>
#include <linux/fs.h>
#include <linux/fs_stack.h>
#include <linux/fs_struct.h>
#include <linux/iversion.h>
#include <linux/magic.h>
#include <linux/mm.h>
#include <linux/module.h>
#include <linux/mount.h>
#include <linux/namei.h>
#include <linux/pagemap.h>
#include <linux/slab.h>
#include <linux/security.h>
#include <linux/uio.h>

#include "fs.h"
#include "control.h"

struct pilot_source {
	const char *name;
	const char *options;
};

static const struct file_operations directory_ops, regular_ops;
static const struct inode_operations directory_inode_ops, regular_inode_ops, link_ops;
static struct file_system_type runtime_fs;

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

static bool supported(const struct pilot_mount *mount, const struct path *path, bool links)
{
	struct inode *inode = d_inode(path->dentry);

	/* A mutable checkout can change after the unprivileged compatibility
	 * walk. Never start following a newly installed link or accepting a
	 * different owner or an untrusted mode through a retained descriptor.
	 * The source's parent is controlled by the operator.
	 */
	if (!IS_ENABLED(PILOT_EXPERIMENT)) {
		kuid_t owner = d_inode(mount->source.dentry)->i_uid;

		if ((inode->i_mode & 07022) || S_ISLNK(inode->i_mode) ||
		    (!uid_eq(inode->i_uid, GLOBAL_ROOT_UID) && !uid_eq(inode->i_uid, owner)) ||
		    (uid_eq(owner, GLOBAL_ROOT_UID) && (inode->i_mode & S_IWUSR)))
			return false;
	}
	/* Only the fixed, root-maintained runtime may back code. Check again
	 * on retained descriptors and faults, not just at initial lookup.
	 */
	if (mount->runtime &&
	    (!uid_eq(inode->i_uid, GLOBAL_ROOT_UID) || (inode->i_mode & 07022) ||
	     S_ISLNK(inode->i_mode) || (path->mnt->mnt_flags & MNT_NOEXEC) ||
	     (inode->i_sb->s_iflags & SB_I_NOEXEC)))
		return false;
	return path->mnt == mount->source.mnt && path_is_under(path, &mount->source) &&
		!IS_ENCRYPTED(inode) && (S_ISDIR(inode->i_mode) ||
			((S_ISREG(inode->i_mode) || (links && S_ISLNK(inode->i_mode))) &&
			 inode->i_nlink == 1));
}

/* A moved directory retires every wrapper obtained through its old name.
 * The ancestry is immutable, even when the VFS moves the upper dentry.
 */
bool pilot_retired(const struct pilot_node *node)
{
	for (; node; node = node->parent)
		if (READ_ONCE(node->retired))
			return true;
	return false;
}

/* The pinned path prevents reuse of the old inode. Recheck after any policy
 * wait, including on retained handles. This is not atomic with the lower I/O.
 */
int pilot_current_path(const struct inode *inode)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;
	struct path p;
	int err;

	if (pilot_retired(node))
		return -ESTALE;
	err = lower_lookup(mount, node->name, &p);

	if (err)
		return err;
	err = path_equal(&p, &node->lower) && supported(mount, &p, sb_rdonly(inode->i_sb)) &&
		!pilot_retired(node) ? 0 : -ESTALE;
	path_put(&p);
	return err;
}

static int revalidate(struct dentry *entry, unsigned int flags)
{
	if (flags & LOOKUP_RCU)
		return -ECHILD;
	return d_really_is_positive(entry) && !pilot_current_path(d_inode(entry));
}

static const struct dentry_operations cache_ops = { .d_revalidate = revalidate };

struct pilot_node *pilot_alloc_node(struct pilot_node *parent, const char *name)
{
	size_t prefix = parent ? parent->name_len + 1 : 0;
	size_t component = strlen(name);
	size_t len = prefix + component;
	struct pilot_node *node;

	static_assert(PATH_MAX - 1 <= U16_MAX);
	if (len >= PATH_MAX)
		return ERR_PTR(-ENAMETOOLONG);
	node = kmalloc(struct_size(node, name, len + 1), GFP_KERNEL);
	if (!node)
		return ERR_PTR(-ENOMEM);
	node->version = 0;
	node->parent = parent;
	node->retired = false;
	/* The policy key is immutable, even when an edit retires this node. */
	node->name_len = len;
	if (parent) {
		memcpy(node->name, parent->name, parent->name_len);
		node->name[parent->name_len] = '/';
	}
	memcpy(node->name + prefix, name, component + 1);
	return node;
}

void pilot_init_inode(struct inode *inode, struct pilot_node *node)
{
	struct inode *backing = d_inode(node->lower.dentry);
	bool ro = sb_rdonly(inode->i_sb);

	/* Only an installed edit inode needs to retain its old ancestry. */
	if (ro)
		node->parent = NULL;
	else if (node->parent)
		refcount_inc(&node->parent->refs);
	refcount_set(&node->refs, 1);
	inode->i_private = node;
	inode->i_ino = backing->i_ino;
	fsstack_copy_attr_all(inode, backing);
	fsstack_copy_inode_size(inode, backing);
	if (S_ISLNK(backing->i_mode)) {
		inode->i_op = &link_ops;
	} else if (S_ISDIR(backing->i_mode)) {
		inode->i_op = ro ? &directory_inode_ops : &pilot_edit_dirs;
		inode->i_fop = &directory_ops;
	} else {
		/* Faults fill order-zero file-cache pages with kernel_read(). */
		node->creator_mode = 0;
		mapping_set_gfp_mask(inode->i_mapping, GFP_USER);
		inode->i_op = ro ? &regular_inode_ops : &pilot_edit_files;
		inode->i_fop = ro ? &regular_ops : &pilot_edit_ops;
	}
}

static struct inode *wrap(struct super_block *sb, struct pilot_node *parent,
			  const char *name)
{
	struct pilot_mount *mount = sb->s_fs_info;
	struct pilot_node *node = pilot_alloc_node(parent, name);
	struct inode *inode;
	int err;

	if (IS_ERR(node))
		return ERR_CAST(node);
	if (!IS_ENABLED(PILOT_EXPERIMENT)) {
		const unsigned char *p = (const unsigned char *)name;

		for (; *p; ++p)
			if (*p < 32 || *p > 126) {
				err = -EACCES;
				goto discard;
			}
	}
	if (parent) {
		struct dentry *child;
		bool matches;

		err = -EACCES;
		if (pilot_retired(parent))
			goto discard;
		err = lower_lookup(mount, node->name, &node->lower);
		if (err)
			goto discard;
		/* Both paths are pinned. Compare d_parent under the child's
		 * d_lock without retaining a third reference after unlocking.
		 */
		child = node->lower.dentry;
		spin_lock(&child->d_lock);
		matches = child->d_parent == parent->lower.dentry;
		spin_unlock(&child->d_lock);
		err = -ESTALE;
		if (!matches)
			goto release;
	} else {
		node->lower = mount->source;
		path_get(&node->lower);
	}
	err = -EACCES;
	if (!supported(mount, &node->lower, sb_rdonly(sb)))
		goto release;

	inode = new_inode(sb);
	err = -ENOMEM;
	if (!inode)
		goto release;
	pilot_init_inode(inode, node);
	return inode;
release:
	path_put(&node->lower);
discard:
	kfree(node);
	return ERR_PTR(err);
}

struct dentry *pilot_lookup(struct inode *parent, struct dentry *entry, unsigned int flags)
{
	struct inode *inode = wrap(parent->i_sb, parent->i_private, entry->d_name.name);

	if (IS_ERR(inode)) {
		if (PTR_ERR(inode) != -ENOENT || sb_rdonly(parent->i_sb))
			return ERR_CAST(inode);
		inode = NULL; /* VFS needs a negative dentry for creation. */
	}
	d_add(entry, inode);
	return NULL;
}

int pilot_attributes(struct mnt_idmap *idmap, const struct path *path, struct kstat *st,
		      u32 mask, unsigned int flags)
{
	struct inode *inode = d_inode(path->dentry);
	struct pilot_node *node = inode->i_private;
	int err = pilot_current_path(inode);

	/* Never forward AT_GETATTR_NOSEC. The lower path needs its own check. */
	if (!err)
		err = vfs_getattr(&node->lower, st, mask, flags & AT_STATX_SYNC_TYPE);
	if (!err)
		st->dev = inode->i_sb->s_dev;
	return err;
}

int pilot_no_change(struct mnt_idmap *map, struct dentry *d, struct iattr *attrs)
{
	return -EROFS;
}

/* Mode bits copied when wrapping an inode may be stale and omit ACLs. Use
 * the current caller's credentials on the lower object for access and search.
 * The pinned lower path requires a ref-walk, not an RCU-only lookup.
 */
int pilot_permission(struct mnt_idmap *idmap, struct inode *inode, int mask)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node;
	int requested = mask & (MAY_READ | MAY_WRITE);

	if (mask & MAY_NOT_BLOCK)
		return -ECHILD;
	if ((mask & MAY_WRITE) && sb_rdonly(inode->i_sb))
		return -EROFS;
	node = inode->i_private;
	if ((mask & MAY_EXEC) && !S_ISDIR(inode->i_mode)) {
		if (!mount->runtime || !pilot_allowed(inode->i_sb, node->name, PILOT_READ) ||
		    pilot_current_path(inode))
			return -EACCES;
		mask |= MAY_READ;
	}
	if (pilot_retired(node) || ((mask & MAY_CHDIR) && pilot_current_path(inode)))
		return -EACCES;
	/* access(2) probes must not prompt or combine grants from different
	 * snapshots. Leave existence and directory search to the lower VFS.
	 * AT_EMPTY_PATH may refer to a retained descriptor after replacement.
	 */
	if ((mask & MAY_ACCESS) && requested) {
		if (pilot_current_path(inode))
			return -EACCES;
		if (requested == (MAY_READ | MAY_WRITE)) {
			if (!pilot_read_write_allowed(inode->i_sb, node->name, NULL))
				return -EACCES;
		} else if (!pilot_allowed(inode->i_sb, node->name,
					  requested == MAY_READ ? PILOT_READ : PILOT_WRITE)) {
			return -EACCES;
		}
	}
	return path_permission(&node->lower, mask);
}

/* Only pass a single canonical relative hop to the upper VFS. Resolve both
 * the literal target (without links) and the original link (with lower
 * traversal checks) and require the very same object. The upper VFS will
 * then walk the returned text and apply the target's own policy normally.
 */
static const char *read_link(struct dentry *entry, struct inode *inode,
			     struct delayed_call *done)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;
	DEFINE_DELAYED_CALL(release);
	struct path target, followed;
	const char *text;
	char *name, *copy;
	int err = -EACCES;

	if (!entry)
		return ERR_PTR(-ECHILD);
	if (!sb_rdonly(inode->i_sb) || !pilot_allowed(inode->i_sb, node->name, PILOT_READ) ||
	    pilot_current_path(inode))
		return ERR_PTR(-EACCES);
	text = vfs_get_link(node->lower.dentry, &release);
	if (IS_ERR(text))
		return text;
	if (!text || !*text || *text == '/')
		goto out;
	name = kasprintf(GFP_KERNEL, "%.*s%s",
			 (int)(strrchr(node->name, '/') + 1 - node->name), node->name, text);
	if (!name) {
		err = -ENOMEM;
		goto out;
	}
	if (!canonical_source(name) || !pilot_link_allowed(inode->i_sb, node->name, name) ||
	    lower_lookup(mount, name, &target))
		goto free_name;
	if (!supported(mount, &target, false) ||
	    path_permission(&target, d_is_dir(target.dentry) ? MAY_EXEC | MAY_READ : MAY_READ))
		goto put_target;
	if (vfs_path_lookup(mount->root.dentry, mount->root.mnt, node->name + 1,
			    LOOKUP_NO_XDEV | LOOKUP_NO_MAGICLINKS | LOOKUP_FOLLOW, &followed))
		goto put_target;
	if (path_equal(&followed, &target) && !pilot_current_path(inode) &&
	    pilot_link_allowed(inode->i_sb, node->name, name)) {
		copy = kstrdup(text, GFP_KERNEL);
		if (copy)
			set_delayed_call(done, kfree_link, copy);
		err = copy ? 0 : -ENOMEM;
	}
	path_put(&followed);
put_target:
	path_put(&target);
free_name:
	kfree(name);
out:
	do_delayed_call(&release);
	return err ? ERR_PTR(err) : copy;
}

static const struct inode_operations link_ops = {
	.get_link = read_link, .getattr = pilot_attributes, .setattr = pilot_no_change,
	.permission = pilot_permission,
};

static const struct inode_operations directory_inode_ops = {
	.lookup = pilot_lookup, .getattr = pilot_attributes, .setattr = pilot_no_change,
	.permission = pilot_permission, .listxattr = pilot_listxattr,
};

static const struct inode_operations regular_inode_ops = {
	.getattr = pilot_attributes, .setattr = pilot_no_change,
	.permission = pilot_permission, .listxattr = pilot_listxattr,
};

static int recheck_read(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;
	int err = pilot_current_path(inode);

	return err ? err : path_permission(&node->lower, MAY_READ);
}

static int permit(struct inode *inode)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;
	int err;

	/* The loader must never wait for an interactive approval. */
	if (mount->runtime)
		return pilot_allowed(inode->i_sb, node->name, PILOT_READ) ? recheck_read(inode) : -EACCES;
	err = pilot_authorize(inode->i_sb, node->name, PILOT_READ);
	return err ? err : recheck_read(inode);
}

int pilot_permit_file(struct file *file)
{
	struct inode *inode = file_inode(file);

	return file->f_mode & FMODE_WRITE ? pilot_permit_write(inode, file) : permit(inode);
}

int pilot_open(struct inode *inode, struct file *file)
{
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;
	struct file *lower;
	bool writing = file->f_mode & FMODE_WRITE;
	int mask = ACC_MODE(file->f_flags);
	int err;

	if (file->f_mode & FMODE_EXEC) {
		if (!mount->runtime || !S_ISREG(inode->i_mode) || writing)
			return -EACCES;
		mask |= MAY_EXEC | MAY_READ;
	}
	if (sb_rdonly(inode->i_sb) && (writing || (file->f_flags & (O_TRUNC | O_CREAT))))
		return -EROFS;
	if (!writing && (file->f_flags & O_TRUNC))
		return -EACCES;
	if ((file->f_flags & O_DIRECT) || (file->f_flags & O_ACCMODE) == O_ACCMODE)
		return -EOPNOTSUPP;
	if (file->f_flags & O_APPEND)
		mask |= MAY_APPEND;
	/* Like FUSE, O_RDWR opens need write authority. Reads and mapping
	 * faults check read authority separately, including on that handle.
	 * Do not pass O_TRUNC or O_CREAT through to the backing open.
	 */
	err = pilot_permit_file(file);
	if (!err && ((writing && !pilot_initial_writer(file)) || (mask & MAY_EXEC)))
		err = path_permission(&node->lower, mask);
	if (err)
		return err;
	lower = dentry_open(&node->lower, (file->f_flags & (O_ACCMODE | __FMODE_EXEC)) |
			    O_NONBLOCK | O_LARGEFILE, current_cred());
	if (IS_ERR(lower))
		return PTR_ERR(lower);
	err = security_file_post_open(lower, mask);
	if (err) {
		fput(lower);
		return err;
	}
	file->private_data = lower;
	return 0;
}

int pilot_release(struct inode *inode, struct file *file)
{
	fput(file->private_data);
	return 0;
}

ssize_t pilot_read(struct kiocb *io, struct iov_iter *dst)
{
	struct file *file = io->ki_filp;
	int err;

	if (!is_sync_kiocb(io) || (io->ki_flags & IOCB_NOWAIT))
		return -EOPNOTSUPP;
	err = permit(file_inode(file));
	return err ? err : vfs_iter_read(file->private_data, dst, &io->ki_pos, 0);
}

/* Regular reads advance the upper position only. Sync it before asking the
 * lower filesystem to interpret SEEK_CUR, current EOF, holes or dir cookies.
 * The private lower file is one level beneath the VFS-locked upper file.
 */
loff_t pilot_seek(struct file *file, loff_t off, int whence)
{
	struct file *lower = file->private_data;
	int err = pilot_permit_file(file);
	loff_t result;

	if (err)
		return err;
	mutex_lock_nested(&lower->f_pos_lock, SINGLE_DEPTH_NESTING);
	lower->f_pos = file->f_pos;
	result = vfs_llseek(lower, off, whence);
	if (result >= 0)
		result = vfs_setpos(file, result, MAX_LFS_FILESIZE);
	mutex_unlock(&lower->f_pos_lock);
	return result;
}

/* Never ask userspace to resolve a miss while holding the mmap lock. */
static int mapping_access(struct vm_area_struct *vma)
{
	struct inode *inode = file_inode(vma->vm_file);
	struct pilot_mount *mount = inode->i_sb->s_fs_info;
	struct pilot_node *node = inode->i_private;

	/* Runtime descriptors are strictly read-only. Private ELF data
	 * relocations change anonymous copies and cannot dirty a file.
	 */
	if (mount->runtime)
		return permit(inode);
	/* MAYWRITE survives temporary mprotect downgrades. Require the
	 * original grants even on a read fault in a private writable VMA.
	 */
	if (vma->vm_flags & VM_MAYWRITE) {
		if (!pilot_private_allowed(inode->i_sb, node->name) ||
		    pilot_recheck_write(inode))
			return -EACCES;
		return path_permission(&node->lower, MAY_READ);
	}
	if (!pilot_allowed(inode->i_sb, node->name, PILOT_READ))
		return -EACCES;
	return recheck_read(inode);
}

/* The upper cache is local to this inode and reclaimable like a file cache.
 * The invalidate lock serializes changes to its backing version. Host writes
 * are detected on new faults, not immediately on already mapped pages.
 */
static bool cache_current(struct inode *upper, struct inode *lower)
{
	struct pilot_node *node = upper->i_private;

	return i_size_read(upper) == i_size_read(lower) &&
		inode_get_mtime_sec(upper) == inode_get_mtime_sec(lower) &&
		inode_get_mtime_nsec(upper) == inode_get_mtime_nsec(lower) &&
		inode_get_ctime_sec(upper) == inode_get_ctime_sec(lower) &&
		inode_get_ctime_nsec(upper) == inode_get_ctime_nsec(lower) &&
		(!IS_I_VERSION(lower) || node->version == inode_query_iversion(lower));
}

/* Deliberately omit map_pages and readahead. Every new mapping fault must
 * pass policy, pathname and permission checks, even on an upper cache hit.
 * An already installed PTE may stay readable after revocation.
 */
static vm_fault_t pilot_fault(struct vm_fault *vmf)
{
	struct file *file = vmf->vma->vm_file;
	struct file *lower = file->private_data;
	struct inode *inode = file_inode(file);
	struct inode *backing = file_inode(lower);
	struct pilot_node *node = inode->i_private;
	struct address_space *mapping = inode->i_mapping;
	vm_fault_t result = VM_FAULT_SIGBUS;
	struct folio *folio;
	loff_t size, pos;

	if (vmf->flags & FAULT_FLAG_VMA_LOCK) {
		vma_end_read(vmf->vma);
		return VM_FAULT_RETRY;
	}
	if ((vmf->flags & FAULT_FLAG_MKWRITE) ||
	    ((vmf->flags & FAULT_FLAG_WRITE) && !(vmf->vma->vm_flags & VM_MAYWRITE)) ||
	    vmf->pgoff > (MAX_LFS_FILESIZE >> PAGE_SHIFT) || mapping_access(vmf->vma))
		return VM_FAULT_SIGBUS;

	filemap_invalidate_lock(mapping);
	if (!cache_current(inode, backing)) {
		truncate_inode_pages(mapping, 0);
		fsstack_copy_inode_size(inode, backing);
		fsstack_copy_attr_times(inode, backing);
		if (IS_I_VERSION(backing))
			node->version = inode_query_iversion(backing);
	}
	pos = (loff_t)vmf->pgoff << PAGE_SHIFT;
	size = i_size_read(inode);
	if (pos >= size)
		goto out;
	folio = filemap_grab_folio(mapping, vmf->pgoff);
	if (IS_ERR(folio)) {
		result = vmf_error(PTR_ERR(folio));
		goto out;
	}
	if (folio_test_large(folio))
		goto drop;
	if (!folio_test_uptodate(folio)) {
		ssize_t bytes = min_t(loff_t, PAGE_SIZE, size - pos);
		void *buf = folio_address(folio);

		if (kernel_read(lower, buf, bytes, &pos) != bytes)
			goto drop;
		memset(buf + bytes, 0, PAGE_SIZE - bytes);
	}
	if (!cache_current(inode, backing) || mapping_access(vmf->vma))
		goto drop;
	if (!folio_test_uptodate(folio))
		folio_mark_uptodate(folio);
	/* The core VM takes the locked folio and the reference on success. */
	vmf->page = folio_page(folio, 0);
	result = VM_FAULT_LOCKED;
	goto out;
drop:
	folio_unlock(folio);
	folio_put(folio);
out:
	filemap_invalidate_unlock(mapping);
	return result;
}

static const struct vm_operations_struct pilot_vm_ops = {
	.fault = pilot_fault,
};

int pilot_mmap(struct file *file, struct vm_area_struct *vma)
{
	struct pilot_mount *mount = file_inode(file)->i_sb->s_fs_info;
	vm_flags_t access = vma->vm_flags & VM_ACCESS_FLAGS;
	vm_flags_t clear = VM_MAYEXEC;
	int err;

	/* Only core VM copy-on-write. No writable shared PTE or lower page
	 * is ever installed. Read-only mappings cannot upgrade later.
	 */
	if (access == VM_READ) {
		clear |= VM_MAYWRITE;
	} else if (mount->runtime) {
		if ((vma->vm_flags & (VM_SHARED | VM_MAYSHARE)) ||
		    !(file->f_mode & FMODE_READ) || (file->f_mode & FMODE_WRITE))
			return -EACCES;
		/* Do not let mprotect turn an executable page writable or
		 * a private relocation into code. Neither view of /trees
		 * can enter this branch.
		 */
		if (access == (VM_READ | VM_EXEC))
			clear = VM_MAYWRITE;
		else if (access != (VM_READ | VM_WRITE))
			return -EACCES;
	} else if (access != (VM_READ | VM_WRITE) ||
		   !(vma->vm_flags & VM_MAYWRITE) ||
		   (vma->vm_flags & (VM_SHARED | VM_MAYSHARE)) ||
		   !(file->f_mode & FMODE_WRITE) || !(file->f_mode & FMODE_READ)) {
		return -EACCES;
	}
	vm_flags_mod(vma, VM_DONTEXPAND | VM_DONTDUMP, clear);
	err = mapping_access(vma);
	if (err)
		return err;
	vma->vm_ops = &pilot_vm_ops;
	return 0;
}

static const struct file_operations regular_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read_iter = pilot_read, .llseek = pilot_seek, .mmap = pilot_mmap, .fsync = pilot_sync_file,
	/* Copy from our checked read_iter. Never expose the lower page cache. */
	.splice_read = copy_splice_read,
};

static int list(struct file *file, struct dir_context *ctx)
{
	struct file *lower = file->private_data;
	int err = permit(file_inode(file));

	/* Lower dirents include type and inode information. A directory can
	 * lose search permission after it was opened and remain readable.
	 */
	if (!err && !IS_ENABLED(PILOT_EXPERIMENT))
		err = path_permission(&lower->f_path, MAY_READ | MAY_EXEC);
	if (err)
		return err;
	mutex_lock_nested(&lower->f_pos_lock, SINGLE_DEPTH_NESTING);
	lower->f_pos = ctx->pos;
	err = iterate_dir(lower, ctx);
	mutex_unlock(&lower->f_pos_lock);
	return err;
}

static const struct file_operations directory_ops = {
	.owner = THIS_MODULE, .open = pilot_open, .release = pilot_release,
	.read = generic_read_dir, .iterate_shared = list, .llseek = pilot_seek,
	.fsync = pilot_sync_file,
};

static void evict(struct inode *inode)
{
	struct pilot_node *node = inode->i_private;

	truncate_inode_pages_final(&inode->i_data);
	clear_inode(inode);
	/* Iterative release bounds kernel stack use on deep directory trees. */
	while (node && refcount_dec_and_test(&node->refs)) {
		struct pilot_node *parent = node->parent;

		path_put(&node->lower);
		kfree(node);
		node = parent;
	}
}

static int no_remount(struct super_block *sb, int *flags, char *data)
{
	return -EROFS;
}

static const struct super_operations super_ops = {
	.statfs = pilot_statfs, .drop_inode = generic_delete_inode, .evict_inode = evict,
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
	/* mount_nodev carries the validated mode into this superblock. */
	mount->runtime = sb->s_type == &runtime_fs;
	sb->s_iflags |= SB_I_NODEV | SB_I_NOIDMAP;
	if (!mount->runtime)
		sb->s_iflags |= SB_I_NOEXEC;
	sb->s_magic = 0x50494c54;
	sb->s_maxbytes = MAX_LFS_FILESIZE;
	sb->s_op = &super_ops;
	sb->s_d_op = &cache_ops;
	sb->s_stack_depth = 1;
	sb->s_xattr = sb_rdonly(sb) ? pilot_ro_xattr_handlers : pilot_xattr_handlers;

	get_fs_root(current->fs, &mount->root);
	backing = mount->root.dentry->d_sb;
	if (mount->root.dentry != backing->s_root || backing->s_magic != EXT4_SUPER_MAGIC ||
	    backing->s_stack_depth || sb_has_encoding(backing) ||
	    mnt_idmap(mount->root.mnt) != &nop_mnt_idmap)
		return -EXDEV;
	/* The VFS rounds requested timestamps before calling our setattr. */
	sb->s_time_gran = backing->s_time_gran;
	sb->s_time_min = backing->s_time_min;
	sb->s_time_max = backing->s_time_max;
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

static struct file_system_type edit_fs;

static struct dentry *pilot_mount_tree(struct file_system_type *type, int flags,
				       const char *source, void *data)
{
	struct pilot_source params = { .name = source, .options = data };

	if (!capable(CAP_SYS_ADMIN))
		return ERR_PTR(-EPERM);
	if (!canonical_source(source) || !data)
		return ERR_PTR(-EINVAL);
	/* A scan client must not silently use the experimental module or
	 * an older module without the mutable-checkout invariants.
	 */
	if (!IS_ENABLED(PILOT_EXPERIMENT)) {
		static const char prefix[] = "scan-v1,";

		if (strncmp(data, prefix, sizeof(prefix) - 1))
			return ERR_PTR(-EOPNOTSUPP);
		params.options += sizeof(prefix) - 1;
	}
	if (type == &edit_fs) {
		if ((flags & SB_RDONLY) || strcmp(source, "/trees/edit"))
			return ERR_PTR(-EPERM);
	} else if (!(flags & SB_RDONLY)) {
		return ERR_PTR(-EROFS);
	} else if (type == &runtime_fs && strcmp(source, "/usr")) {
		return ERR_PTR(-EPERM);
	}
	return mount_nodev(type, flags, &params, fill);
}

static struct file_system_type pilot_fs = {
	.owner = THIS_MODULE, .name = "pilot_ro",
	.mount = pilot_mount_tree, .kill_sb = unmount,
};

static struct file_system_type edit_fs = {
	.owner = THIS_MODULE, .name = "pilot_edit",
	.mount = pilot_mount_tree, .kill_sb = unmount,
};

static struct file_system_type runtime_fs = {
	.owner = THIS_MODULE, .name = "pilot_runtime",
	.mount = pilot_mount_tree, .kill_sb = unmount,
};

static int __init start(void)
{
	int err = pilot_control_start();

	if (err)
		return err;
	err = register_filesystem(&pilot_fs);
	if (err)
		goto stop_control;
	if (!IS_ENABLED(PILOT_EXPERIMENT))
		return 0;
	err = register_filesystem(&edit_fs);
	if (err)
		goto remove_read;
	err = register_filesystem(&runtime_fs);
	if (!err)
		return 0;
	unregister_filesystem(&edit_fs);
remove_read:
	unregister_filesystem(&pilot_fs);
stop_control:
	pilot_control_stop();
	return err;
}

static void __exit stop(void)
{
	if (IS_ENABLED(PILOT_EXPERIMENT)) {
		unregister_filesystem(&runtime_fs);
		unregister_filesystem(&edit_fs);
	}
	unregister_filesystem(&pilot_fs);
	pilot_control_stop();
}

module_init(start);
module_exit(stop);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Experimental pi.lot guest filesystems");
