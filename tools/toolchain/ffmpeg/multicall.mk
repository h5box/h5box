# Links ffmpeg and ffprobe into one program (see multicall.c). Read after
# FFmpeg's own Makefile, in its build directory, once that has built both:
#
#   make -f Makefile -f multicall.mk MULTICALL_C=.../multicall.c ffmpeg-multicall
#
# Only the files that define or use the names cmdutils.c expects from a tool
# are compiled again, under per-tool names; every other object is shared.

MC_RENAMED-ffmpeg  = fftools/ffmpeg.o fftools/ffmpeg_opt.o
MC_RENAMED-ffprobe = fftools/ffprobe.o
# main has no prototype, which FFmpeg's flags make an error once it has another name.
MC_RENAME = -Dmain=$(1)_main -Dprogram_name=$(1)_program_name \
            -Dprogram_birth_year=$(1)_program_birth_year -Dshow_help_default=$(1)_show_help_default \
            -Wno-missing-prototypes

MC_OBJS = $(sort $(filter-out $(MC_RENAMED-ffmpeg) $(MC_RENAMED-ffprobe),$(OBJS-ffmpeg) $(OBJS-ffprobe))) \
          $(MC_RENAMED-ffmpeg:%=multicall/ffmpeg/%) $(MC_RENAMED-ffprobe:%=multicall/ffprobe/%) \
          multicall/multicall.o

multicall/ffmpeg/%.o: %.c
	@mkdir -p $(@D)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(call MC_RENAME,ffmpeg) $(CC_C) $(CC_O) $<

multicall/ffprobe/%.o: %.c
	@mkdir -p $(@D)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(call MC_RENAME,ffprobe) $(CC_C) $(CC_O) $<

multicall/multicall.o: $(MULTICALL_C)
	@mkdir -p $(@D)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(CC_C) $(CC_O) $<

# Stripped of names, keeping target_features: tools/prepare-wasm.mjs goes by
# it (SIMD, exception handling).
ffmpeg-multicall$(EXESUF): $(MC_OBJS) $(FF_DEP_LIBS)
	$(call LINK,$(LDFLAGS) $(LDEXEFLAGS) $(LD_O) $(MC_OBJS) $(FF_EXTRALIBS))
	$(STRIP) --keep-section=target_features $@
