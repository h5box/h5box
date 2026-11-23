// The interfaces the display speaks, at the versions it offers: their requests and events in order (the opcode
// is the place), each argument's type, the interface of objects and new ids, and the version a message came in.
// Written by hand from the protocol descriptions, keeping only what is used:
//
//   wayland.xml of Wayland 1.24.0 (wl_*), whose notice follows:
//
//     Copyright © 2008-2011 Kristian Høgsberg
//     Copyright © 2010-2011 Intel Corporation
//     Copyright © 2012-2013 Collabora, Ltd.
//
//   xdg-shell.xml of wayland-protocols 1.45 (xdg_*), whose notice follows:
//
//     Copyright © 2008-2013 Kristian Høgsberg
//     Copyright © 2013      Rafael Antognolli
//     Copyright © 2013      Jasper St. Pierre
//     Copyright © 2010-2013 Intel Corporation
//     Copyright © 2015-2017 Samsung Electronics Co., Ltd
//     Copyright © 2015-2017 Red Hat Inc.
//
//   xdg-decoration-unstable-v1.xml of wayland-protocols 1.45 (zxdg_*decoration*), whose notice follows:
//
//     Copyright © 2018 Simon Ser
//
//   cursor-shape-v1.xml of wayland-protocols 1.45 (wp_cursor_shape_*), whose notice follows:
//
//     Copyright 2018 The Chromium Authors
//     Copyright 2023 Simon Ser
//
//   viewporter.xml of wayland-protocols 1.45 (wp_viewporter, wp_viewport), whose notice follows:
//
//     Copyright © 2013-2016 Collabora, Ltd.
//
//   fractional-scale-v1.xml of wayland-protocols 1.45 (wp_fractional_scale_*), whose notice follows:
//
//     Copyright © 2022 Kenny Levinsen
//
//   relative-pointer-unstable-v1.xml and pointer-constraints-unstable-v1.xml of wayland-protocols 1.45
//   (zwp_relative_pointer_*, zwp_pointer_constraints_v1, zwp_locked_pointer_v1, zwp_confined_pointer_v1), whose
//   notices follow (the same in both):
//
//     Copyright © 2014      Jonas Ådahl
//     Copyright © 2015      Red Hat Inc.
//
//   idle-inhibit-unstable-v1.xml of wayland-protocols 1.45 (zwp_idle_inhibit_manager_v1, zwp_idle_inhibitor_v1),
//   whose notice follows:
//
//     Copyright © 2015 Samsung Electronics Co., Ltd
//
//   (h5box_gpu_v1 and h5box_gpu_surface_v1 are h5box's own: tools/toolchain/gles/h5box-gpu-v1.xml.)
//
//   text-input-unstable-v3.xml of wayland-protocols 1.45 (zwp_text_input_*v3), whose notice follows, with its own
//   permission:
//
//     Copyright © 2012, 2013 Intel Corporation
//     Copyright © 2015, 2016 Jan Arne Petersen
//     Copyright © 2017, 2018 Red Hat, Inc.
//     Copyright © 2018       Purism SPC
//
//     Permission to use, copy, modify, distribute, and sell this software and its documentation for any purpose is
//     hereby granted without fee, provided that the above copyright notice appear in all copies and that both that
//     copyright notice and this permission notice appear in supporting documentation, and that the name of the
//     copyright holders not be used in advertising or publicity pertaining to distribution of the software without
//     specific, written prior permission.  The copyright holders make no representations about the suitability of
//     this software for any purpose.  It is provided "as is" without express or implied warranty.
//
//     THE COPYRIGHT HOLDERS DISCLAIM ALL WARRANTIES WITH REGARD TO THIS SOFTWARE, INCLUDING ALL IMPLIED WARRANTIES OF
//     MERCHANTABILITY AND FITNESS, IN NO EVENT SHALL THE COPYRIGHT HOLDERS BE LIABLE FOR ANY SPECIAL, INDIRECT OR
//     CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
//     ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
//     PERFORMANCE OF THIS SOFTWARE.
//
//   The other nine carry the same permission:
//
//     Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
//     associated documentation files (the "Software"), to deal in the Software without restriction, including
//     without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//     copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
//     following conditions:
//
//     The above copyright notice and this permission notice (including the next paragraph) shall be included in
//     all copies or substantial portions of the Software.
//
//     THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
//     TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
//     THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
//     CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
//     DEALINGS IN THE SOFTWARE.
//
// Format: an interface line "name version"; then its requests ("> name") and events ("< name"), each followed by
// its arguments: i int, u uint, f fixed, s string, o object, n new id, a array, h file descriptor; "?" before
// s or o: it may be null; ":interface" after o or n. "@N" after a name: since version N. A new id without an
// interface (wl_registry.bind) comes after the interface's name and version, as on the wire.

