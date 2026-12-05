#define _GNU_SOURCE
#define _FILE_OFFSET_BITS 64
#define FUSE_USE_VERSION 35

#include <fuse.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#define POLICY_PREFIX "/__pi_lot_unmatched_benchmark_policy__/"

typedef struct {
    char hidden_path[PATH_MAX];
    char stats_path[PATH_MAX];
    char **policies;
    size_t policy_count;
    int ready_fd;
    atomic_ulong policy_events;
    atomic_ulong open_events;
    atomic_ulong read_events;
    atomic_ulong readdir_events;
} benchmark_filesystem_t;

static benchmark_filesystem_t *filesystem_state(void) {
    return fuse_get_context()->private_data;
}

static bool same_or_child_path(const char *candidate, const char *parent) {
    size_t parent_length = strlen(parent);
    if (strncmp(candidate, parent, parent_length) != 0) return false;
    return candidate[parent_length] == '\0'
        || parent[parent_length - 1] == '/'
        || candidate[parent_length] == '/';
}

static int visible_path(const char *path) {
    benchmark_filesystem_t *state = filesystem_state();
    return same_or_child_path(path, state->hidden_path) ? -ENOENT : 0;
}

static bool policy_scope_covers(const char *policy, const char *path) {
    return same_or_child_path(path, policy);
}

static int authorize_read(const char *path, atomic_ulong *operation_counter) {
    benchmark_filesystem_t *state = filesystem_state();
    atomic_fetch_add_explicit(&state->policy_events, 1, memory_order_relaxed);
    atomic_fetch_add_explicit(operation_counter, 1, memory_order_relaxed);
    for (size_t index = 0; index < state->policy_count; index++) {
        if (policy_scope_covers(state->policies[index], path)) return -EACCES;
    }
    return 0;
}

static void *benchmark_init(struct fuse_conn_info *connection, struct fuse_config *config) {
    (void) connection;
    config->entry_timeout = 0.001;
    config->attr_timeout = 0.001;
    config->ac_attr_timeout = 0.001;
    benchmark_filesystem_t *state = filesystem_state();
    if (state->ready_fd >= 0) {
        const char ready = '1';
        if (write(state->ready_fd, &ready, 1) < 0) {
            perror("write ready notification");
        }
        close(state->ready_fd);
        state->ready_fd = -1;
    }
    return state;
}

static int benchmark_access(const char *path, int mode) {
    int visible = visible_path(path);
    if (visible != 0) return visible;
    return access(path, mode) == 0 ? 0 : -errno;
}

static int benchmark_getattr(const char *path, struct stat *attributes, struct fuse_file_info *info) {
    (void) info;
    int visible = visible_path(path);
    if (visible != 0) return visible;
    return lstat(path, attributes) == 0 ? 0 : -errno;
}

static int benchmark_readlink(const char *path, char *buffer, size_t size) {
    int visible = visible_path(path);
    if (visible != 0) return visible;
    if (size == 0) return -EINVAL;
    ssize_t length = readlink(path, buffer, size - 1);
    if (length < 0) return -errno;
    buffer[length] = '\0';
    return 0;
}

static int benchmark_statfs(const char *path, struct statvfs *statistics) {
    int visible = visible_path(path);
    if (visible != 0) return visible;
    return statvfs(path, statistics) == 0 ? 0 : -errno;
}

static int benchmark_opendir(const char *path, struct fuse_file_info *info) {
    int visible = visible_path(path);
    if (visible != 0) return visible;
    DIR *directory = opendir(path);
    if (directory == NULL) return -errno;
    info->fh = (uint64_t) (uintptr_t) directory;
    return 0;
}

static int benchmark_readdir(
    const char *path,
    void *buffer,
    fuse_fill_dir_t filler,
    off_t offset,
    struct fuse_file_info *info,
    enum fuse_readdir_flags flags
) {
    (void) flags;
    int authorized = authorize_read(path, &filesystem_state()->readdir_events);
    if (authorized != 0) return authorized;
    int visible = visible_path(path);
    if (visible != 0) return visible;

    DIR *directory = (DIR *) (uintptr_t) info->fh;
    if (directory == NULL) return -EBADF;
    if (offset == 0) rewinddir(directory);
    else seekdir(directory, offset);

    for (;;) {
        errno = 0;
        const struct dirent *entry = readdir(directory);
        if (entry == NULL) return errno == 0 ? 0 : -errno;
        char child[PATH_MAX];
        int written = strcmp(path, "/") == 0
            ? snprintf(child, sizeof(child), "/%s", entry->d_name)
            : snprintf(child, sizeof(child), "%s/%s", path, entry->d_name);
        if (written < 0 || (size_t) written >= sizeof(child)) return -ENAMETOOLONG;
        if (same_or_child_path(child, filesystem_state()->hidden_path)) continue;

        off_t next_offset = telldir(directory);
        if (next_offset < 0) return errno ? -errno : -EIO;
        if (filler(buffer, entry->d_name, NULL, next_offset, 0) != 0) return 0;
    }
}

static int benchmark_releasedir(const char *path, struct fuse_file_info *info) {
    (void) path;
    DIR *directory = (DIR *) (uintptr_t) info->fh;
    return closedir(directory) == 0 ? 0 : -errno;
}

