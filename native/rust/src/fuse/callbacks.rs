use super::*;
use libc::{c_char, c_void};

// The ABI adapter supplies an internal argument record; policy and backing I/O
// do not depend on libfuse's struct layout or bitfield representation.
pub struct Call {
    pub(super) path: *const c_char,
    pub(super) second: *const c_char,
    pub(super) buffer: *mut c_void,
    pub(super) size: usize,
    pub(super) offset: libc::off_t,
    pub(super) fh: u64,
    pub(super) flags: i32,
    pub(super) mode: libc::mode_t,
    pub(super) uid: libc::uid_t,
    pub(super) gid: libc::gid_t,
    pub(super) device: libc::dev_t,
    pub(super) filler: super::bindings::fuse_fill_dir_t,
    pub(super) has_info: i32,
    pub(super) direct_io: i32,
    pub(super) keep_cache: i32,
    pub(super) writepage: bool,
}
impl Default for Call {
    fn default() -> Self {
        Self {
            path: std::ptr::null(),
            second: std::ptr::null(),
            buffer: std::ptr::null_mut(),
            size: 0,
            offset: 0,
            fh: 0,
            flags: 0,
            mode: 0,
            uid: 0,
            gid: 0,
            device: 0,
            filler: None,
            has_info: 0,
            direct_io: 0,
            keep_cache: 0,
            writepage: false,
        }
    }
}
#[derive(Clone, Copy)]
pub(super) enum Operation {
    Access,
    Getattr,
    Readlink,
    Statfs,
    Opendir,
    Readdir,
    Fsyncdir,
    Releasedir,
    Open,
    Create,
    Utimens,
    Chmod,
    Chown,
    Getxattr,
    Listxattr,
    Setxattr,
    Removexattr,
    Mknod,
    Read,
    Write,
    Truncate,
    Flush,
    Fsync,
    Release,
    Mkdir,
    Rmdir,
    Unlink,
    Rename,
    Link,
    Symlink,
}
struct Directory {
    directory: *mut libc::DIR,
    enumeration_started: bool,
}
// libfuse may dispatch a directory handle on different threads. Its mutex
// serializes every DIR operation; release is invoked only after in-flight I/O.
unsafe impl Send for Directory {}
impl Drop for Directory {
    fn drop(&mut self) {
        if !self.directory.is_null() {
            unsafe {
                libc::closedir(self.directory);
            }
        }
    }
}
struct DirectoryHandle {
    inner: Mutex<Directory>,
}
unsafe fn directory_from_fd(fd: Fd) -> Result<*mut libc::DIR, i32> {
    let directory = libc::fdopendir(fd.0);
    if directory.is_null() {
        return Err(-errno());
    }
    // On success closedir owns the descriptor.
    std::mem::forget(fd);
    Ok(directory)
}