export const PROTOCOL = `
wl_display 1
> sync n:wl_callback
> get_registry n:wl_registry
< error o u s
< delete_id u
wl_registry 1
> bind u s u n
< global u s u
< global_remove u
wl_callback 1
< done u
wl_compositor 4
> create_surface n:wl_surface
> create_region n:wl_region
wl_shm_pool 1
> create_buffer n:wl_buffer i i i i u
> destroy
> resize i
wl_shm 1
> create_pool n:wl_shm_pool h i
< format u
wl_buffer 1
> destroy
< release
wl_region 1
> destroy
> add i i i i
> subtract i i i i
wl_subcompositor 1
> destroy
> get_subsurface n:wl_subsurface o:wl_surface o:wl_surface
wl_subsurface 1
> destroy
> set_position i i
> place_above o:wl_surface
> place_below o:wl_surface
> set_sync
> set_desync
wl_surface 4
> destroy
> attach ?o:wl_buffer i i
> damage i i i i
> frame n:wl_callback
> set_opaque_region ?o:wl_region
> set_input_region ?o:wl_region
> commit
> set_buffer_transform@2 i
> set_buffer_scale@3 i
> damage_buffer@4 i i i i
< enter o
< leave o
wl_seat 5
> get_pointer n:wl_pointer
> get_keyboard n:wl_keyboard
> get_touch n:wl_touch
> release@5
< capabilities u
< name@2 s
wl_pointer 5
> set_cursor u ?o:wl_surface i i
> release@3
< enter u o f f
< leave u o
< motion u f f
< button u u u u
< axis u u f
< frame@5
< axis_source@5 u
< axis_stop@5 u u
< axis_discrete@5 u i
wl_keyboard 5
> release@3
< keymap u h u
< enter u o a
< leave u o
< key u u u u
< modifiers u u u u u
< repeat_info@4 i i
wl_touch 5
> release@3
wl_output 3
> release@3
< geometry i i i i i s s i
< mode u i i i
< done@2
< scale@2 i
xdg_wm_base 3
> destroy
> create_positioner n:xdg_positioner
> get_xdg_surface n:xdg_surface o:wl_surface
> pong u
< ping u
xdg_positioner 3
> destroy
> set_size i i
> set_anchor_rect i i i i
> set_anchor u
> set_gravity u
> set_constraint_adjustment u
> set_offset i i
> set_reactive@3
> set_parent_size@3 i i
> set_parent_configure@3 u
xdg_surface 3
> destroy
> get_toplevel n:xdg_toplevel
> get_popup n:xdg_popup ?o:xdg_surface o:xdg_positioner
> set_window_geometry i i i i
> ack_configure u
< configure u
xdg_toplevel 3
> destroy
> set_parent ?o:xdg_toplevel
> set_title s
> set_app_id s
> show_window_menu o:wl_seat u i i
> move o:wl_seat u
> resize o:wl_seat u u
> set_max_size i i
> set_min_size i i
> set_maximized
> unset_maximized
> set_fullscreen ?o:wl_output
> unset_fullscreen
> set_minimized
< configure i i a
< close
xdg_popup 3
> destroy
> grab o:wl_seat u
> reposition@3 o:xdg_positioner u
< configure i i i i
< popup_done
< repositioned@3 u
wl_data_offer 3
> accept u ?s
> receive s h
> destroy
> finish@3
> set_actions@3 u u
< offer s
< source_actions@3 u
< action@3 u
wl_data_source 3
> offer s
> destroy
> set_actions@3 u
< target ?s
< send s h
< cancelled
< dnd_drop_performed@3
< dnd_finished@3
< action@3 u
wl_data_device 3
> start_drag ?o:wl_data_source o:wl_surface ?o:wl_surface u
> set_selection ?o:wl_data_source u
> release@2
< data_offer n:wl_data_offer
< enter u o:wl_surface f f ?o:wl_data_offer
< leave
< motion u f f
< drop
< selection ?o:wl_data_offer
wl_data_device_manager 3
> create_data_source n:wl_data_source
> get_data_device n:wl_data_device o:wl_seat
zxdg_decoration_manager_v1 1
> destroy
> get_toplevel_decoration n:zxdg_toplevel_decoration_v1 o:xdg_toplevel
zxdg_toplevel_decoration_v1 1
> destroy
> set_mode u
> unset_mode
< configure u
wp_cursor_shape_manager_v1 1
> destroy
> get_pointer n:wp_cursor_shape_device_v1 o:wl_pointer
> get_tablet_tool_v2 n:wp_cursor_shape_device_v1 o:zwp_tablet_tool_v2
wp_cursor_shape_device_v1 1
> destroy
> set_shape u u
wp_viewporter 1
> destroy
> get_viewport n:wp_viewport o:wl_surface
wp_viewport 1
> destroy
> set_source f f f f
> set_destination i i
wp_fractional_scale_manager_v1 1
> destroy
> get_fractional_scale n:wp_fractional_scale_v1 o:wl_surface
wp_fractional_scale_v1 1
> destroy
< preferred_scale u
zwp_relative_pointer_manager_v1 1
> destroy
> get_relative_pointer n:zwp_relative_pointer_v1 o:wl_pointer
zwp_relative_pointer_v1 1
> destroy
< relative_motion u u f f f f
zwp_pointer_constraints_v1 1
> destroy
> lock_pointer n:zwp_locked_pointer_v1 o:wl_surface o:wl_pointer ?o:wl_region u
> confine_pointer n:zwp_confined_pointer_v1 o:wl_surface o:wl_pointer ?o:wl_region u
zwp_locked_pointer_v1 1
> destroy
> set_cursor_position_hint f f
> set_region ?o:wl_region
< locked
< unlocked
zwp_confined_pointer_v1 1
> destroy
> set_region ?o:wl_region
< confined
< unconfined
zwp_text_input_manager_v3 1
> destroy
> get_text_input n:zwp_text_input_v3 o:wl_seat
zwp_text_input_v3 1
> destroy
> enable
> disable
> set_surrounding_text s i i
> set_text_change_cause u
> set_content_type u u
> set_cursor_rectangle i i i i
> commit
< enter o
< leave o
< preedit_string ?s i i
< commit_string ?s
< delete_surrounding_text u u
< done u
h5box_gpu_v1 1
> destroy
> get_surface n:h5box_gpu_surface_v1 o:wl_surface u
h5box_gpu_surface_v1 1
> destroy
> create_buffer n:wl_buffer i i
zwp_idle_inhibit_manager_v1 1
> destroy
> create_inhibitor n:zwp_idle_inhibitor_v1 o:wl_surface
zwp_idle_inhibitor_v1 1
> destroy
`;

