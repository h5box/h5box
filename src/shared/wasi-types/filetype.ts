// WASI's filetype (wasi_types.h): `import * as FT`, a module of constants as errno.ts says.

export const UNKNOWN = 0, BLOCK_DEVICE = 1, CHARACTER_DEVICE = 2, DIRECTORY = 3, REGULAR_FILE = 4, SOCKET_DGRAM = 5,
  SOCKET_STREAM = 6, SYMBOLIC_LINK = 7;
