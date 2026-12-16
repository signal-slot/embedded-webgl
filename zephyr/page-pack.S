/* What main.cpp runs, in the image (there is no file system).
 * Each is <name>, ended by a zero byte, with its length in <name>_size.
 * A preprocessor macro, not a .macro: those strip the quotes off the path. */
#define EMBED(name, path) \
	.section .rodata.name, "a"; \
	.global name; \
	.global name##_size; \
	.balign 16; \
name: \
	.incbin path; \
name##_end: \
	.byte 0; \
	.balign 8; \
name##_size: \
	.quad name##_end - name

EMBED(ewgl_page, PAGE_JS)
EMBED(ewgl_page_pack, PAGE_PACK)