/** The globals the display offers, by interface and version (what wl_registry announces). */
export const GLOBALS: [string, number][] = [
  ['wl_compositor', 4],
  ['wl_shm', 1],
  ['wl_seat', 5],
  ['wl_output', 3],
  ['xdg_wm_base', 3],
  ['zxdg_decoration_manager_v1', 1],
  ['wl_data_device_manager', 3],
  ['wl_subcompositor', 1],
  ['wp_cursor_shape_manager_v1', 1],
  ['wp_viewporter', 1],
  ['wp_fractional_scale_manager_v1', 1],
  // Only where processes have GPU workers (DisplayHost.gpu).
  ['h5box_gpu_v1', 1],
  ['zwp_relative_pointer_manager_v1', 1],
  ['zwp_pointer_constraints_v1', 1],
  ['zwp_text_input_manager_v3', 1],
  ['zwp_idle_inhibit_manager_v1', 1],
];

/** wp_cursor_shape_device_v1's shapes (1 to 34 at version 1) are CSS's cursors, by name: the shape's value is its place here. */
export const CURSOR_SHAPES = `default context-menu help pointer progress wait cell crosshair text vertical-text alias copy move no-drop
  not-allowed grab grabbing e-resize n-resize ne-resize nw-resize s-resize se-resize sw-resize w-resize ew-resize ns-resize
  nesw-resize nwse-resize col-resize row-resize all-scroll zoom-in zoom-out`.split(/\s+/);

/** Error codes, by interface (the enums named error). */
export const ERR = {
  display: { invalidObject: 0, invalidMethod: 1, noMemory: 2, implementation: 3 },
  shm: { invalidFormat: 0, invalidStride: 1, invalidFd: 2 },
  surface: { invalidScale: 0, invalidTransform: 1 },
  seat: { missingCapability: 0 },
  pointer: { role: 0 },
  wmBase: { role: 0, notTheTopmostPopup: 2, invalidPopupParent: 3, invalidSurfaceState: 4, invalidPositioner: 5 },
  positioner: { invalidInput: 0 },
  xdgSurface: { notConstructed: 1, alreadyConstructed: 2, unconfiguredBuffer: 3 },
  toplevel: { invalidResizeEdge: 0, invalidSize: 2 },
  popup: { invalidGrab: 0 },
  decoration: { unconfiguredBuffer: 0, alreadyConstructed: 1, invalidMode: 3 },
  dataOffer: { invalidFinish: 0, invalidActionMask: 1, invalidAction: 2, invalidOffer: 3 },
  dataSource: { invalidActionMask: 0, invalidSource: 1 },
  dataDevice: { usedSource: 1 },
  subcompositor: { badSurface: 0, badParent: 1 },
  subsurface: { badSurface: 0 },
  cursorShape: { invalidShape: 1 },
  viewporter: { viewportExists: 0 },
  viewport: { badValue: 0, badSize: 1, outOfBuffer: 2, noSurface: 3 },
  fractionalScale: { exists: 0 },
  constraints: { alreadyConstrained: 1 },
  gpu: { surfaceExists: 0, noGpu: 1 },
  gpuSurface: { invalidSize: 0 },
} as const;
