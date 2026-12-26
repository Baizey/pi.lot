// SPDX-License-Identifier: GPL-2.0-only
/* PILOTNP2, shared with NativeFilesystemPolicyProtocol.ts and fuse/snapshot.rs. */
#include <linux/errno.h>
#include <linux/limits.h>
#include <linux/slab.h>
#include <linux/string.h>
#include <linux/unaligned.h>

#include "policy.h"

#define HEADER_BYTES 20
#define PROTECTED_TREE 0xff

struct wire_rule {
	__le32 layer;
	u8 access;
	u8 decision;
	__le16 reserved;
	__le32 length;
	u8 path[];
} __packed;

/* Keep the validated records in wire order, including mmap rules.
 * The complete ordered snapshot determines equal-revision identity.
 */
struct pilot_policy {
	u64 revision;
	u32 bytes;
	u8 rules[];
};

static bool valid_access(enum pilot_access access)
{
	return access == PILOT_READ || access == PILOT_WRITE || access == PILOT_MMAP;
}

static bool validate(struct pilot_policy *policy, u32 count, bool base)
{
	u8 *cursor = policy->rules;
	u8 *end = cursor + policy->bytes;
	u32 i;

	if (base && !count)
		return false;
	for (i = 0; i < count; i++) {
		struct wire_rule *rule = (struct wire_rule *)cursor;
		u32 len, layer;

		if (end - cursor < sizeof(*rule))
			return false;
		layer = le32_to_cpu(rule->layer);
		len = le32_to_cpu(rule->length);
		if (layer >= 64 || !len || len >= PATH_MAX || len > end - rule->path)
			return false;
		if (rule->path[0] != '/' || memchr(rule->path, 0, len))
			return false;
		if (rule->decision != PILOT_ALLOW && rule->decision != PILOT_DENY)
			return false;
		if (base && i == 0) {
			if (rule->access != PROTECTED_TREE || layer || rule->decision != PILOT_DENY)
				return false;
		} else if (!valid_access(rule->access)) {
			return false;
		}
		rule->reserved = 0;
		cursor = rule->path + len;
	}
	return cursor == end;
}

int pilot_policy_replace(struct pilot_policy **slot, const void *buf, size_t len, bool base)
{
	struct pilot_policy *old = *slot, *next;
	const u8 *bytes = buf;
	u32 count;
	int err = 0;

	if (len < HEADER_BYTES || len > PILOT_MAX_SNAPSHOT_BYTES || memcmp(buf, "PILOTNP2", 8))
		return -EINVAL;
	count = get_unaligned_le32(bytes + 16);
	len -= HEADER_BYTES;
	if (count > len / (sizeof(struct wire_rule) + 1))
		return -EINVAL;
	next = kvmalloc(struct_size(next, rules, len), GFP_KERNEL_ACCOUNT);
	if (!next)
		return -ENOMEM;
	next->revision = get_unaligned_le64(bytes + 8);
	next->bytes = len;
	memcpy(next->rules, bytes + HEADER_BYTES, len);
	if (!validate(next, count, base)) {
		err = -EINVAL;
	} else if (old && next->revision <= old->revision) {
		if (next->revision != old->revision || next->bytes != old->bytes ||
		    memcmp(next->rules, old->rules, next->bytes))
			err = -EPROTO;
	} else {
		*slot = next;
		kvfree(old);
		return 0;
	}
	kvfree(next);
	return err;
}

void pilot_policy_free(struct pilot_policy *policy)
{
	kvfree(policy);
}

u64 pilot_revision(const struct pilot_policy *policy)
{
	return policy ? policy->revision : 0;
}

static bool same_or_child(const u8 *path, size_t length, const u8 *root, size_t len)
{
	return len <= length && !memcmp(root, path, len) &&
		(len == length || root[len - 1] == '/' || path[len] == '/');
}

static int evaluate(const struct pilot_policy *policy, const u8 *path, size_t length,
		    enum pilot_access access)
{
	const u8 *cursor = policy->rules, *end = cursor + policy->bytes;
	u32 best_layer = 64, best_len = 0;
	int decision = PILOT_UNKNOWN;

	while (cursor < end) {
		const struct wire_rule *rule = (const struct wire_rule *)cursor;
		u32 layer = le32_to_cpu(rule->layer);
		u32 len = le32_to_cpu(rule->length);

		cursor = rule->path + len;
		if (rule->access == PROTECTED_TREE) {
			/* Also prevent moving or replacing an ancestor of the store. */
			if (same_or_child(path, length, rule->path, len) ||
			    (access == PILOT_WRITE && length > 1 &&
			     same_or_child(rule->path, len, path, length)))
				return PILOT_DENY;
			continue;
		}
		if (rule->access != access)
			continue;
		/* First matching layer wins. Within it, the longest component
		 * prefix wins, preserving the first rule for equal lengths.
		 */
		if (layer > best_layer || (layer == best_layer && len <= best_len))
			continue;
		if (!same_or_child(path, length, rule->path, len))
			continue;
		best_layer = layer;
		best_len = len;
		decision = rule->decision;
	}
	return decision;
}

int pilot_decide(const struct pilot_policy *base, const struct pilot_policy *once,
		 const char *path, enum pilot_access access)
{
	const u8 *bytes = (const u8 *)path;
	size_t len;
	int decision;

	if (!base || !once || !path || path[0] != '/' || !valid_access(access))
		return PILOT_DENY;
	len = strnlen(path, PATH_MAX);
	if (len == PATH_MAX)
		return PILOT_DENY;
	decision = evaluate(base, bytes, len, access);
	return decision == PILOT_UNKNOWN ? evaluate(once, bytes, len, access) : decision;
}

/* The preceding decisions validated both absolute keys. Inspect every rule,
 * including shadowed entries, other access types and the protected tree.
 */
bool pilot_has_child_policy(const struct pilot_policy *policy, const char *path)
{
	const u8 *cursor = policy->rules, *end = cursor + policy->bytes;
	size_t length = strlen(path);

	while (cursor < end) {
		const struct wire_rule *rule = (const struct wire_rule *)cursor;
		u32 len = le32_to_cpu(rule->length);

		if (len > length && same_or_child(rule->path, len, (const u8 *)path, length))
			return true;
		cursor = rule->path + len;
	}
	return false;
}

bool pilot_policy_allows_tree_move(const struct pilot_policy *base, const struct pilot_policy *once,
				   const char *path, const char *rename_to)
{
	/* With no rules below either key, every child inherits these decisions. */
	return pilot_decide(base, once, path, PILOT_READ) == PILOT_ALLOW &&
	       pilot_decide(base, once, path, PILOT_WRITE) == PILOT_ALLOW &&
	       pilot_decide(base, once, rename_to, PILOT_READ) == PILOT_ALLOW &&
	       pilot_decide(base, once, rename_to, PILOT_WRITE) == PILOT_ALLOW &&
	       pilot_decide(base, once, path, PILOT_MMAP) ==
		       pilot_decide(base, once, rename_to, PILOT_MMAP) &&
	       !pilot_has_child_policy(base, path) && !pilot_has_child_policy(base, rename_to) &&
	       !pilot_has_child_policy(once, path) && !pilot_has_child_policy(once, rename_to);
}
