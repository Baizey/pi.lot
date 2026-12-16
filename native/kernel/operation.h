/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_KERNEL_OPERATION_H
#define PILOT_KERNEL_OPERATION_H

#include <linux/ioctl.h>
#include <linux/types.h>

/* Fixed native ABI shared only by the x86-64 guest and its controller.
 * The event carries no path or descriptor number.
 */
enum { PILOT_OPERATION = 3, PILOT_CHMOD = 1, PILOT_CHOWN = 2, PILOT_RMDIR = 3 };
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

/* Rmdir needs the exact parent and one component from the kernel's key.
 * Only ticket is input. The return value pins the child as for chmod.
 */
struct pilot_removal {
	struct pilot_ticket ticket;
	__s32 parent;
	char leaf[256];
};

#define PILOT_ENABLE _IO('p', 1)
#define PILOT_CLAIM _IOW('p', 2, struct pilot_ticket)
#define PILOT_COMPLETE _IOW('p', 3, struct pilot_receipt)
#define PILOT_CLAIM_REMOVAL _IOWR('p', 4, struct pilot_removal)
#endif
