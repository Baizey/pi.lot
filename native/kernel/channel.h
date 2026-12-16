/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_CHANNEL_H
#define PILOT_KERNEL_CHANNEL_H

#include <linux/kref.h>
#include <linux/mutex.h>
#include <linux/wait.h>

#include "operation.h"

enum pilot_phase { IDLE, QUEUED, DELIVERED, CLAIMED, DONE };

struct pilot_operation {
	struct pilot_ticket ticket;
	struct pilot_node *node;
	u64 base, once;
	enum pilot_phase phase;
	int status;
};

struct pilot_control {
	struct kref refs;
	struct mutex lock;
	struct mutex misses;
	struct mutex operations;
	wait_queue_head_t wait;
	bool attached, closed;
	struct pilot_policy *base, *once;
	struct list_head events;
	size_t queued;
	u64 sequence, pending;
	bool delivered, approved;
	bool editable;
	struct pid *broker;
	struct pilot_operation operation;
};

void pilot_shutdown_locked(struct pilot_control *ctl);
void pilot_broker_closed_locked(struct pilot_control *ctl);
long pilot_control_ioctl(struct file *file, unsigned int cmd, unsigned long arg);
#endif
