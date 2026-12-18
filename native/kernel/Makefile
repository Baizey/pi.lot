obj-m := pilot_ro.o
pilot_ro-y := fs.o edit.o xattrs.o statfs.o control.o operation.o policy.o

# Only the separate guest experiment registers writable and executable views.
ifeq ($(PILOT_EXPERIMENT),1)
CFLAGS_fs.o += -DPILOT_EXPERIMENT=1
endif
