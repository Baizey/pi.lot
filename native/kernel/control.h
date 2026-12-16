/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_CONTROL_H
#define PILOT_KERNEL_CONTROL_H

struct super_block;

int pilot_control_start(void);
void pilot_control_stop(void);
int pilot_attach(struct super_block *sb, const char *data);
void pilot_detach(struct super_block *sb);
int pilot_authorize(struct super_block *sb, const char *path);
bool pilot_read_allowed(struct super_block *sb, const char *path);

#endif