/// Dispatch a libfuse callback through the internal Rust argument record.
///
/// # Safety
/// Non-null `state` must point to a live Rust-created mount state throughout the
/// call. Non-null `call` must be an exclusively borrowed, initialized `Call`
/// marshalled by the ABI adapter. Its operation-specific strings must be readable and
/// NUL-terminated; buffer pointers must have the callback's required size,
/// alignment and read/write access. Directory handles must come from this
/// mount's opendir callback, and release must not race another handle user.
/// The filler function and its buffer must remain valid during readdir. The
/// caller must not free state or referenced storage while this call is active.
pub(super) unsafe fn pilot_fuse_call(
    state: *mut State,
    operation: Operation,
    call: *mut Call,
) -> i32 {
    if state.is_null() || call.is_null() {
        return -libc::EACCES;
    }
    let state = &*state;
    let invoke = || dispatch(state, operation, &mut *call);
    if matches!(
        operation,
        Operation::Release | Operation::Releasedir | Operation::Flush
    ) {
        catch_callback(state, invoke)
    } else {
        boundary(state, invoke)
    }
}
unsafe fn dispatch(state: &State, op: Operation, c: &mut Call) -> Result<i32, i32> {
    use Operation::{
        Access as CheckAccess, Chmod, Chown, Create, Flush, Fsync, Fsyncdir, Getattr, Getxattr,
        Link, Listxattr, Mkdir, Mknod, Open, Opendir, Read, Readdir, Readlink, Release, Releasedir,
        Removexattr, Rename, Rmdir, Setxattr, Statfs, Symlink, Truncate, Unlink, Utimens, Write,
    };
    // Several handle-only callbacks deliberately accept a null pathname.
    match op {
        Flush => return Ok(0),
        Release => return cvt(libc::close(c.fh as i32)),
        Fsync => {
            return cvt(if c.flags != 0 {
                libc::fdatasync(c.fh as i32)
            } else {
                libc::fsync(c.fh as i32)
            })
        }
        Fsyncdir => {
            let handle = (c.fh as usize as *const DirectoryHandle)
                .as_ref()
                .ok_or(-libc::EBADF)?;
            let directory = handle.inner.lock().map_err(|_| -libc::EBADF)?;
            if directory.directory.is_null() {
                return Err(-libc::EBADF);
            }
            let fd = cvt(libc::dirfd(directory.directory))?;
            return cvt(if c.flags != 0 {
                libc::fdatasync(fd)
            } else {
                libc::fsync(fd)
            });
        }
        Releasedir => {
            if c.fh == 0 {
                return Err(-libc::EBADF);
            }
            let handle = Box::from_raw(c.fh as usize as *mut DirectoryHandle);
            // Recover poison only to consume and close the owned DIR. This
            // grants no further enumeration or filesystem authority.
            let mut directory = handle
                .inner
                .into_inner()
                .unwrap_or_else(|poison| poison.into_inner());
            let ptr = std::mem::replace(&mut directory.directory, std::ptr::null_mut());
            return if ptr.is_null() {
                Ok(0)
            } else {
                cvt(libc::closedir(ptr))
            };
        }
        Getattr if c.has_info != 0 => {
            if c.fh > i32::MAX as u64 {
                return Err(-libc::EBADF);
            }
            return cvt(libc::fstat(c.fh as i32, c.buffer.cast()));
        }
        Rename if c.flags != 0 => return Err(-libc::EOPNOTSUPP),
        Setxattr if c.flags & !(libc::XATTR_CREATE | libc::XATTR_REPLACE) != 0 => {
            return Err(-libc::EINVAL)
        }
        Readlink if c.size == 0 => return Err(-libc::EINVAL),
        Symlink if c.second.is_null() || *c.second == b'/' as c_char => return Err(-libc::EPERM),
        _ => {}
    }
    if c.path.is_null() {
        return Err(-libc::EPERM);
    }
    let path = CStr::from_ptr(c.path);
    match op {
        CheckAccess => {
            let p = state.existing(path)?;
            cvt(libc::access(p.as_ptr(), c.flags))
        }
        Getattr => {
            if let Some(fd) = state
                .open_without_symlinks(path, libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC)?
            {
                return cvt(libc::fstat(fd.0, c.buffer.cast()));
            }
            let p = state.node_path(path)?;
            cvt(libc::lstat(p.as_ptr(), c.buffer.cast()))
        }
        Readlink => {
            let p = state.node(path)?;
            let length = libc::readlink(p.as_ptr(), c.buffer.cast(), c.size - 1);
            if length < 0 {
                return Err(-errno());
            }
            *c.buffer.cast::<u8>().add(length as usize) = 0;
            Ok(0)
        }
        Statfs => {
            let p = state.existing(path)?;
            cvt(libc::statvfs(p.as_ptr(), c.buffer.cast()))
        }
        Opendir => {
            let fd = match state.open_without_symlinks(path, DIRECTORY_FLAGS)? {
                Some(fd) => fd,
                None => {
                    let p = state.existing(path)?;
                    Fd(cvt(libc::open(p.as_ptr(), DIRECTORY_FLAGS))?)
                }
            };
            let directory = directory_from_fd(fd)?;
            let handle = Box::new(DirectoryHandle {
                inner: Mutex::new(Directory {
                    directory,
                    enumeration_started: false,
                }),
            });
            c.fh = Box::into_raw(handle) as usize as u64;
            Ok(0)
        }
        Readdir => read_directory(state, path, c),
        Open | Create => {
            let access = c.flags & libc::O_ACCMODE;
            let readonly = access == libc::O_RDONLY;
            let create = matches!(op, Create);
            if !create {
                if let Some(fd) = state.try_open_read(path, c.flags)? {
                    c.fh = fd.0 as u64;
                    std::mem::forget(fd); // Release owns the descriptor.
                    c.direct_io = 0;
                    c.keep_cache = 0;
                    return Ok(0);
                }
            }
            let p = if access == libc::O_RDWR {
                authorize_writable_open(state, path, create)?
            } else if create {
                state.authorize_path(path, Access::Write, None)?;
                if readonly {
                    state.authorize_path(path, Access::Read, None)?;
                }
                state.destination(path)?
            } else {
                state.authorize_path(
                    path,
                    if readonly {
                        Access::Read
                    } else {
                        Access::Write
                    },
                    Some(OPEN_EVENTS),
                )?;
                if readonly && c.flags & libc::O_TRUNC != 0 {
                    state.authorize_path(path, Access::Write, None)?;
                }
                state.existing(path)?
            };
            let fd = if !create {
                libc::open(p.as_ptr(), c.flags)
            } else {
                libc::open(p.as_ptr(), c.flags | libc::O_CREAT | libc::O_EXCL, c.mode)
            };
            c.fh = cvt(fd)? as u64;
            c.direct_io = i32::from(!readonly);
            c.keep_cache = 0;
            Ok(0)
        }
        Utimens => {
            state.authorize_path(path, Access::Write, None)?;
            let p = state.node(path)?;
            cvt(libc::utimensat(
                libc::AT_FDCWD,
                p.as_ptr(),
                c.buffer.cast(),
                libc::AT_SYMLINK_NOFOLLOW,
            ))
        }
        Chmod => {
            state.authorize_path(path, Access::Write, None)?;
            let p = state.existing(path)?;
            cvt(libc::chmod(p.as_ptr(), c.mode))
        }
        Chown => {
            state.authorize_path(path, Access::Write, None)?;
            let p = state.node(path)?;
            cvt(libc::lchown(p.as_ptr(), c.uid, c.gid))
        }
        Getxattr | Listxattr | Setxattr | Removexattr => {
            state.authorize_path(
                path,
                if matches!(op, Getxattr | Listxattr) {
                    Access::Read
                } else {
                    Access::Write
                },
                None,
            )?;
            let p = state.existing(path)?;
            match op {
                Getxattr => count_result(libc::getxattr(p.as_ptr(), c.second, c.buffer, c.size)),
                Listxattr => count_result(libc::listxattr(p.as_ptr(), c.buffer.cast(), c.size)),
                Setxattr => cvt(libc::setxattr(
                    p.as_ptr(),
                    c.second,
                    c.buffer,
                    c.size,
                    c.flags,
                )),
                _ => cvt(libc::removexattr(p.as_ptr(), c.second)),
            }
        }
        Mknod | Mkdir => {
            state.authorize_path(path, Access::Write, None)?;
            let p = state.destination(path)?;
            cvt(if matches!(op, Mknod) {
                libc::mknod(p.as_ptr(), c.mode, c.device)
            } else {
                libc::mkdir(p.as_ptr(), c.mode)
            })
        }
        Read | Write => {
            let fd = c.fh as i32;
            if matches!(op, Read) {
                state.authorize(path, Access::Read, Some(READ_EVENTS), Some(fd))?;
            } else if c.writepage {
                // With writeback-cache off, kernel-tagged writes are dirty mapping pages.
                // Check all authorities against the retained backing object before pwrite.
                state.authorize_all(
                    path,
                    &[Access::Write, Access::Read, Access::Mmap],
                    None,
                    Some(fd),
                )?;
            } else {
                state.authorize(path, Access::Write, None, Some(fd))?;
            }
            count_result(if matches!(op, Read) {
                libc::pread(c.fh as i32, c.buffer, c.size, c.offset)
            } else {
                libc::pwrite(c.fh as i32, c.buffer, c.size, c.offset)
            })
        }
        Truncate => {
            if c.has_info != 0 {
                state.authorize(path, Access::Write, None, Some(c.fh as i32))?;
                cvt(libc::ftruncate(c.fh as i32, c.offset))
            } else {
                state.authorize_path(path, Access::Write, None)?;
                let p = state.existing(path)?;
                cvt(libc::truncate(p.as_ptr(), c.offset))
            }
        }
        Rmdir | Unlink => {
            state.authorize_path(path, Access::Write, None)?;
            let p = state.mutable_node(path)?;
            cvt(if matches!(op, Rmdir) {
                libc::rmdir(p.as_ptr())
            } else {
                libc::unlink(p.as_ptr())
            })
        }
        Rename | Link => {
            let destination = CStr::from_ptr(c.second);
            if matches!(op, Link) {
                state.authorize_path(path, Access::Read, None)?;
            }
            state.authorize_path(path, Access::Write, None)?;
            state.authorize_path(destination, Access::Write, None)?;
            let source = if matches!(op, Link) {
                state.node(path)?
            } else {
                state.mutable_node(path)?
            };
            let destination = state.destination(destination)?;
            cvt(if matches!(op, Link) {
                libc::link(source.as_ptr(), destination.as_ptr())
            } else {
                libc::rename(source.as_ptr(), destination.as_ptr())
            })
        }
        Symlink => {
            let target = CStr::from_ptr(c.second);
            state.authorize_path(path, Access::Write, None)?;
            let destination = state.destination(path)?;
            let b = destination.to_bytes();
            let slash = b.iter().rposition(|v| *v == b'/').unwrap();
            let mut combined = b[..slash + 1].to_vec();
            combined.extend(target.to_bytes());
            if combined.len() >= PATH_MAX {
                return Err(-libc::ENAMETOOLONG);
            }
            let normalized = normalize(&combined)?;
            if same_or_child(normalized.to_bytes(), state.hidden_path.to_bytes()) {
                return Err(-libc::ENOENT);
            }
            cvt(libc::symlink(target.as_ptr(), destination.as_ptr()))
        }
        Flush | Fsync | Release | Fsyncdir | Releasedir => unreachable!(),
    }
}
fn authorize_writable_open(state: &State, path: &CStr, create: bool) -> Result<CString, i32> {
    state.count(POLICY_EVENTS);
    if !create {
        state.count(OPEN_EVENTS);
    }
    let mut policy = state.policy.lock().map_err(|_| -libc::EACCES)?;
    state.sync_policy(&mut policy)?;
    let target = if create {
        state.destination(path)?
    } else {
        state.existing(path)?
    };
    if state.policy_path(path)?.as_c_str() != target.as_c_str() {
        return Err(-libc::EACCES);
    }
    // Preserve identity across a WRITE prompt, including destructive opens.
    // A new file doesn't have an inode yet, so check its parent instead.
    let identity = if create {
        let bytes = target.to_bytes();
        let slash = bytes.iter().rposition(|byte| *byte == b'/').unwrap();
        cstring(&bytes[..slash.max(1)])
    } else {
        target.clone()
    };
    let before = stat_open_identity(&identity)?;
    if state.authorize_path_decision(&mut policy, path, &target, Access::Write)? != Decision::Allow
    {
        return Err(-libc::EACCES);
    }
    state.sync_policy(&mut policy)?;
    if policy.evaluate(target.to_bytes(), Access::Write) != Some(Decision::Allow)
        || state.policy_path(path).ok().as_deref() != Some(target.as_c_str())
        || !same_inode(
            &before,
            &stat_open_identity(&identity).map_err(|_| -libc::EACCES)?,
        )
    {
        return Err(-libc::EACCES);
    }
    Ok(target)
}

