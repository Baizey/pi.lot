/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_OPERATION_H
#define PILOT_KERNEL_OPERATION_H

#include <linux/ioctl.h>
#include <linux/types.h>

/* Fixed native ABI shared only by the x86-64 guest and its controller.
 * No worker paths, descriptor numbers or user pointers in the message.
 */
enum { PILOT_OPERATION = 3, PILOT_CHMOD = 1, PILOT_CHOWN = 2 };
enum { PILOT_SET_UID = 1, PILOT_SET_GID = 2 };

struct pilot_ticket {
	__u32 type, length;
	__u64 id;
	__u32 operation, value;
};

struct pilot_receipt {
	__u64 id;
	__s32 status;
	__u32 reserved;
};

#define PILOT_ENABLE _IO('p', 1)
#define PILOT_CLAIM _IOW('p', 2, struct pilot_ticket)
#define PILOT_COMPLETE _IOW('p', 3, struct pilot_receipt)
#endif
