// The time the files of an image have when $SOURCE_DATE_EPOCH does not say another (docs/images.md): 2000-01-01
// 00:00:00 UTC. Not 0: Python's zipfile refuses files from before 1980 (a box's own library cannot be zipped), and a
// date a day or two after 1980-01-01 would be before it in a time zone west of Greenwich. The font caches of the data
// packages (tools/toolchain/font-caches.mjs) are made for directories of this time: fontconfig takes a cache only of
// a directory of the time it was made for.

export const IMAGE_EPOCH = 946684800;

/** The seconds an image's entries are dated: $SOURCE_DATE_EPOCH, else IMAGE_EPOCH. */
export const imageSeconds = () => Number(process.env.SOURCE_DATE_EPOCH ?? IMAGE_EPOCH);