static int benchmark_open(const char *path, struct fuse_file_info *info) {
    int authorized = authorize_read(path, &filesystem_state()->open_events);
    if (authorized != 0) return authorized;
    int visible = visible_path(path);
    if (visible != 0) return visible;
    if ((info->flags & O_ACCMODE) != O_RDONLY || (info->flags & (O_TRUNC | O_CREAT))) return -EROFS;

    int descriptor = open(path, info->flags | O_CLOEXEC | O_NOFOLLOW);
    if (descriptor < 0) return -errno;
    info->fh = (uint64_t) descriptor;
    return 0;
}

static int benchmark_read(
    const char *path,
    char *buffer,
    size_t size,
    off_t offset,
    struct fuse_file_info *info
) {
    int authorized = authorize_read(path, &filesystem_state()->read_events);
    if (authorized != 0) return authorized;
    ssize_t length = pread((int) info->fh, buffer, size, offset);
    return length < 0 ? -errno : (int) length;
}

static int benchmark_release(const char *path, struct fuse_file_info *info) {
    (void) path;
    return close((int) info->fh) == 0 ? 0 : -errno;
}

static int benchmark_flush(const char *path, struct fuse_file_info *info) {
    (void) path;
    (void) info;
    return 0;
}

static void write_statistics(benchmark_filesystem_t *state) {
    FILE *output = fopen(state->stats_path, "w");
    if (output == NULL) {
        perror("open native FUSE statistics");
        return;
    }
    fprintf(
        output,
        "{\"policyEvents\":%lu,\"open\":%lu,\"read\":%lu,\"readdir\":%lu}\n",
        atomic_load_explicit(&state->policy_events, memory_order_relaxed),
        atomic_load_explicit(&state->open_events, memory_order_relaxed),
        atomic_load_explicit(&state->read_events, memory_order_relaxed),
        atomic_load_explicit(&state->readdir_events, memory_order_relaxed)
    );
    if (fclose(output) != 0) perror("close native FUSE statistics");
}

static void benchmark_destroy(void *private_data) {
    write_statistics(private_data);
}

static int parse_nonnegative_count(const char *value, size_t *result) {
    if (*value < '0' || *value > '9') return -1;
    char *end = NULL;
    errno = 0;
    unsigned long parsed = strtoul(value, &end, 10);
    if (errno != 0 || end == value || *end != '\0' || parsed > SIZE_MAX) return -1;
    *result = (size_t) parsed;
    return 0;
}

static int initialize_policies(benchmark_filesystem_t *state) {
    if (state->policy_count == 0) return 0;
    state->policies = calloc(state->policy_count, sizeof(*state->policies));
    if (state->policies == NULL) return -1;

    for (size_t index = 0; index < state->policy_count; index++) {
        int length = snprintf(NULL, 0, "%s%04zu", POLICY_PREFIX, index);
        if (length < 0) return -1;
        state->policies[index] = malloc((size_t) length + 1);
        if (state->policies[index] == NULL) return -1;
        snprintf(state->policies[index], (size_t) length + 1, "%s%04zu", POLICY_PREFIX, index);
    }
    return 0;
}

static void destroy_policies(benchmark_filesystem_t *state) {
    if (!state->policies) return;
    for (size_t index = 0; index < state->policy_count; index++) free(state->policies[index]);
    free(state->policies);
}

int main(int argc, char **argv) {
    if (argc != 6) {
        fprintf(
            stderr,
            "usage: pi-fuse-benchmark-native MOUNTPOINT HIDDEN_PATH POLICY_COUNT STATS_PATH READY_FD\n"
        );
        return 64;
    }

    benchmark_filesystem_t state = {0};
    state.ready_fd = -1;
    size_t ready_fd;
    if (strcmp(argv[5], "-1") != 0) {
        if (parse_nonnegative_count(argv[5], &ready_fd) != 0 || ready_fd > INT_MAX) {
            fprintf(stderr, "invalid ready descriptor: %s\n", argv[5]);
            return 64;
        }
        state.ready_fd = (int) ready_fd;
    }
    if (realpath(argv[2], state.hidden_path) == NULL) {
        perror("resolve hidden path");
        return 64;
    }
    if (parse_nonnegative_count(argv[3], &state.policy_count) != 0) {
        fprintf(stderr, "invalid policy count: %s\n", argv[3]);
        return 64;
    }
    if (strlen(argv[4]) >= sizeof(state.stats_path)) {
        fprintf(stderr, "statistics path is too long\n");
        return 64;
    }
    strcpy(state.stats_path, argv[4]);
    if (initialize_policies(&state) != 0) {
        perror("initialize native FUSE policies");
        destroy_policies(&state);
        return 1;
    }

    struct fuse_operations operations = {0};
    operations.init = benchmark_init;
    operations.destroy = benchmark_destroy;
    operations.access = benchmark_access;
    operations.getattr = benchmark_getattr;
    operations.readlink = benchmark_readlink;
    operations.statfs = benchmark_statfs;
    operations.opendir = benchmark_opendir;
    operations.readdir = benchmark_readdir;
    operations.releasedir = benchmark_releasedir;
    operations.open = benchmark_open;
    operations.read = benchmark_read;
    operations.release = benchmark_release;
    operations.flush = benchmark_flush;

    char options[] = "ro,default_permissions,fsname=pilot-fuse-benchmark,subtype=pilot-fuse-benchmark";
    char *fuse_arguments[] = {argv[0], "-f", "-o", options, argv[1], NULL};
    int result = fuse_main(5, fuse_arguments, &operations, &state);
    destroy_policies(&state);
    return result;
}
