/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef PILOT_RO_FS_H
#define PILOT_RO_FS_H

#include <linux/path.h>

struct pilot_mount {
	struct pilot_control *control;
	struct path root;
	struct path source;
};

#endif
