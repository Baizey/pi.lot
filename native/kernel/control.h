/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_CONTROL_H
#define PILOT_KERNEL_CONTROL_H

#include "policy.h"

struct super_block;
struct inode;

int pilot_control_start(void);
void pilot_control_stop(void);
int pilot_attach(struct super_block *sb, const char *data);
void pilot_detach(struct super_block *sb);
int pilot_authorize(struct super_block *sb, const char *path, enum pilot_access access);
bool pilot_allowed(struct super_block *sb, const char *path, enum pilot_access access);
bool pilot_private_allowed(struct super_block *sb, const char *path);
bool pilot_read_write_allowed(struct super_block *sb, const char *path, const char *rename_to);
bool pilot_tree_move_allowed(struct super_block *sb, const char *path, const char *rename_to);
bool pilot_link_allowed(struct super_block *sb, const char *path, const char *target);
int pilot_dispatch(struct inode *inode, u32 operation, u32 value);
int pilot_begin_name_change(void);
void pilot_end_name_change(void);

#endif
