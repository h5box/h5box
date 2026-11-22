/*
 * LVGL's configuration for lvgl-demo (tools/toolchain/build-lvgl.sh, docs/display.md): its Wayland driver drawing in
 * software into wl_shm buffers, the widgets demo, and as little else as that needs. What is not set here has LVGL's
 * default (src/lv_conf_internal.h). h5box's, Apache-2.0 OR MIT.
 */
#ifndef LV_CONF_H
#define LV_CONF_H

/* The buffers are XRGB8888, as the display takes them. */
#define LV_COLOR_FORMAT_DEFAULT LV_COLOR_FORMAT_XRGB8888

/* The C library's allocator, string and printf functions (not LVGL's TLSF and printf). */
#define LV_USE_STDLIB_MALLOC LV_STDLIB_CLIB
#define LV_USE_STDLIB_STRING LV_STDLIB_CLIB
#define LV_USE_STDLIB_SPRINTF LV_STDLIB_CLIB
#define LV_USE_OS LV_OS_NONE

/* A frame each 16 ms at most; the driver reads the display's events as often. */
#define LV_DEF_REFR_PERIOD 16

#define LV_USE_LOG 1
#define LV_LOG_LEVEL LV_LOG_LEVEL_WARN
#define LV_LOG_PRINTF 1
#define LV_LOG_USE_TIMESTAMP 0

/* Fonts: LVGL's built-in bitmap fonts. UNSCII 16 (public domain) alone by default; Montserrat with LVGL's symbols
 * (SIL Open Font License 1.1) when build-lvgl.sh is given LVGL_FONTS=montserrat. */
#ifdef H5BOX_LVGL_MONTSERRAT
#define LV_FONT_MONTSERRAT_12 1
#define LV_FONT_MONTSERRAT_14 1
#define LV_FONT_MONTSERRAT_16 1
#define LV_FONT_MONTSERRAT_18 1
#define LV_FONT_MONTSERRAT_20 1
#define LV_FONT_MONTSERRAT_24 1
#define LV_FONT_DEFAULT &lv_font_montserrat_14
#else
#define LV_FONT_MONTSERRAT_14 0
#define LV_FONT_UNSCII_16 1
#define LV_FONT_DEFAULT &lv_font_unscii_16
#endif

#define LV_USE_THEME_SIMPLE 0
#define LV_USE_THEME_MONO 0

/* The widgets the demo makes (and those they are made of); no others. */
#define LV_USE_ANIMIMG 0
#define LV_USE_ARCLABEL 0
#define LV_USE_CANVAS 0
#define LV_USE_IMAGEBUTTON 0
#define LV_USE_LED 0
#define LV_USE_LIST 0
#define LV_USE_MENU 0
#define LV_USE_MSGBOX 0
#define LV_USE_ROLLER 0
#define LV_USE_SPAN 0
#define LV_USE_SPINBOX 0
#define LV_USE_SPINNER 0
#define LV_USE_TABLE 0
#define LV_USE_TILEVIEW 0
#define LV_USE_WIN 0

#define LV_USE_WAYLAND 1
#define LV_WAYLAND_USE_SHM 1

#define LV_USE_DEMO_WIDGETS 1

#endif /* LV_CONF_H */