fn stat_open_identity(path: &CStr) -> Result<libc::stat, i32> {
    let mut status = unsafe { std::mem::zeroed() };
    cvt(unsafe { libc::lstat(path.as_ptr(), &mut status) })?;
    Ok(status)
}

unsafe fn read_directory(state: &State, path: &CStr, c: &Call) -> Result<i32, i32> {
    let handle = (c.fh as usize as *const DirectoryHandle)
        .as_ref()
        .ok_or(-libc::EBADF)?;
    let mut handle = handle.inner.lock().map_err(|_| -libc::EBADF)?;
    let (fd, hidden_child) = state.authorize_directory(path)?;
    let retained = if handle.directory.is_null() {
        -1
    } else {
        libc::dirfd(handle.directory)
    };
    let mut retained_status = std::mem::zeroed();
    let mut authorized_status = std::mem::zeroed();
    if retained < 0 {
        return Err(-libc::EBADF);
    }
    cvt(libc::fstat(retained, &mut retained_status))?;
    cvt(libc::fstat(fd.0, &mut authorized_status))?;
    let same = same_inode(&retained_status, &authorized_status);
    if !handle.enumeration_started || (c.offset == 0 && !same) {
        let replacement = directory_from_fd(fd)?;
        if libc::closedir(handle.directory) != 0 {
            let error = -errno();
            handle.directory = std::ptr::null_mut();
            libc::closedir(replacement);
            return Err(error);
        }
        handle.directory = replacement;
        handle.enumeration_started = true;
    } else {
        drop(fd);
        if !same {
            return Err(-libc::EACCES);
        }
    }
    let directory = handle.directory;
    let dirfd = cvt(libc::dirfd(directory))?;
    let mut metadata: libc::stat = std::mem::zeroed();
    let mut hint: libc::stat = std::mem::zeroed();
    if c.offset == 0 {
        libc::rewinddir(directory);
    } else {
        libc::seekdir(directory, c.offset);
    }
    let prefix_len = path.to_bytes().len() + usize::from(path.to_bytes() != b"/");
    loop {
        set_errno(0);
        let entry = libc::readdir(directory);
        if entry.is_null() {
            return if errno() != 0 { Err(-errno()) } else { Ok(0) };
        }
        let name = CStr::from_ptr((*entry).d_name.as_ptr());
        if prefix_len + name.to_bytes().len() >= PATH_MAX {
            return Err(-libc::ENAMETOOLONG);
        }
        if hidden_child == Some(name.to_bytes()) {
            continue;
        }
        // A readable directory need not be searchable. Check each visible
        // name against this stream after any handle replacement, without
        // following links. Never populate the PLUS inode or attribute cache.
        let attributes = if !matches!(name.to_bytes(), b"." | b"..")
            && libc::fstatat(
                dirfd,
                name.as_ptr(),
                &mut metadata,
                libc::AT_SYMLINK_NOFOLLOW | libc::AT_NO_AUTOMOUNT,
            ) == 0
        {
            hint.st_mode = metadata.st_mode & libc::S_IFMT;
            &hint as *const _
        } else {
            std::ptr::null()
        };
        let offset = libc::telldir(directory);
        if c.filler.ok_or(-libc::EINVAL)?(c.buffer, name.as_ptr(), attributes, offset, 0) != 0 {
            return Ok(0);
        }
    }
}

#[cfg(test)]
#[path = "callbacks_tests.rs"]
mod tests;
