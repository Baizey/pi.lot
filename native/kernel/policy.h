/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_POLICY_H
#define PILOT_KERNEL_POLICY_H

#include <linux/types.h>

#define PILOT_MAX_SNAPSHOT_BYTES (16U * 1024 * 1024)

/* NativeFilesystemAccess values supported by this filesystem. */
enum pilot_access {
	PILOT_READ = 1,
	PILOT_WRITE = 2,
	PILOT_MMAP = 3,
};

enum pilot_decision {
	PILOT_UNKNOWN = 0,
	PILOT_ALLOW = 1,
	PILOT_DENY = 2,
};

struct pilot_policy;

/* The mount owner serializes all access with its mutex. */
int pilot_policy_replace(struct pilot_policy **slot, const void *buf, size_t len, bool base);
void pilot_policy_free(struct pilot_policy *policy);
bool pilot_has_child_policy(const struct pilot_policy *policy, const char *path);
u64 pilot_revision(const struct pilot_policy *policy);
int pilot_decide(const struct pilot_policy *base, const struct pilot_policy *once,
		 const char *path, enum pilot_access access);
bool pilot_policy_allows_tree_move(const struct pilot_policy *base, const struct pilot_policy *once,
				   const char *path, const char *rename_to);

#endif
