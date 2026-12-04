// toolbox: a small multi-call binary with a shell and the usual core utilities.
//
// It exists so that a box is usable as soon as it boots, before any real
// distribution (busybox, bash, coreutils built against a full libc) is
// installed. Every applet talks to the kernel through plain Linux syscalls.
//
// Applets are selected by the name the program is invoked as (argv[0]), so
// /bin/ls, /bin/cat, ... are all symlinks to /bin/toolbox.

#include "wali.h"

// --- helpers ---------------------------------------------------------------------

static const char *errstr(i64 err) {
  switch (-err) {
    case 1: return "Operation not permitted";
    case ENOENT: return "No such file or directory";
    case 3: return "No such process";
    case EINTR: return "Interrupted system call";
    case 5: return "Input/output error";
    case 6: return "No such device or address";
    case 7: return "Argument list too long";
    case 8: return "Exec format error";
    case EBADF: return "Bad file descriptor";
    case ECHILD: return "No child processes";
    case EAGAIN: return "Resource temporarily unavailable";
    case 12: return "Cannot allocate memory";
    case 13: return "Permission denied";
    case 14: return "Bad address";
    case 16: return "Device or resource busy";
    case EEXIST: return "File exists";
    case 18: return "Invalid cross-device link";
    case 19: return "No such device";
    case ENOTDIR: return "Not a directory";
    case EISDIR: return "Is a directory";
    case EINVAL: return "Invalid argument";
    case 23: return "Too many open files in system";
    case 24: return "Too many open files";
    case 25: return "Inappropriate ioctl for device";
    case 26: return "Text file busy";
    case 27: return "File too large";
    case 28: return "No space left on device";
    case 29: return "Illegal seek";
    case 30: return "Read-only file system";
    case 31: return "Too many links";
    case EPIPE: return "Broken pipe";
    case 34: return "Numerical result out of range";
    case 36: return "File name too long";
    case 38: return "Function not implemented";
    case ENOTEMPTY: return "Directory not empty";
    case 40: return "Too many levels of symbolic links";
    case 95: return "Operation not supported";
    case EADDRINUSE: return "Address already in use";
    case ENETUNREACH: return "Network is unreachable";
    case 104: return "Connection reset by peer";
    case ENOTCONN: return "Transport endpoint is not connected";
    case 110: return "Connection timed out";
    case ECONNREFUSED: return "Connection refused";
    default: {
      // Like glibc: "Unknown error N".
      static char unknown[32] = "Unknown error ";
      char digits[20];
      int n = 0;
      u64 v = err < 0 ? (u64)-err : (u64)err;
      do digits[n++] = (char)('0' + v % 10);
      while (v /= 10);
      char *p = unknown + 14;
      while (n) *p++ = digits[--n];
      *p = 0;
      return unknown;
    }
  }
}

static const char *prog = "toolbox";

static int fail(const char *what, i64 err) {
  eprint("%s: %s: %s\n", prog, what, errstr(err));
  return 1;
}

static i64 parse_int(const char *s) {
  i64 v = 0;
  int neg = 0;
  if (*s == '-') neg = 1, s++;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return neg ? -v : v;
}

static int is_digits(const char *s) {
  if (!*s) return 0;
  for (; *s; s++)
    if (*s < '0' || *s > '9') return 0;
  return 1;
}

static char lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c + 32) : c; }

static char *strdup_(const char *s) {
  usize n = strlen(s) + 1;
  char *d = alloc(n);
  memcpy(d, s, n);
  return d;
}

static char *join3(const char *a, const char *b, const char *c) {
  usize la = strlen(a), lb = strlen(b), lc = strlen(c);
  char *d = alloc(la + lb + lc + 1);
  memcpy(d, a, la);
  memcpy(d + la, b, lb);
  memcpy(d + la + lb, c, lc + 1);
  return d;
}

static char *path_join(const char *dir, const char *name) {
  usize n = strlen(dir);
  return join3(dir, n && dir[n - 1] == '/' ? "" : "/", name);
}

// Reads a whole file descriptor into memory.
static char *slurp(int fd, usize *len_out) {
  usize cap = 65536, len = 0;
  char *buf = alloc(cap);
  for (;;) {
    if (len == cap) {
      char *bigger = alloc(cap * 2);
      memcpy(bigger, buf, len);
      buf = bigger;
      cap *= 2;
    }
    i64 n = sys_read(fd, buf + len, cap - len);
    if (n <= 0) break;
    len += (usize)n;
  }
  *len_out = len;
  return buf;
}

static void write_all(int fd, const char *buf, usize len) {
  while (len) {
    i64 n = sys_write(fd, buf, len);
    if (n <= 0) return;
    buf += n;
    len -= (usize)n;
  }
}

// Lists a directory's entries (sorted), excluding "." and "..".
static char **list_dir(const char *path, int *count_out, i64 *err_out) {
  int fd = (int)sys_open(path, O_RDONLY | O_DIRECTORY, 0);
  if (fd < 0) {
    *err_out = fd;
    return NULL;
  }
  int cap = 64, count = 0;
  char **names = alloc((usize)cap * sizeof(char *));
  char buf[2048];
  i64 n;
  while ((n = sys_getdents64(fd, buf, sizeof buf)) > 0) {
    for (i64 pos = 0; pos < n;) {
      struct kdirent *d = (struct kdirent *)(buf + pos);
      pos += d->reclen;
      if (!strcmp(d->name, ".") || !strcmp(d->name, "..")) continue;
      if (count == cap) {
        char **bigger = alloc((usize)cap * 2 * sizeof(char *));
        memcpy(bigger, names, (usize)cap * sizeof(char *));
        names = bigger;
        cap *= 2;
      }
      names[count++] = strdup_(d->name);
    }
  }
  sys_close(fd);
  for (int i = 1; i < count; i++) {
    char *key = names[i];
    int j = i - 1;
    while (j >= 0 && strcmp(names[j], key) > 0) names[j + 1] = names[j], j--;
    names[j + 1] = key;
  }
  *count_out = count;
  return names;
}

// --- file utilities -----------------------------------------------------------------

static int cmd_echo(int argc, char **argv) {
  int i = 1, newline = 1;
  if (argc > 1 && !strcmp(argv[1], "-n")) newline = 0, i = 2;
  for (int first = 1; i < argc; i++, first = 0) {
    if (!first) emit(' ');
    for (const char *s = argv[i]; *s; s++) emit(*s);
  }
  if (newline) emit('\n');
  flush();
  return 0;
}

static int copy_fd(int in, int out) {
  char buf[16384];
  i64 n;
  while ((n = sys_read(in, buf, sizeof buf)) > 0) write_all(out, buf, (usize)n);
  return n < 0 ? 1 : 0;
}

static int cmd_cat(int argc, char **argv) {
  if (argc < 2) return copy_fd(0, 1);
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    int fd = !strcmp(argv[i], "-") ? 0 : (int)sys_open(argv[i], O_RDONLY, 0);
    if (fd < 0) {
      rc = fail(argv[i], fd);
      continue;
    }
    rc |= copy_fd(fd, 1);
    if (fd) sys_close(fd);
  }
  return rc;
}

static void mode_string(u32 mode, char *out) {
  u32 type = mode & S_IFMT;
  out[0] = type == S_IFDIR ? 'd' : type == S_IFLNK ? 'l' : type == S_IFCHR ? 'c' : type == S_IFIFO ? 'p' : '-';
  const char *bits = "rwxrwxrwx";
  for (int i = 0; i < 9; i++) out[1 + i] = mode & (0400u >> i) ? bits[i] : '-';
  out[10] = 0;
}

static void pad_num(i64 v, int width) {
  char tmp[24];
  int n = 0;
  do tmp[n++] = (char)('0' + v % 10), v /= 10;
  while (v);
  for (int i = n; i < width; i++) emit(' ');
  while (n) emit(tmp[--n]);
}

static void ls_entry(const char *dir, const char *name, int longfmt, int color) {
  struct kstat st;
  char *full = dir ? path_join(dir, name) : (char *)name;
  i64 r = sys_lstat(full, &st);
  u32 type = r == 0 ? st.mode & S_IFMT : 0;
  if (longfmt && r == 0) {
    char m[12];
    mode_string(st.mode, m);
    for (char *p = m; *p; p++) emit(*p);
    pad_num((i64)st.nlink, 3);
    emit(' ');
    pad_num(st.size, 9);
    emit(' ');
  }
  const char *c = !color ? "" : type == S_IFDIR ? "\033[1;34m" : type == S_IFLNK ? "\033[1;36m" : (st.mode & 0111) ? "\033[1;32m" : "";
  for (const char *p = c; *p; p++) emit(*p);
  for (const char *p = name; *p; p++) emit(*p);
  if (*c) for (const char *p = "\033[0m"; *p; p++) emit(*p);
  if (longfmt && type == S_IFLNK) {
    char target[256];
    i64 n = sys_readlink(full, target, sizeof target - 1);
    if (n > 0) {
      target[n] = 0;
      for (const char *p = " -> "; *p; p++) emit(*p);
      for (const char *p = target; *p; p++) emit(*p);
    }
  }
}

static int cmd_ls(int argc, char **argv) {
  int longfmt = 0, all = 0, npaths = 0, rc = 0;
  char *paths[64];
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-' && argv[i][1]) {
      for (char *f = argv[i] + 1; *f; f++) {
        if (*f == 'l') longfmt = 1;
        else if (*f == 'a') all = 1;
      }
    } else if (npaths < 64) paths[npaths++] = argv[i];
  }
  if (!npaths) paths[npaths++] = ".";
  struct ktermios tio;
  int tty = sys_ioctl(1, TCGETS, &tio) == 0;
  for (int p = 0; p < npaths; p++) {
    struct kstat st;
    i64 r = sys_stat(paths[p], &st);
    if (r < 0) r = sys_lstat(paths[p], &st);
    if (r < 0) {
      rc = fail(paths[p], r);
      continue;
    }
    if ((st.mode & S_IFMT) != S_IFDIR) {
      ls_entry(NULL, paths[p], longfmt, tty);
      emit('\n');
      continue;
    }
    if (npaths > 1) print("%s:\n", paths[p]);
    int count = 0;
    i64 err = 0;
    char **names = list_dir(paths[p], &count, &err);
    if (!names) {
      rc = fail(paths[p], err);
      continue;
    }
    int shown = 0;
    for (int i = 0; i < count; i++) {
      if (!all && names[i][0] == '.') continue;
      if (shown && !longfmt && tty) emit(' '), emit(' ');
      ls_entry(paths[p], names[i], longfmt, tty);
      if (longfmt || !tty) emit('\n');
      shown++;
    }
    if (shown && !longfmt && tty) emit('\n');
  }
  flush();
  return rc;
}

static int mkdir_p(const char *path) {
  char *copy = strdup_(path);
  for (char *p = copy + 1; *p; p++) {
    if (*p != '/') continue;
    *p = 0;
    sys_mkdir(copy, 0755);
    *p = '/';
  }
  i64 r = sys_mkdir(copy, 0755);
  return r == 0 || r == -EEXIST ? 0 : (int)r;
}

static int cmd_mkdir(int argc, char **argv) {
  int parents = 0, rc = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-p")) {
      parents = 1;
      continue;
    }
    i64 r = parents ? mkdir_p(argv[i]) : sys_mkdir(argv[i], 0755);
    if (r < 0) rc = fail(argv[i], r);
  }
  return rc;
}

static i64 remove_tree(const char *path) {
  struct kstat st;
  i64 r = sys_lstat(path, &st);
  if (r < 0) return r;
  if ((st.mode & S_IFMT) != S_IFDIR) return sys_unlink(path);
  int count = 0;
  i64 err = 0;
  char **names = list_dir(path, &count, &err);
  if (!names) return err;
  for (int i = 0; i < count; i++) {
    r = remove_tree(path_join(path, names[i]));
    if (r < 0) return r;
  }
  return sys_rmdir(path);
}

static int cmd_rm(int argc, char **argv) {
  int recursive = 0, force = 0, rc = 0;
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-' && argv[i][1]) {
      for (char *f = argv[i] + 1; *f; f++) {
        if (*f == 'r' || *f == 'R') recursive = 1;
        else if (*f == 'f') force = 1;
      }
      continue;
    }
    i64 r = recursive ? remove_tree(argv[i]) : sys_unlink(argv[i]);
    if (r < 0 && !(force && r == -ENOENT)) rc = fail(argv[i], r);
  }
  return rc;
}

static int cmd_rmdir(int argc, char **argv) {
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    i64 r = sys_rmdir(argv[i]);
    if (r < 0) rc = fail(argv[i], r);
  }
  return rc;
}

static const char *base_name(const char *path) {
  const char *slash = NULL;
  for (const char *p = path; *p; p++)
    if (*p == '/' && p[1]) slash = p;
  return slash ? slash + 1 : path;
}

static int is_dir(const char *path) {
  struct kstat st;
  return sys_stat(path, &st) == 0 && (st.mode & S_IFMT) == S_IFDIR;
}

static i64 copy_file(const char *src, const char *dst) {
  struct kstat st;
  int in = (int)sys_open(src, O_RDONLY, 0);
  if (in < 0) return in;
  sys_fstat(in, &st);
  int out = (int)sys_open(dst, O_WRONLY | O_CREAT | O_TRUNC, (int)(st.mode & 0777));
  if (out < 0) {
    sys_close(in);
    return out;
  }
  copy_fd(in, out);
  sys_close(in);
  sys_close(out);
  return 0;
}

static i64 copy_tree(const char *src, const char *dst) {
  if (!is_dir(src)) return copy_file(src, dst);
  i64 r = sys_mkdir(dst, 0755);
  if (r < 0 && r != -EEXIST) return r;
  int count = 0;
  i64 err = 0;
  char **names = list_dir(src, &count, &err);
  if (!names) return err;
  for (int i = 0; i < count; i++) {
    r = copy_tree(path_join(src, names[i]), path_join(dst, names[i]));
    if (r < 0) return r;
  }
  return 0;
}

static int cmd_cp_mv(int argc, char **argv, int move) {
  int recursive = 0, n = 0;
  char *args[64];
  for (int i = 1; i < argc && n < 64; i++) {
    if (argv[i][0] == '-' && argv[i][1]) {
      if (argv[i][1] == 'r' || argv[i][1] == 'R' || argv[i][1] == 'a') recursive = 1;
    } else args[n++] = argv[i];
  }
  if (n < 2) {
    eprint("usage: %s SOURCE... DEST\n", prog);
    return 2;
  }
  char *dest = args[n - 1];
  int dest_is_dir = is_dir(dest);
  if (n > 2 && !dest_is_dir) return fail(dest, -ENOTDIR);
  int rc = 0;
  for (int i = 0; i < n - 1; i++) {
    char *target = dest_is_dir ? path_join(dest, base_name(args[i])) : dest;
    i64 r;
    if (move) {
      r = sys_rename(args[i], target);
      if (r == -18) { // EXDEV: copy then delete
        r = copy_tree(args[i], target);
        if (r == 0) r = remove_tree(args[i]);
      }
    } else if (is_dir(args[i]) && !recursive) {
      eprint("%s: -r not specified; omitting directory '%s'\n", prog, args[i]);
      rc = 1;
      continue;
    } else r = copy_tree(args[i], target);
    if (r < 0) rc = fail(args[i], r);
  }
  return rc;
}

static int cmd_ln(int argc, char **argv) {
  int symbolic = 0, force = 0, n = 0;
  char *args[2];
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-') {
      for (char *f = argv[i] + 1; *f; f++) {
        if (*f == 's') symbolic = 1;
        else if (*f == 'f') force = 1;
      }
    } else if (n < 2) args[n++] = argv[i];
  }
  if (n < 2) {
    eprint("usage: ln [-s] TARGET LINK\n");
    return 2;
  }
  char *link = is_dir(args[1]) ? path_join(args[1], base_name(args[0])) : args[1];
  if (force) sys_unlink(link);
  i64 r = symbolic ? sys_symlink(args[0], link) : sys_link(args[0], link);
  return r < 0 ? fail(link, r) : 0;
}

static int cmd_touch(int argc, char **argv) {
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    int fd = (int)sys_open(argv[i], O_WRONLY | O_CREAT, 0644);
    if (fd < 0) {
      rc = fail(argv[i], fd);
      continue;
    }
    sys_close(fd);
    sys_utimensat(AT_FDCWD, argv[i], NULL, 0);
  }
  return rc;
}

static int cmd_chmod(int argc, char **argv) {
  if (argc < 3) {
    eprint("usage: chmod MODE FILE...\n");
    return 2;
  }
  int mode = 0;
  for (char *p = argv[1]; *p >= '0' && *p <= '7'; p++) mode = mode * 8 + (*p - '0');
  if (!strcmp(argv[1], "+x")) mode = -1;
  int rc = 0;
  for (int i = 2; i < argc; i++) {
    int m = mode;
    if (m < 0) {
      struct kstat st;
      if (sys_stat(argv[i], &st) < 0) m = 0755;
      else m = (int)(st.mode & 07777) | 0111;
    }
    i64 r = sys_chmod(argv[i], m);
    if (r < 0) rc = fail(argv[i], r);
  }
  return rc;
}

static int cmd_pwd(void) {
  char buf[1024];
  if (sys_getcwd(buf, sizeof buf) < 0) return 1;
  print("%s\n", buf);
  return 0;
}

// --- text utilities -------------------------------------------------------------------

static int open_arg(const char *path) { return !path || !strcmp(path, "-") ? 0 : (int)sys_open(path, O_RDONLY, 0); }

static int cmd_head_tail(int argc, char **argv, int tail) {
  i64 lines = 10;
  const char *file = NULL;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-n") && i + 1 < argc) lines = parse_int(argv[++i]);
    else if (argv[i][0] == '-' && argv[i][1] >= '0' && argv[i][1] <= '9') lines = parse_int(argv[i] + 1);
    else file = argv[i];
  }
  int fd = open_arg(file);
  if (fd < 0) return fail(file, fd);
  if (!tail) {
    // Stream: stop reading as soon as enough lines have been seen, so that
    // "producer | head" terminates the producer.
    char chunk[4096];
    i64 seen = 0, n;
    while (seen < lines && (n = sys_read(fd, chunk, sizeof chunk)) > 0) {
      usize end = 0;
      while (end < (usize)n && seen < lines)
        if (chunk[end++] == '\n') seen++;
      write_all(1, chunk, end);
    }
    return 0;
  }
  usize len;
  char *buf = slurp(fd, &len);
  usize start = len;
  i64 seen = 0;
  while (start > 0) {
    if (buf[start - 1] == '\n' && start != len && ++seen > lines - 1) break;
    start--;
  }
  write_all(1, buf + start, len - start);
  return 0;
}

static int cmd_wc(int argc, char **argv) {
  int show_l = 0, show_w = 0, show_c = 0, nfiles = 0;
  char *files[64];
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-' && argv[i][1]) {
      for (char *f = argv[i] + 1; *f; f++) {
        if (*f == 'l') show_l = 1;
        else if (*f == 'w') show_w = 1;
        else if (*f == 'c') show_c = 1;
      }
    } else if (nfiles < 64) files[nfiles++] = argv[i];
  }
  if (!show_l && !show_w && !show_c) show_l = show_w = show_c = 1;
  int rc = 0;
  for (int i = 0; i < (nfiles ? nfiles : 1); i++) {
    int fd = open_arg(nfiles ? files[i] : NULL);
    if (fd < 0) {
      rc = fail(files[i], fd);
      continue;
    }
    usize len;
    char *buf = slurp(fd, &len);
    if (fd) sys_close(fd);
    i64 l = 0, w = 0;
    int inword = 0;
    for (usize k = 0; k < len; k++) {
      char c = buf[k];
      if (c == '\n') l++;
      int space = c == ' ' || c == '\n' || c == '\t' || c == '\r';
      if (!space && !inword) w++;
      inword = !space;
    }
    if (show_l) pad_num(l, 7);
    if (show_w) pad_num(w, 8);
    if (show_c) pad_num((i64)len, 8);
    if (nfiles) print(" %s", files[i]);
    print("\n");
  }
  return rc;
}

static int contains(const char *line, usize len, const char *pat, int icase) {
  usize plen = strlen(pat);
  if (plen == 0) return 1;
  for (usize i = 0; i + plen <= len; i++) {
    usize k = 0;
    while (k < plen && (icase ? lower(line[i + k]) == lower(pat[k]) : line[i + k] == pat[k])) k++;
    if (k == plen) return 1;
  }
  return 0;
}

static int cmd_grep(int argc, char **argv) {
  int invert = 0, number = 0, icase = 0, count_only = 0, nfiles = 0;
  const char *pat = NULL;
  char *files[64];
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-' && argv[i][1] && !pat) {
      for (char *f = argv[i] + 1; *f; f++) {
        if (*f == 'v') invert = 1;
        else if (*f == 'n') number = 1;
        else if (*f == 'i') icase = 1;
        else if (*f == 'c') count_only = 1;
      }
    } else if (!pat) pat = argv[i];
    else if (nfiles < 64) files[nfiles++] = argv[i];
  }
  if (!pat) {
    eprint("usage: grep [-vnic] PATTERN [FILE...]\n");
    return 2;
  }
  int found = 0;
  for (int i = 0; i < (nfiles ? nfiles : 1); i++) {
    int fd = open_arg(nfiles ? files[i] : NULL);
    if (fd < 0) {
      fail(files[i], fd);
      continue;
    }
    usize len;
    char *buf = slurp(fd, &len);
    if (fd) sys_close(fd);
    i64 lineno = 0, matches = 0;
    for (usize start = 0; start < len;) {
      usize end = start;
      while (end < len && buf[end] != '\n') end++;
      lineno++;
      if (contains(buf + start, end - start, pat, icase) != invert) {
        matches++;
        found = 1;
        if (!count_only) {
          if (nfiles > 1) print("%s:", files[i]);
          if (number) print("%l:", lineno);
          write_all(1, buf + start, end - start);
          write_all(1, "\n", 1);
        }
      }
      start = end + 1;
    }
    if (count_only) print("%l\n", matches);
  }
  return found ? 0 : 1;
}

static int cmd_sort(int argc, char **argv) {
  int reverse = 0;
  const char *file = NULL;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-r")) reverse = 1;
    else file = argv[i];
  }
  int fd = open_arg(file);
  if (fd < 0) return fail(file, fd);
  usize len;
  char *buf = slurp(fd, &len);
  int cap = 1024, n = 0;
  char **lines = alloc((usize)cap * sizeof(char *));
  for (usize start = 0; start < len;) {
    usize end = start;
    while (end < len && buf[end] != '\n') end++;
    buf[end] = 0;
    if (n == cap) {
      char **bigger = alloc((usize)cap * 2 * sizeof(char *));
      memcpy(bigger, lines, (usize)cap * sizeof(char *));
      lines = bigger;
      cap *= 2;
    }
    lines[n++] = buf + start;
    start = end + 1;
  }
  for (int i = 1; i < n; i++) {
    char *key = lines[i];
    int j = i - 1;
    while (j >= 0 && (reverse ? strcmp(lines[j], key) < 0 : strcmp(lines[j], key) > 0)) lines[j + 1] = lines[j], j--;
    lines[j + 1] = key;
  }
  for (int i = 0; i < n; i++) print("%s\n", lines[i]);
  return 0;
}

static int cmd_tee(int argc, char **argv) {
  int fds[16], n = 0;
  for (int i = 1; i < argc && n < 16; i++) {
    int fd = (int)sys_open(argv[i], O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) fds[n++] = fd;
  }
  char buf[4096];
  i64 r;
  while ((r = sys_read(0, buf, sizeof buf)) > 0) {
    write_all(1, buf, (usize)r);
    for (int i = 0; i < n; i++) write_all(fds[i], buf, (usize)r);
  }
  return 0;
}

static int cmd_seq(int argc, char **argv) {
  i64 first = 1, last = 1;
  if (argc == 2) last = parse_int(argv[1]);
  else if (argc >= 3) first = parse_int(argv[1]), last = parse_int(argv[2]);
  for (i64 i = first; i <= last; i++) {
    emit_num((u64)(i < 0 ? -i : i), 10, i < 0);
    emit('\n');
  }
  flush();
  return 0;
}

static int cmd_yes(int argc, char **argv) {
  const char *s = argc > 1 ? argv[1] : "y";
  usize n = strlen(s);
  char line[256];
  if (n > 254) n = 254;
  memcpy(line, s, n);
  line[n++] = '\n';
  for (;;)
    if (sys_write(1, line, n) <= 0) return 0;
}

// --- system utilities -------------------------------------------------------------------

static int print_environment(void) {
  for (char **e = environ; *e; e++) print("%s\n", *e);
  return 0;
}

static int cmd_uname(int argc, char **argv) {
  char u[6 * 65];
  sys_uname(u);
  if (argc > 1 && !strcmp(argv[1], "-a")) print("%s %s %s %s %s\n", u, u + 65, u + 130, u + 195, u + 260);
  else if (argc > 1 && !strcmp(argv[1], "-m")) print("%s\n", u + 260);
  else if (argc > 1 && !strcmp(argv[1], "-r")) print("%s\n", u + 130);
  else if (argc > 1 && !strcmp(argv[1], "-n")) print("%s\n", u + 65);
  else print("%s\n", u);
  return 0;
}

static int cmd_hostname(void) {
  char u[6 * 65];
  sys_uname(u);
  print("%s\n", u + 65);
  return 0;
}

static int cmd_sleep(int argc, char **argv) {
  if (argc < 2) return 2;
  // Accepts fractional seconds, e.g. "0.25".
  i64 ms = 0, frac = 100;
  const char *s = argv[1];
  while (*s >= '0' && *s <= '9') ms = ms * 10 + (*s++ - '0') * 1;
  ms *= 1000;
  if (*s == '.')
    for (s++; *s >= '0' && *s <= '9' && frac; s++, frac /= 10) ms += (*s - '0') * frac;
  struct ktimespec ts = {ms / 1000, (ms % 1000) * 1000000};
  sys_nanosleep(&ts, NULL);
  return 0;
}

static int cmd_kill(int argc, char **argv) {
  int sig = SIGTERM, rc = 0;
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] == '-' && is_digits(argv[i] + 1)) sig = (int)parse_int(argv[i] + 1);
    else if (!strcmp(argv[i], "-KILL")) sig = SIGKILL;
    else if (!strcmp(argv[i], "-INT")) sig = SIGINT;
    else if (!strcmp(argv[i], "-TERM")) sig = SIGTERM;
    else if (!strcmp(argv[i], "-HUP")) sig = SIGHUP;
    else if (!strcmp(argv[i], "-STOP")) sig = SIGSTOP;
    else if (!strcmp(argv[i], "-CONT")) sig = SIGCONT;
    else {
      i64 r = sys_kill((int)parse_int(argv[i]), sig);
      if (r < 0) rc = fail(argv[i], r);
    }
  }
  return rc;
}

static int cmd_ps(void) {
  int count = 0;
  i64 err = 0;
  char **names = list_dir("/proc", &count, &err);
  if (!names) return fail("/proc", err);
  print("  PID  PPID STAT COMMAND\n");
  // Sort numerically by pid.
  int pids[1024], n = 0;
  for (int i = 0; i < count && n < 1024; i++)
    if (is_digits(names[i])) pids[n++] = (int)parse_int(names[i]);
  for (int i = 1; i < n; i++) {
    int key = pids[i], j = i - 1;
    while (j >= 0 && pids[j] > key) pids[j + 1] = pids[j], j--;
    pids[j + 1] = key;
  }
  for (int i = 0; i < n; i++) {
    char path[64], buf[512];
    char num[16];
    int len = 0, v = pids[i];
    do num[len++] = (char)('0' + v % 10), v /= 10;
    while (v);
    char *p = path;
    for (const char *s = "/proc/"; *s; s++) *p++ = *s;
    while (len) *p++ = num[--len];
    char *tail = p;
    memcpy(tail, "/stat", 6);
    int fd = (int)sys_open(path, O_RDONLY, 0);
    if (fd < 0) continue;
    i64 r = sys_read(fd, buf, sizeof buf - 1);
    sys_close(fd);
    if (r <= 0) continue;
    buf[r] = 0;
    // "pid (comm) S ppid ..."
    char *close = buf;
    for (char *q = buf; *q; q++)
      if (*q == ')') close = q;
    char state = close[2];
    int ppid = (int)parse_int(close + 4);
    memcpy(tail, "/cmdline", 9);
    char cmd[256];
    fd = (int)sys_open(path, O_RDONLY, 0);
    r = fd >= 0 ? sys_read(fd, cmd, sizeof cmd - 1) : 0;
    if (fd >= 0) sys_close(fd);
    if (r < 0) r = 0;
    for (i64 k = 0; k + 1 < r; k++)
      if (cmd[k] == 0) cmd[k] = ' ';
    cmd[r] = 0;
    pad_num(pids[i], 5);
    emit(' ');
    pad_num(ppid, 5);
    print(" %c    %s\n", state, cmd);
  }
  return 0;
}

static int cmd_date(void) {
  struct ktimespec ts;
  sys_clock_gettime(0, &ts);
  i64 days = ts.sec / 86400, rem = ts.sec % 86400;
  // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
  i64 z = days + 719468;
  i64 era = z / 146097;
  i64 doe = z - era * 146097;
  i64 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  i64 y = yoe + era * 400;
  i64 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  i64 mp = (5 * doy + 2) / 153;
  i64 d = doy - (153 * mp + 2) / 5 + 1;
  i64 m = mp < 10 ? mp + 3 : mp - 9;
  if (m <= 2) y++;
  const char *two = "%d";
  (void)two;
  print("%l-", y);
  if (m < 10) emit('0');
  print("%l-", m);
  if (d < 10) emit('0');
  print("%l ", d);
  i64 hh = rem / 3600, mm = rem % 3600 / 60, ss = rem % 60;
  if (hh < 10) emit('0');
  print("%l:", hh);
  if (mm < 10) emit('0');
  print("%l:", mm);
  if (ss < 10) emit('0');
  print("%l UTC\n", ss);
  return 0;
}

static char *find_in_path(const char *cmd) {
  for (const char *p = cmd; *p; p++)
    if (*p == '/') return (char *)cmd;
  const char *path = getenv("PATH");
  if (!path) path = "/bin:/usr/bin";
  while (*path) {
    const char *end = path;
    while (*end && *end != ':') end++;
    usize n = (usize)(end - path);
    char *dir = alloc(n + 1);
    memcpy(dir, path, n);
    dir[n] = 0;
    char *full = path_join(n ? dir : ".", cmd);
    if (sys_access(full, X_OK) == 0 && !is_dir(full)) return full;
    path = *end ? end + 1 : end;
  }
  return NULL;
}

static int cmd_which(int argc, char **argv) {
  int rc = 0;
  for (int i = 1; i < argc; i++) {
    char *full = find_in_path(argv[i]);
    if (full) print("%s\n", full);
    else rc = 1;
  }
  return rc;
}

// --- networking -----------------------------------------------------------------------

static const char *content_type(const char *path) {
  const char *dot = NULL;
  for (const char *p = path; *p; p++)
    if (*p == '.') dot = p;
  if (!dot) return "application/octet-stream";
  if (!strcmp(dot, ".html") || !strcmp(dot, ".htm")) return "text/html; charset=utf-8";
  if (!strcmp(dot, ".css")) return "text/css; charset=utf-8";
  if (!strcmp(dot, ".js") || !strcmp(dot, ".mjs")) return "text/javascript; charset=utf-8";
  if (!strcmp(dot, ".json")) return "application/json";
  if (!strcmp(dot, ".txt") || !strcmp(dot, ".md") || !strcmp(dot, ".sh") || !strcmp(dot, ".c")) return "text/plain; charset=utf-8";
  if (!strcmp(dot, ".svg")) return "image/svg+xml";
  if (!strcmp(dot, ".png")) return "image/png";
  if (!strcmp(dot, ".jpg") || !strcmp(dot, ".jpeg")) return "image/jpeg";
  if (!strcmp(dot, ".wasm")) return "application/wasm";
  return "application/octet-stream";
}

static void http_send(int fd, int status, const char *reason, const char *type, const char *body, usize len) {
  out_fd = fd;
  print("HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %u\r\nConnection: close\r\n\r\n", status, reason, type, (unsigned)len);
  out_fd = 1;
  write_all(fd, body, len);
}

// A request head as httpd reads it. Bytes that followed the head stay in
// `rest` (a WebSocket client may send its first frame right away).
struct http_req {
  char *method, *path, *query, *headers;
  char *rest;
  usize rest_len;
};

// Reads and splits a request head; 0 if the client sent nothing.
static int http_read(int conn, char *buf, usize cap, struct http_req *r) {
  usize len = 0, end = 0;
  while (!end && len < cap - 1) {
    i64 n = sys_read(conn, buf + len, cap - 1 - len);
    if (n <= 0) break;
    len += (usize)n;
    for (usize i = 3; i < len && !end; i++)
      if (buf[i - 3] == '\r' && buf[i - 2] == '\n' && buf[i - 1] == '\r' && buf[i] == '\n') end = i + 1;
  }
  if (len == 0) return 0;
  if (!end) end = len;
  r->rest = buf + end;
  r->rest_len = len - end;
  buf[end == len ? len : end - 1] = 0;
  // "METHOD SP path[?query] SP HTTP/1.1", then the header lines.
  char *p = buf;
  while (*p && *p != '\r' && *p != '\n') p++;
  r->headers = p + (*p == '\r' && p[1] == '\n' ? 2 : *p ? 1 : 0);
  *p = 0;
  r->method = p = buf;
  while (*p && *p != ' ') p++;
  if (*p) *p++ = 0;
  r->path = p;
  r->query = "";
  while (*p && *p != ' ' && *p != '?') p++;
  if (*p == '?') {
    *p++ = 0;
    r->query = p;
    while (*p && *p != ' ') p++;
  }
  *p = 0;
  return 1;
}

// The value of request header `name` (any case), copied; NULL if absent.
static char *http_header(const char *headers, const char *name) {
  usize n = strlen(name);
  for (const char *line = headers; *line;) {
    usize i = 0;
    while (i < n && line[i] && lower(line[i]) == lower(name[i])) i++;
    if (i == n && line[n] == ':') {
      const char *v = line + n + 1;
      while (*v == ' ' || *v == '\t') v++;
      usize len = 0;
      while (v[len] && v[len] != '\r' && v[len] != '\n') len++;
      while (len && (v[len - 1] == ' ' || v[len - 1] == '\t')) len--;
      char *out = alloc(len + 1);
      memcpy(out, v, len);
      out[len] = 0;
      return out;
    }
    while (*line && *line != '\n') line++;
    if (*line) line++;
  }
  return NULL;
}

static void http_serve(int conn, struct http_req *r, const char *rootdir) {
  const char *method = r->method;
  char *path = r->path;
  if (strcmp(method, "GET") && strcmp(method, "HEAD")) {
    http_send(conn, 405, "Method Not Allowed", "text/plain", "method not allowed\n", 19);
    return;
  }
  // Refuse to leave the served directory.
  for (char *p = path; *p; p++) {
    if (p[0] == '.' && p[1] == '.') {
      http_send(conn, 403, "Forbidden", "text/plain", "forbidden\n", 10);
      return;
    }
  }
  char *full = join3(rootdir, "/", path);
  if (is_dir(full)) {
    char *index = path_join(full, "index.html");
    struct kstat st;
    if (sys_stat(index, &st) == 0) full = index;
    else {
      // Directory listing.
      int count = 0;
      i64 err = 0;
      char **names = list_dir(full, &count, &err);
      usize cap = 256;
      for (int i = 0; i < count; i++) cap += 2 * strlen(names[i]) + 64;
      char *html = alloc(cap);
      usize n = 0;
      const char *head = "<!doctype html><meta charset=utf-8><title>Index</title><h1>Index</h1><ul>";
      memcpy(html, head, strlen(head));
      n = strlen(head);
      for (int i = 0; i < count; i++) {
        const char *parts[] = {"<li><a href=\"", names[i], is_dir(path_join(full, names[i])) ? "/" : "", "\">", names[i], "</a></li>"};
        for (int k = 0; k < 6; k++) {
          memcpy(html + n, parts[k], strlen(parts[k]));
          n += strlen(parts[k]);
        }
      }
      memcpy(html + n, "</ul>", 5);
      http_send(conn, 200, "OK", "text/html; charset=utf-8", html, n + 5);
      return;
    }
  }
  int fd = (int)sys_open(full, O_RDONLY, 0);
  if (fd < 0) {
    http_send(conn, 404, "Not Found", "text/plain", "not found\n", 10);
    return;
  }
  // Stream the file: headers first, then the contents.
  struct kstat st;
  sys_fstat(fd, &st);
  out_fd = conn;
  print("HTTP/1.1 200 OK\r\nContent-Type: %s\r\nContent-Length: %l\r\nConnection: close\r\n\r\n", content_type(full), st.size);
  out_fd = 1;
  if (strcmp(method, "HEAD")) copy_fd(fd, conn);
  sys_close(fd);
}

// --- httpd: streaming endpoints and a WebSocket echo server -----------------------------
//
// Servers to try portals with (and to test them):
//   /_stream?n=5&ms=200&size=0  n chunks of a chunked response, ms apart; each "chunk <i>\n",
//                               or size bytes
//   /_events?n=5&ms=200         server-sent events, then an event "done"; the body ends
//                               when the connection closes
//   /_bytes?n=1048576           n bytes with a Content-Length, as fast as the client reads
//   /_ws                        WebSocket echo; text messages "/ping DATA", "/frag",
//                               "/close CODE REASON" and "/bye" test the client
// delay=MS first waits that long (a long poll). Each is served by a child process, so the
// server keeps answering other requests meanwhile; each logs how it ended.

// Sends all of `buf`; -1 once the client has gone away.
static int net_send(int fd, const void *buf, usize len) {
  const char *p = buf;
  while (len) {
    i64 n = sys_write(fd, p, len);
    if (n == -EINTR) continue;
    if (n <= 0) return -1;
    p += n;
    len -= (usize)n;
  }
  return 0;
}

static usize put_str(char *dst, const char *s) {
  usize n = strlen(s);
  memcpy(dst, s, n);
  return n;
}

static usize put_num(char *dst, u64 v, unsigned base) {
  char tmp[24];
  usize n = 0, len = 0;
  do {
    unsigned d = (unsigned)(v % base);
    tmp[n++] = (char)(d < 10 ? '0' + d : 'a' + d - 10);
    v /= base;
  } while (v);
  while (n) dst[len++] = tmp[--n];
  return len;
}

static int query_int(const char *query, const char *name, int def) {
  usize n = strlen(name);
  for (const char *p = query; *p;) {
    if (!strncmp(p, name, n) && p[n] == '=') return (int)parse_int(p + n + 1);
    while (*p && *p != '&') p++;
    if (*p) p++;
  }
  return def;
}

static void serve_stream(int conn, const char *query) {
  int n = query_int(query, "n", 5), ms = query_int(query, "ms", 200), size = query_int(query, "size", 0);
  if (size < 0 || size > (1 << 20)) size = 0;
  const char *head = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nTransfer-Encoding: chunked\r\n"
                     "Cache-Control: no-cache\r\nConnection: close\r\n\r\n";
  char *buf = alloc((usize)size + 64);
  int i = 0;
  if (net_send(conn, head, strlen(head)) == 0) {
    for (; i < n; i++) {
      if (i) sleep_ms(ms);
      // The data goes after room for the size line.
      char *data = buf + 16;
      usize len = 0;
      if (size) {
        memset(data, 'a' + i % 26, (usize)size - 1);
        data[size - 1] = '\n';
        len = (usize)size;
      } else {
        len = put_str(data, "chunk ");
        len += put_num(data + len, (u64)i, 10);
        data[len++] = '\n';
      }
      char line[16];
      usize ll = put_num(line, len, 16);
      line[ll++] = '\r';
      line[ll++] = '\n';
      memcpy(data - ll, line, ll);
      data[len++] = '\r';
      data[len++] = '\n';
      if (net_send(conn, data - ll, ll + len) < 0) break;
    }
    if (i == n && net_send(conn, "0\r\n\r\n", 5) == 0) {
      print("/_stream: done\n");
      return;
    }
  }
  print("/_stream: client went away after %d chunks\n", i);
}

static void serve_events(int conn, const char *query) {
  int n = query_int(query, "n", 5), ms = query_int(query, "ms", 200);
  const char *head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n"
                     "Connection: close\r\n\r\nretry: 60000\n\n";
  int i = 0;
  if (net_send(conn, head, strlen(head)) == 0) {
    char ev[64];
    for (; i < n; i++) {
      if (i) sleep_ms(ms);
      usize len = put_str(ev, "id: ");
      len += put_num(ev + len, (u64)i, 10);
      len += put_str(ev + len, "\ndata: event ");
      len += put_num(ev + len, (u64)i, 10);
      len += put_str(ev + len, "\n\n");
      if (net_send(conn, ev, len) < 0) break;
    }
    const char *last = "event: done\ndata: bye\n\n";
    if (i == n && net_send(conn, last, strlen(last)) == 0) {
      print("/_events: done\n");
      return;
    }
  }
  print("/_events: client went away after %d events\n", i);
}

static void serve_bytes(int conn, const char *query) {
  i64 total = query_int(query, "n", 1 << 20);
  char head[160];
  usize hl = put_str(head, "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ");
  hl += put_num(head + hl, (u64)total, 10);
  hl += put_str(head + hl, "\r\nConnection: close\r\n\r\n");
  // Byte i of the body is 'a' + i % 26: blocks are a multiple of 26 long.
  usize block = 26 * 2520;
  char *data = alloc(block);
  for (usize i = 0; i < block; i++) data[i] = (char)('a' + i % 26);
  i64 sent = 0;
  if (net_send(conn, head, hl) == 0) {
    while (sent < total) {
      usize k = total - sent < (i64)block ? (usize)(total - sent) : block;
      if (net_send(conn, data, k) < 0) break;
      sent += k;
    }
  }
  if (sent == total) print("/_bytes: sent %l bytes\n", sent);
  else print("/_bytes: client went away after %l bytes\n", sent);
}

// SHA-1 (FIPS 180-4) and base64, for the WebSocket handshake.
static u32 rol32(u32 x, int n) { return (x << n) | (x >> (32 - n)); }

static void sha1(const u8 *data, usize len, u8 out[20]) {
  u32 h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
  u64 bits = (u64)len * 8;
  // The message, 0x80, zeros, and the length in bits: a multiple of 64 bytes.
  usize total = ((len + 8) / 64 + 1) * 64;
  for (usize off = 0; off < total; off += 64) {
    u32 w[80];
    for (int i = 0; i < 64; i++) {
      usize k = off + (usize)i;
      u32 b = k < len ? data[k] : k == len ? 0x80 : k >= total - 8 ? (u32)(bits >> (8 * (total - 1 - k))) & 0xff : 0;
      if (i % 4 == 0) w[i / 4] = 0;
      w[i / 4] |= b << (24 - 8 * (i % 4));
    }
    for (int i = 16; i < 80; i++) w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    u32 a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
      u32 f, k;
      if (i < 20) f = (b & c) | (~b & d), k = 0x5A827999;
      else if (i < 40) f = b ^ c ^ d, k = 0x6ED9EBA1;
      else if (i < 60) f = (b & c) | (b & d) | (c & d), k = 0x8F1BBCDC;
      else f = b ^ c ^ d, k = 0xCA62C1D6;
      u32 t = rol32(a, 5) + f + e + k + w[i];
      e = d;
      d = c;
      c = rol32(b, 30);
      b = a;
      a = t;
    }
    h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e;
  }
  for (int i = 0; i < 20; i++) out[i] = (u8)(h[i / 4] >> (24 - 8 * (i % 4)));
}

static void base64(const u8 *in, usize len, char *out) {
  const char *tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  usize o = 0;
  for (usize i = 0; i < len; i += 3) {
    u32 v = (u32)in[i] << 16 | (i + 1 < len ? (u32)in[i + 1] << 8 : 0) | (i + 2 < len ? in[i + 2] : 0);
    out[o++] = tbl[v >> 18 & 63];
    out[o++] = tbl[v >> 12 & 63];
    out[o++] = i + 1 < len ? tbl[v >> 6 & 63] : '=';
    out[o++] = i + 2 < len ? tbl[v & 63] : '=';
  }
  out[o] = 0;
}

// Bytes that arrived with the handshake come before what is read next.
static const char *ws_rest;
static usize ws_rest_len;

static int ws_read(int conn, u8 *buf, u64 n) {
  while (n) {
    usize k;
    if (ws_rest_len) {
      k = n < ws_rest_len ? (usize)n : ws_rest_len;
      memcpy(buf, ws_rest, k);
      ws_rest += k;
      ws_rest_len -= k;
    } else {
      i64 r = sys_read(conn, buf, n < 65536 ? (usize)n : 65536);
      if (r == -EINTR) continue;
      if (r <= 0) return -1;
      k = (usize)r;
    }
    buf += k;
    n -= k;
  }
  return 0;
}

// A frame header as a server sends it: never masked.
static int ws_head(int conn, int b0, u64 len) {
  u8 h[10];
  usize n = 2;
  h[0] = (u8)b0;
  if (len < 126) h[1] = (u8)len;
  else if (len < 65536) h[1] = 126, h[2] = (u8)(len >> 8), h[3] = (u8)len, n = 4;
  else {
    h[1] = 127;
    for (int i = 0; i < 8; i++) h[2 + i] = (u8)(len >> (56 - 8 * i));
    n = 10;
  }
  return net_send(conn, h, n);
}

static int ws_send(int conn, int b0, const void *payload, usize len) {
  if (ws_head(conn, b0, len) < 0) return -1;
  return len ? net_send(conn, payload, len) : 0;
}

static void ws_close(int conn, int code, const char *reason) {
  u8 p[125];
  usize n = strlen(reason);
  if (n > 123) n = 123;
  p[0] = (u8)(code >> 8);
  p[1] = (u8)code;
  memcpy(p + 2, reason, n);
  ws_send(conn, 0x88, p, n + 2);
}

static void ws_unmask(u8 *buf, usize len, const u8 *mask, u64 offset) {
  for (usize i = 0; i < len; i++) buf[i] ^= mask[(offset + i) & 3];
}

static void serve_ws(int conn, struct http_req *r) {
  char *key = http_header(r->headers, "Sec-WebSocket-Key");
  char *upgrade = http_header(r->headers, "Upgrade");
  if (!key || !upgrade || strcmp(upgrade, "websocket")) {
    http_send(conn, 400, "Bad Request", "text/plain", "expected a WebSocket handshake\n", 31);
    return;
  }
  char *material = join3(key, "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", "");
  u8 digest[20];
  char accept[32];
  sha1((const u8 *)material, strlen(material), digest);
  base64(digest, 20, accept);
  // The first subprotocol the client offers, if any.
  char *proto = http_header(r->headers, "Sec-WebSocket-Protocol");
  if (proto) {
    char *e = proto;
    while (*e && *e != ',' && *e != ' ') e++;
    *e = 0;
  }
  out_fd = conn;
  print("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n", accept);
  if (proto && *proto) print("Sec-WebSocket-Protocol: %s\r\n", proto);
  print("\r\n");
  out_fd = 1;

  ws_rest = r->rest;
  ws_rest_len = r->rest_len;
  // Pings sent: their pongs are reported back as text messages.
  int closing = 0, pings = 0;
  for (;;) {
    u8 h[8], mask[4], p[256];
    if (ws_read(conn, h, 2) < 0) break;
    int b0 = h[0], fin = h[0] & 0x80, op = h[0] & 0x0f, masked = h[1] & 0x80;
    u64 len = h[1] & 0x7f;
    if (len >= 126) {
      int k = len == 126 ? 2 : 8;
      if (ws_read(conn, h, (u64)k) < 0) break;
      len = 0;
      for (int i = 0; i < k; i++) len = len << 8 | h[i];
    }
    if (!masked) {
      ws_close(conn, 1002, "frames from a client must be masked");
      break;
    }
    if (ws_read(conn, mask, 4) < 0) break;
    if (op >= 8) {
      if (!fin || len > 125) {
        ws_close(conn, 1002, "bad control frame");
        break;
      }
      if (ws_read(conn, p, len) < 0) break;
      ws_unmask(p, (usize)len, mask, 0);
      if (op == 8) {
        // Answer the client's close (unless it answers ours), then hang up.
        if (!closing) ws_send(conn, 0x88, p, (usize)len);
        print("/_ws: closed (%d)\n", len >= 2 ? p[0] << 8 | p[1] : 1005);
        return;
      }
      if (op == 9) ws_send(conn, 0x8a, p, (usize)len);
      if (op == 10 && pings > 0) {
        pings--;
        char msg[140];
        usize n = put_str(msg, "pong: ");
        memcpy(msg + n, p, (usize)len);
        ws_send(conn, 0x81, msg, n + (usize)len);
      }
      continue;
    }
    if (op == 1 && fin && len > 0 && len < sizeof p) {
      // A short text message: maybe a command.
      if (ws_read(conn, p, len) < 0) break;
      ws_unmask(p, (usize)len, mask, 0);
      p[len] = 0;
      if (!strncmp((char *)p, "/ping ", 6)) {
        ws_send(conn, 0x89, p + 6, (usize)len - 6);
        pings++;
      } else if (!strcmp((char *)p, "/frag")) {
        // One message in three fragments, with a ping between them.
        ws_send(conn, 0x01, "frag", 4);
        ws_send(conn, 0x89, "between", 7);
        ws_send(conn, 0x00, "ment", 4);
        ws_send(conn, 0x80, "ed", 2);
        pings++;
      } else if (!strncmp((char *)p, "/close ", 7)) {
        char *reason = (char *)p + 7;
        int code = (int)parse_int(reason);
        while (*reason && *reason != ' ') reason++;
        if (*reason) reason++;
        ws_close(conn, code, reason);
        closing = 1;
      } else if (!strcmp((char *)p, "/bye")) {
        print("/_ws: hung up\n");
        return;
      } else {
        ws_send(conn, b0 & 0x8f, p, (usize)len);
      }
      continue;
    }
    // Anything else is echoed as it arrives, frame by frame.
    if (ws_head(conn, b0 & 0x8f, len) < 0) break;
    for (u64 off = 0; off < len;) {
      usize k = len - off < sizeof p ? (usize)(len - off) : sizeof p;
      if (ws_read(conn, p, k) < 0) goto lost;
      ws_unmask(p, k, mask, off);
      if (net_send(conn, p, k) < 0) goto lost;
      off += k;
    }
  }
lost:
  print("/_ws: connection lost\n");
}

// Serves a streaming endpoint (with `run`); 0 if `path` is not one of them.
static int serve_special(int conn, struct http_req *r, int run) {
  void (*serve)(int, const char *) = NULL;
  if (!strcmp(r->path, "/_stream")) serve = serve_stream;
  else if (!strcmp(r->path, "/_events")) serve = serve_events;
  else if (!strcmp(r->path, "/_bytes")) serve = serve_bytes;
  else if (strcmp(r->path, "/_ws")) return 0;
  if (!run) return 1;
  int delay = query_int(r->query, "delay", 0);
  if (delay > 0) sleep_ms(delay);
  if (serve) serve(conn, r->query);
  else serve_ws(conn, r);
  return 1;
}

// httpd [-p PORT] [DIR]: a small static file server, with the endpoints above.
static int cmd_httpd(int argc, char **argv) {
  int port = 8080;
  const char *dir = ".";
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-p") && i + 1 < argc) port = (int)parse_int(argv[++i]);
    else dir = argv[i];
  }
  int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  if (s < 0) return fail("socket", s);
  int one = 1;
  sys_setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct ksockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_INET;
  addr.port = htons((u16)port);
  i64 r = sys_bind(s, &addr, sizeof addr);
  if (r < 0) return fail("bind", r);
  r = sys_listen(s, 16);
  if (r < 0) return fail("listen", r);
  // A client that goes away shows as EPIPE instead of killing the server.
  set_handler(SIGPIPE, (void (*)(int))SIG_IGN, 0);
  print("httpd: serving %s on port %d\n", dir, port);
  // Everything allocated while handling a request is released afterwards.
  char *mark_cur = heap_cur, *mark_end = heap_end;
  for (;;) {
    int conn = (int)sys_accept(s, NULL, NULL);
    if (conn < 0) {
      if (conn == -EINTR) continue;
      return fail("accept", conn);
    }
    // Reap the children that finished streaming.
    int status;
    while (sys_wait4(-1, &status, WNOHANG, NULL) > 0) {
    }
    char req[4096];
    struct http_req hr;
    if (http_read(conn, req, sizeof req, &hr)) {
      print("%s %s\n", hr.method, hr.path);
      if (serve_special(conn, &hr, 0)) {
        int pid = (int)sys_fork();
        if (pid == 0) {
          sys_close(s);
          serve_special(conn, &hr, 1);
          sys_close(conn);
          exit(0);
        }
        // No process to spare: serve it here.
        if (pid < 0) serve_special(conn, &hr, 1);
      } else {
        http_serve(conn, &hr, dir);
      }
    }
    sys_close(conn);
    heap_cur = mark_cur;
    heap_end = mark_end;
  }
}

// curl URL: fetches http://host[:port]/path from inside the box.
static int cmd_curl(int argc, char **argv) {
  const char *url = NULL;
  int include_headers = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-i")) include_headers = 1;
    else if (argv[i][0] != '-') url = argv[i];
  }
  if (!url) {
    eprint("usage: curl [-i] http://HOST[:PORT]/PATH\n");
    return 2;
  }
  if (!strncmp(url, "http://", 7)) url += 7;
  char host[128];
  usize h = 0;
  while (*url && *url != '/' && *url != ':' && h < sizeof host - 1) host[h++] = *url++;
  host[h] = 0;
  int port = 80;
  if (*url == ':') port = (int)parse_int(++url);
  while (*url && *url != '/') url++;
  const char *path = *url ? url : "/";

  struct ksockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_INET;
  addr.port = htons((u16)port);
  if (!strcmp(host, "localhost")) addr.addr[0] = 127, addr.addr[3] = 1;
  else {
    // Dotted-quad only: there is no resolver in the box yet.
    const char *p = host;
    for (int i = 0; i < 4; i++) {
      addr.addr[i] = (u8)parse_int(p);
      while (*p && *p != '.') p++;
      if (*p) p++;
    }
  }
  int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  if (s < 0) return fail("socket", s);
  i64 r = sys_connect(s, &addr, sizeof addr);
  if (r < 0) {
    eprint("curl: (7) cannot connect to %s port %d: %s\n", host, port,
           r == -ECONNREFUSED ? "Connection refused" : r == -ENETUNREACH ? "Network is unreachable" : errstr(r));
    return 7;
  }
  out_fd = s;
  print("GET %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: h5box-curl\r\nConnection: close\r\n\r\n", path, host);
  out_fd = 1;
  usize len;
  char *resp = slurp(s, &len);
  sys_close(s);
  usize body = 0;
  for (usize i = 3; i < len; i++) {
    if (resp[i - 3] == '\r' && resp[i - 2] == '\n' && resp[i - 1] == '\r' && resp[i] == '\n') {
      body = i + 1;
      break;
    }
  }
  if (include_headers) write_all(1, resp, len);
  else write_all(1, resp + body, len - body);
  // "HTTP/1.1 200 OK": succeed only for 2xx.
  return len > 12 && resp[9] == '2' ? 0 : 22;
}

// --- the shell ------------------------------------------------------------------------

#define MAX_ARGS 128
#define MAX_CMDS 16

enum { T_WORD, T_PIPE, T_AND, T_OR, T_SEMI, T_BG, T_IN, T_OUT, T_APPEND, T_ERR, T_ERRAPPEND, T_ERR2OUT, T_END };

struct token {
  int type;
  char *text;
  int quoted; // any part of the word was quoted (no glob expansion)
};

struct command {
  char *argv[MAX_ARGS];
  int argc;
  char *in, *out, *err;
  int out_append, err_append, err_to_out;
};

static int last_status;
static int last_bg_pid;
static int interactive;
static int shell_pgid;
static volatile int got_sigint;

static void on_sigint(int sig) { got_sigint = 1; }

static void set_env(const char *name, const char *value) {
  usize n = strlen(name);
  char *entry = join3(name, "=", value);
  int i = 0;
  for (; environ[i]; i++) {
    if (!strncmp(environ[i], name, n) && environ[i][n] == '=') {
      environ[i] = entry;
      return;
    }
  }
  if (i >= 255) return;
  environ[i] = entry;
  environ[i + 1] = NULL;
}

static void unset_env(const char *name) {
  usize n = strlen(name);
  for (int i = 0; environ[i]; i++) {
    if (!strncmp(environ[i], name, n) && environ[i][n] == '=') {
      for (int j = i; environ[j]; j++) environ[j] = environ[j + 1];
      return;
    }
  }
}

static int cmd_env(int argc, char **argv) {
  int i = argc > 1 && !strcmp(argv[1], "--") ? 2 : 1;
  for (; i < argc; i++) {
    char *value = argv[i];
    while (*value && *value != '=') value++;
    if (!*value || value == argv[i]) break;
    *value = 0;
    set_env(argv[i], value + 1);
    *value = '=';
  }
  if (i == argc) return print_environment();
  char *full = find_in_path(argv[i]);
  i64 err = full ? sys_execve(full, argv + i, environ) : -ENOENT;
  fail(argv[i], err);
  return err == -ENOENT || err == -ENOTDIR ? 127 : 126;
}

static int name_char(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'; }

// Appends the expansion of a $-reference starting at *sp (just after '$').
static void expand_var(const char **sp, char *out, usize *len, usize cap) {
  const char *s = *sp;
  char name[64];
  usize n = 0;
  const char *value = NULL;
  char numbuf[16];
  if (*s == '?' || *s == '$' || *s == '!') {
    int v = *s == '?' ? last_status : *s == '!' ? last_bg_pid : (int)sys_getpid();
    int k = 0;
    char tmp[16];
    do tmp[k++] = (char)('0' + v % 10), v /= 10;
    while (v);
    int j = 0;
    while (k) numbuf[j++] = tmp[--k];
    numbuf[j] = 0;
    value = numbuf;
    s++;
  } else if (*s == '{') {
    s++;
    while (*s && *s != '}' && n < 63) name[n++] = *s++;
    if (*s == '}') s++;
    name[n] = 0;
    value = getenv(name);
  } else if (name_char(*s)) {
    while (name_char(*s) && n < 63) name[n++] = *s++;
    name[n] = 0;
    value = getenv(name);
  } else {
    if (*len < cap) out[(*len)++] = '$';
  }
  if (value)
    for (; *value && *len < cap; value++) out[(*len)++] = *value;
  *sp = s;
}

// Splits a line into tokens, handling quotes, escapes and $VAR expansion.
static int tokenize(const char *line, struct token *toks, int max) {
  int n = 0;
  const char *s = line;
  while (n < max - 1) {
    while (*s == ' ' || *s == '\t') s++;
    if (!*s || *s == '\n' || *s == '#') break;
    struct token *t = &toks[n++];
    t->text = NULL;
    t->quoted = 0;
    if (*s == '|' && s[1] == '|') { t->type = T_OR; s += 2; continue; }
    if (*s == '&' && s[1] == '&') { t->type = T_AND; s += 2; continue; }
    if (*s == '|') { t->type = T_PIPE; s++; continue; }
    if (*s == ';') { t->type = T_SEMI; s++; continue; }
    if (*s == '&') { t->type = T_BG; s++; continue; }
    if (*s == '<') { t->type = T_IN; s++; continue; }
    if (*s == '>' && s[1] == '>') { t->type = T_APPEND; s += 2; continue; }
    if (*s == '>') { t->type = T_OUT; s++; continue; }
    if (*s == '2' && s[1] == '>' && s[2] == '&' && s[3] == '1') { t->type = T_ERR2OUT; s += 4; continue; }
    if (*s == '2' && s[1] == '>' && s[2] == '>') { t->type = T_ERRAPPEND; s += 3; continue; }
    if (*s == '2' && s[1] == '>') { t->type = T_ERR; s += 2; continue; }

    usize cap = 4096, len = 0;
    char *word = alloc(cap + 1);
    int first = 1;
    while (*s && *s != ' ' && *s != '\t' && *s != '\n' && *s != '|' && *s != ';' && *s != '&' && *s != '<' && *s != '>') {
      if (*s == '\'') {
        t->quoted = 1;
        for (s++; *s && *s != '\''; s++)
          if (len < cap) word[len++] = *s;
        if (*s) s++;
      } else if (*s == '"') {
        t->quoted = 1;
        s++;
        while (*s && *s != '"') {
          if (*s == '\\' && (s[1] == '"' || s[1] == '\\' || s[1] == '$')) {
            if (len < cap) word[len++] = s[1];
            s += 2;
          } else if (*s == '$') {
            s++;
            expand_var(&s, word, &len, cap);
          } else if (len < cap) word[len++] = *s++;
          else s++;
        }
        if (*s) s++;
      } else if (*s == '\\' && s[1]) {
        t->quoted = 1;
        if (len < cap) word[len++] = s[1];
        s += 2;
      } else if (*s == '$') {
        s++;
        expand_var(&s, word, &len, cap);
      } else if (*s == '~' && first && (s[1] == '/' || !s[1] || s[1] == ' ')) {
        const char *home = getenv("HOME");
        for (; home && *home && len < cap; home++) word[len++] = *home;
        s++;
      } else if (len < cap) word[len++] = *s++;
      else s++;
      first = 0;
    }
    word[len] = 0;
    t->type = T_WORD;
    t->text = word;
  }
  toks[n].type = T_END;
  toks[n].text = NULL;
  return n;
}

static int glob_match(const char *pat, const char *s) {
  for (; *pat; pat++, s++) {
    if (*pat == '*') {
      while (pat[1] == '*') pat++;
      for (const char *t = s;; t++) {
        if (glob_match(pat + 1, t)) return 1;
        if (!*t) return 0;
      }
    }
    if (!*s || (*pat != '?' && *pat != *s)) return 0;
  }
  return !*s;
}

// Expands wildcards in the last path component of `word` into cmd->argv.
static void add_word(struct command *cmd, struct token *t) {
  char *word = t->text;
  int has_glob = 0;
  if (!t->quoted)
    for (char *p = word; *p; p++)
      if (*p == '*' || *p == '?') has_glob = 1;
  if (has_glob) {
    char *slash = NULL;
    for (char *p = word; *p; p++)
      if (*p == '/') slash = p;
    char *dir = ".";
    char *pat = word;
    if (slash) {
      usize n = (usize)(slash - word);
      dir = alloc(n + 2);
      memcpy(dir, word, n ? n : 1);
      dir[n ? n : 1] = 0;
      pat = slash + 1;
    }
    int count = 0, matched = 0;
    i64 err = 0;
    char **names = list_dir(dir, &count, &err);
    for (int i = 0; names && i < count && cmd->argc < MAX_ARGS - 1; i++) {
      if (names[i][0] == '.' && pat[0] != '.') continue;
      if (!glob_match(pat, names[i])) continue;
      cmd->argv[cmd->argc++] = slash ? path_join(dir, names[i]) : names[i];
      matched++;
    }
    if (matched) return;
  }
  if (cmd->argc < MAX_ARGS - 1) cmd->argv[cmd->argc++] = word;
}

static int run_applet(int argc, char **argv);
static int run_line(const char *line);

static int is_builtin(const char *name) {
  static const char *names[] = {"cd", "exit", "export", "unset", "help", "exec", NULL};
  for (int i = 0; names[i]; i++)
    if (!strcmp(name, names[i])) return 1;
  return 0;
}

static int run_builtin(struct command *c) {
  char **argv = c->argv;
  if (!strcmp(argv[0], "cd")) {
    const char *dir = c->argc > 1 ? argv[1] : getenv("HOME");
    if (!dir) dir = "/";
    i64 r = sys_chdir(dir);
    if (r < 0) {
      eprint("cd: %s: %s\n", dir, errstr(r));
      return 1;
    }
    char cwd[1024];
    if (sys_getcwd(cwd, sizeof cwd) > 0) set_env("PWD", cwd);
    return 0;
  }
  if (!strcmp(argv[0], "exit")) exit(c->argc > 1 ? (int)parse_int(argv[1]) : last_status);
  if (!strcmp(argv[0], "export")) {
    for (int i = 1; i < c->argc; i++) {
      char *eq = argv[i];
      while (*eq && *eq != '=') eq++;
      if (!*eq) continue;
      *eq = 0;
      set_env(argv[i], eq + 1);
    }
    return 0;
  }
  if (!strcmp(argv[0], "unset")) {
    for (int i = 1; i < c->argc; i++) unset_env(argv[i]);
    return 0;
  }
  if (!strcmp(argv[0], "exec")) {
    if (c->argc < 2) return 0;
    char *full = find_in_path(argv[1]);
    if (full) sys_execve(full, argv + 1, environ);
    eprint("exec: %s: not found\n", argv[1]);
    return 127;
  }
  print("h5box shell. Built-ins: cd exit export unset exec help\n"
        "Syntax: pipes (a | b), redirection (< > >> 2> 2>&1), lists (; && ||),\n"
        "background jobs (&), quoting ('..' \"..\"), $VAR, ~ and * ? wildcards.\n"
        "Programs: ");
  int count = 0;
  i64 err = 0;
  char **names = list_dir("/bin", &count, &err);
  for (int i = 0; names && i < count; i++) print("%s ", names[i]);
  print("\n");
  return 0;
}

static void apply_redirects(struct command *c) {
  if (c->in) {
    int fd = (int)sys_open(c->in, O_RDONLY, 0);
    if (fd < 0) {
      eprint("sh: %s: %s\n", c->in, errstr(fd));
      exit(1);
    }
    sys_dup2(fd, 0);
    sys_close(fd);
  }
  if (c->out) {
    int fd = (int)sys_open(c->out, O_WRONLY | O_CREAT | (c->out_append ? O_APPEND : O_TRUNC), 0644);
    if (fd < 0) {
      eprint("sh: %s: %s\n", c->out, errstr(fd));
      exit(1);
    }
    sys_dup2(fd, 1);
    sys_close(fd);
  }
  if (c->err) {
    int fd = (int)sys_open(c->err, O_WRONLY | O_CREAT | (c->err_append ? O_APPEND : O_TRUNC), 0644);
    if (fd < 0) exit(1);
    sys_dup2(fd, 2);
    sys_close(fd);
  }
  if (c->err_to_out) sys_dup2(1, 2);
}

static void exec_command(struct command *c) {
  if (is_builtin(c->argv[0])) exit(run_builtin(c));
  char *full = find_in_path(c->argv[0]);
  if (!full) {
    eprint("sh: %s: command not found\n", c->argv[0]);
    exit(127);
  }
  i64 r = sys_execve(full, c->argv, environ);
  eprint("sh: %s: %s\n", c->argv[0], errstr(r));
  exit(r == -ENOENT ? 127 : 126);
}

static int status_code(int st) {
  if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  return WEXITSTATUS(st);
}

// Runs one pipeline; returns its exit status.
static int run_pipeline(struct command *cmds, int n, int background) {
  if (n == 1 && cmds[0].argc == 0) return 0;

  // Variable assignments on their own: NAME=value
  if (n == 1) {
    int all_assign = 1;
    for (int i = 0; i < cmds[0].argc; i++) {
      char *eq = cmds[0].argv[i];
      if (!name_char(*eq) || (*eq >= '0' && *eq <= '9')) all_assign = 0;
      while (name_char(*eq)) eq++;
      if (*eq != '=') all_assign = 0;
    }
    if (all_assign) {
      for (int i = 0; i < cmds[0].argc; i++) {
        char *eq = cmds[0].argv[i];
        while (*eq != '=') eq++;
        *eq = 0;
        set_env(cmds[0].argv[i], eq + 1);
      }
      return 0;
    }
    // A lone built-in runs in the shell itself so it can change its state.
    if (is_builtin(cmds[0].argv[0]) && !background && !cmds[0].in && !cmds[0].out && !cmds[0].err) {
      return run_builtin(&cmds[0]);
    }
  }

  int pids[MAX_CMDS];
  int pgid = 0;
  int prev_read = -1;
  for (int i = 0; i < n; i++) {
    int fds[2] = {-1, -1};
    if (i < n - 1 && sys_pipe(fds) < 0) {
      eprint("sh: cannot create pipe\n");
      return 1;
    }
    int pid = (int)sys_fork();
    if (pid < 0) {
      eprint("sh: fork failed: %s\n", errstr(pid));
      return 1;
    }
    if (pid == 0) {
      // Child: own process group, default signals, then plumbing.
      sys_setpgid(0, pgid);
      if (interactive && !background && pgid == 0) {
        int self = (int)sys_getpid();
        sys_ioctl(0, TIOCSPGRP, &self);
      }
      set_handler(SIGINT, (void (*)(int))SIG_DFL, 0);
      set_handler(SIGQUIT, (void (*)(int))SIG_DFL, 0);
      set_handler(20 /* SIGTSTP */, (void (*)(int))SIG_DFL, 0);
      set_handler(22 /* SIGTTOU */, (void (*)(int))SIG_DFL, 0);
      if (prev_read >= 0) {
        sys_dup2(prev_read, 0);
        sys_close(prev_read);
      }
      if (fds[1] >= 0) {
        sys_dup2(fds[1], 1);
        sys_close(fds[1]);
        sys_close(fds[0]);
      }
      apply_redirects(&cmds[i]);
      exec_command(&cmds[i]);
    }
    if (pgid == 0) pgid = pid;
    sys_setpgid(pid, pgid);
    pids[i] = pid;
    if (prev_read >= 0) sys_close(prev_read);
    if (fds[1] >= 0) sys_close(fds[1]);
    prev_read = fds[0];
  }
  if (background) {
    last_bg_pid = pids[n - 1];
    print("[%d]\n", last_bg_pid);
    return 0;
  }
  if (interactive) sys_ioctl(0, TIOCSPGRP, &pgid);
  int status = 0;
  for (int i = 0; i < n; i++) {
    int st = 0;
    i64 r;
    do r = sys_wait4(pids[i], &st, 0, NULL);
    while (r == -EINTR);
    if (i == n - 1) status = status_code(st);
    if (i == n - 1 && WIFSIGNALED(st) && WTERMSIG(st) != SIGINT && WTERMSIG(st) != SIGPIPE) {
      eprint("%s\n", WTERMSIG(st) == SIGKILL ? "Killed" : WTERMSIG(st) == SIGSEGV ? "Segmentation fault" : "Terminated");
    }
  }
  if (interactive) sys_ioctl(0, TIOCSPGRP, &shell_pgid);
  return status;
}

// Runs one pipeline given as text. Expansion happens here, immediately
// before execution, so that earlier commands on the same line (assignments,
// $?) are visible.
static int run_segment(const char *text, int background) {
  static struct token toks[512];
  static struct command cmds[MAX_CMDS];
  tokenize(text, toks, 512);
  int n = 0;
  memset(cmds, 0, sizeof cmds);
  struct command *c = &cmds[n++];
  for (int i = 0; toks[i].type != T_END; i++) {
    int t = toks[i].type;
    if (t == T_WORD) add_word(c, &toks[i]);
    else if (t == T_PIPE) {
      if (n >= MAX_CMDS || c->argc == 0) goto syntax;
      c = &cmds[n++];
    } else if (t >= T_IN && t <= T_ERRAPPEND) {
      if (toks[i + 1].type != T_WORD) goto syntax;
      char *target = toks[++i].text;
      if (t == T_IN) c->in = target;
      else if (t == T_OUT) c->out = target, c->out_append = 0;
      else if (t == T_APPEND) c->out = target, c->out_append = 1;
      else if (t == T_ERR) c->err = target, c->err_append = 0;
      else c->err = target, c->err_append = 1;
    } else if (t == T_ERR2OUT) c->err_to_out = 1;
    else goto syntax;
  }
  if (n > 1 && c->argc == 0) goto syntax;
  for (int k = 0; k < n; k++) cmds[k].argv[cmds[k].argc] = NULL;
  return run_pipeline(cmds, n, background);
syntax:
  eprint("sh: syntax error\n");
  return 2;
}

// Splits a line into pipelines at ; && || & and runs them in order.
static int run_line(const char *line) {
  const char *s = line;
  int joined = T_SEMI; // how this pipeline is joined to the previous one
  while (*s) {
    const char *start = s;
    int sep = T_END;
    char quote = 0;
    for (; *s; s++) {
      if (quote) {
        if (*s == quote) quote = 0;
        else if (*s == '\\' && quote == '"' && s[1]) s++;
        continue;
      }
      if (*s == '\'' || *s == '"') quote = *s;
      else if (*s == '\\' && s[1]) s++;
      else if (*s == ';' || *s == '\n') { sep = T_SEMI; break; }
      else if (*s == '&' && s[1] == '&') { sep = T_AND; break; }
      else if (*s == '|' && s[1] == '|') { sep = T_OR; break; }
      else if (*s == '&' && !(s > start && s[-1] == '>')) { sep = T_BG; break; }
      else if (*s == '#' && (s == start || s[-1] == ' ' || s[-1] == '\t')) {
        // A comment runs to the end of the line.
        const char *e = s;
        while (*e && *e != '\n') e++;
        usize n = (usize)(s - start);
        char *seg = alloc(n + 1);
        memcpy(seg, start, n);
        seg[n] = 0;
        s = e;
        start = seg;
        sep = *e ? T_SEMI : T_END;
        goto have_segment;
      }
    }
    {
      usize n = (usize)(s - start);
      char *seg = alloc(n + 1);
      memcpy(seg, start, n);
      seg[n] = 0;
      start = seg;
    }
  have_segment:
    if (*s) s += (sep == T_AND || sep == T_OR) ? 2 : 1;
    int skip = (joined == T_AND && last_status != 0) || (joined == T_OR && last_status == 0);
    if (!skip) last_status = run_segment(start, sep == T_BG);
    joined = (sep == T_AND || sep == T_OR) ? sep : T_SEMI;
  }
  return last_status;
}

static void reap_background(void) {
  int st;
  while (sys_wait4(-1, &st, WNOHANG, NULL) > 0) {
  }
}

static void prompt(void) {
  char cwd[512];
  if (sys_getcwd(cwd, sizeof cwd) <= 0) cwd[0] = '?', cwd[1] = 0;
  const char *home = getenv("HOME");
  usize hl = home ? strlen(home) : 0;
  const char *shown = cwd;
  char tilde[512];
  if (hl > 1 && !strncmp(cwd, home, hl) && (cwd[hl] == 0 || cwd[hl] == '/')) {
    tilde[0] = '~';
    memcpy(tilde + 1, cwd + hl, strlen(cwd + hl) + 1);
    shown = tilde;
  }
  print("\033[1;32mroot@h5box\033[0m:\033[1;34m%s\033[0m# ", shown);
}

static int run_script(int fd) {
  usize len;
  char *buf = slurp(fd, &len);
  buf[len] = 0;
  for (usize start = 0; start < len;) {
    usize end = start;
    while (end < len && buf[end] != '\n') end++;
    buf[end] = 0;
    run_line(buf + start);
    start = end + 1;
  }
  return last_status;
}

static int cmd_sh(int argc, char **argv) {
  if (argc >= 3 && !strcmp(argv[1], "-c")) return run_line(argv[2]);
  if (argc >= 2) {
    int fd = (int)sys_open(argv[1], O_RDONLY, 0);
    if (fd < 0) {
      fail(argv[1], fd);
      return 127;
    }
    return run_script(fd);
  }
  struct ktermios tio;
  interactive = sys_ioctl(0, TCGETS, &tio) == 0;
  if (!interactive) return run_script(0);

  // Interactive: take charge of the terminal and survive ^C.
  shell_pgid = (int)sys_getpgid(0);
  sys_ioctl(0, TIOCSPGRP, &shell_pgid);
  set_handler(SIGINT, on_sigint, 0);
  set_handler(SIGQUIT, (void (*)(int))SIG_IGN, 0);
  set_handler(20 /* SIGTSTP */, (void (*)(int))SIG_IGN, 0);
  set_handler(22 /* SIGTTOU */, (void (*)(int))SIG_IGN, 0);
  set_handler(21 /* SIGTTIN */, (void (*)(int))SIG_IGN, 0);
  static char line[4096];
  for (;;) {
    reap_background();
    prompt();
    usize len = 0;
    for (;;) {
      i64 n = sys_read(0, line + len, sizeof line - 1 - len);
      if (n == -EINTR) {
        // ^C at the prompt: start a fresh line.
        len = 0;
        got_sigint = 0;
        prompt();
        continue;
      }
      if (n <= 0) {
        if (len == 0) {
          print("exit\n");
          return last_status;
        }
        break;
      }
      len += (usize)n;
      if (line[len - 1] == '\n' || len >= sizeof line - 1) break;
    }
    line[len] = 0;
    run_line(line);
  }
}

// --- host commands (begin) ---
// hostcmd: what a command of the embedding application runs as
// (docs/host-commands.md). Registering one puts "#!/bin/toolbox hostcmd" at
// /usr/local/bin/<name>, so this runs as `toolbox hostcmd PATH ARG...`. It
// hands the call to /dev/hostcmd (src/kernel/hostcmd.ts) and does what the
// device says: read stdin, only when asked (input typed ahead for the next
// command stays where it is), write stdout and stderr, exit. Records: u32
// type, u32 length (little-endian), then the bytes.

#define HC_HEADER 8
#define HC_MAX_DATA 65536
#define HC_CALL 1
#define HC_STDIN 2
#define HC_READ 1
#define HC_OUT 2
#define HC_ERR 3
#define HC_EXIT 4
#define PR_SET_NAME 15


static u32 hc_get32(const u8 *p) { return (u32)p[0] | (u32)p[1] << 8 | (u32)p[2] << 16 | (u32)p[3] << 24; }
static void hc_put32(u8 *p, u32 v) { p[0] = (u8)v, p[1] = (u8)(v >> 8), p[2] = (u8)(v >> 16), p[3] = (u8)(v >> 24); }

/** All of `len` bytes, or the error. */
static i64 hc_write(int fd, const u8 *buf, usize len) {
  while (len) {
    i64 n = sys_write(fd, buf, len);
    if (n == -EINTR) continue;
    if (n <= 0) return n < 0 ? n : -EIO;
    buf += n;
    len -= (usize)n;
  }
  return 0;
}

static u8 *hc_put_str(u8 *p, const char *str) {
  usize n = strlen(str) + 1;
  memcpy(p, str, n);
  return p + n;
}

static i64 hc_call(int dev, int argc, char **argv) {
  int envc = 0;
  usize size = HC_HEADER + 12;
  for (int i = 0; i < argc; i++) size += strlen(argv[i]) + 1;
  for (char **e = environ; e && *e; e++, envc++) size += strlen(*e) + 1;
  // Which of stdin, stdout and stderr are terminals (bits 1, 2, 4).
  u32 tty = 0;
  struct ktermios t;
  for (int fd = 0; fd < 3; fd++)
    if (sys_ioctl(fd, TCGETS, &t) == 0) tty |= 1u << fd;
  u8 *rec = alloc(size), *p = rec + HC_HEADER + 12;
  hc_put32(rec, HC_CALL);
  hc_put32(rec + 4, (u32)(size - HC_HEADER));
  hc_put32(rec + 8, (u32)argc);
  hc_put32(rec + 12, (u32)envc);
  hc_put32(rec + 16, tty);
  for (int i = 0; i < argc; i++) p = hc_put_str(p, argv[i]);
  for (int i = 0; i < envc; i++) p = hc_put_str(p, environ[i]);
  return hc_write(dev, rec, size);
}

static int cmd_hostcmd(int argc, char **argv) {
  if (argc < 2) {
    eprint("usage: toolbox hostcmd COMMAND [ARG...]\n");
    return 2;
  }
  // The command is what the script that ran this is called (argv[1]); ps shows that name.
  const char *name = base_name(argv[1]);
  prog = name;
  sys_prctl(PR_SET_NAME, name, 0, 0, 0);
  int dev = (int)sys_open("/dev/hostcmd", O_RDWR | O_CLOEXEC, 0);
  if (dev < 0) {
    eprint("%s: /dev/hostcmd: %s\n", name, errstr(dev));
    return 127;
  }
  argv[1] = (char *)name;
  i64 r = hc_call(dev, argc - 1, argv + 1);
  if (r == -ENOENT) {
    eprint("%s: not a command of this box's host application (any more)\n", name);
    return 127;
  }
  if (r == -EAGAIN) {
    eprint("%s: too many calls to the host application are in progress; try again later\n", name);
    return 126;
  }
  if (r < 0) return fail("/dev/hostcmd", r), 126;
  // One record each way; allocated here, so that other applets do not carry them.
  u8 *hc_in = alloc(HC_HEADER + HC_MAX_DATA), *hc_out = alloc(HC_HEADER + HC_MAX_DATA);
  u32 want = 0; // a READ waiting: read up to this much of stdin
  for (;;) {
    if (want) {
      // What the device has comes first: the page may write while it waits for input (a prompt, progress).
      struct kpollfd fds[2] = {{dev, POLLIN, 0}, {0, POLLIN, 0}};
      r = sys_poll(fds, 2, -1);
      if (r == -EINTR) continue;
      if (r < 0 || !(fds[0].revents & POLLIN)) {
        i64 n = sys_read(0, hc_out + HC_HEADER, want);
        if (n == -EINTR) continue;
        // An error reading stdin is its end, for the page.
        if (n < 0) n = 0;
        hc_put32(hc_out, HC_STDIN);
        hc_put32(hc_out + 4, (u32)n);
        r = hc_write(dev, hc_out, HC_HEADER + (usize)n);
        if (r < 0) return fail("/dev/hostcmd", r), 126;
        want = 0;
        continue;
      }
    }
    i64 n = sys_read(dev, hc_in, HC_HEADER + HC_MAX_DATA);
    if (n == -EINTR) continue;
    if (n < HC_HEADER) return fail("/dev/hostcmd", n < 0 ? n : -EIO), 126;
    u32 type = hc_get32(hc_in), len = hc_get32(hc_in + 4);
    const u8 *data = hc_in + HC_HEADER;
    if (type == HC_OUT || type == HC_ERR) {
      r = hc_write(type == HC_OUT ? 1 : 2, data, len);
      if (r < 0) {
        // As cat does when its output goes away (with SIGPIPE ignored; otherwise it killed us already).
        if (type == HC_OUT) eprint("%s: write error: %s\n", name, errstr(r));
        return 1;
      }
    } else if (type == HC_READ && len >= 4) {
      want = hc_get32(data);
      if (want == 0 || want > HC_MAX_DATA) want = HC_MAX_DATA;
    } else if (type == HC_EXIT && len >= 4) {
      return (int)(hc_get32(data) & 0xff);
    }
  }
}
// --- host commands (end) ---

// --- browser bridge (begin) ---
// chrome: fake Chromium executable for Playwright (docs/browser.md). Stubs at
// /opt/google/chrome/chrome and ~/.cache/ms-playwright/... use "#!/bin/toolbox chrome".
// Connects to /run/h5box/browser, sends a NUL-delimited hello frame with argv,
// checks for ready/error, and shuttles NUL-delimited CDP frames between fd 3/4
// and the Unix socket using non-blocking poll().

static void ch_push(u8 **buf, usize *len, usize *cap, const void *src, usize n) {
  if (*len + n > *cap) {
    usize nc = *cap ? *cap * 2 : 1024;
    while (nc < *len + n) nc *= 2;
    u8 *nb = alloc(nc);
    if (*len) memcpy(nb, *buf, *len);
    *buf = nb;
    *cap = nc;
  }
  memcpy(*buf + *len, src, n);
  *len += n;
}

static void ch_push_str(u8 **buf, usize *len, usize *cap, const char *s) {
  ch_push(buf, len, cap, s, strlen(s));
}

static void ch_push_json_str(u8 **buf, usize *len, usize *cap, const char *s) {
  static const char hex[] = "0123456789abcdef";
  u8 q = '"';
  ch_push(buf, len, cap, &q, 1);
  for (; *s; s++) {
    u8 c = (u8)*s;
    if (c == '"' || c == '\\') {
      u8 esc[2] = {'\\', c};
      ch_push(buf, len, cap, esc, 2);
    } else if (c < 0x20) {
      u8 esc[6] = {'\\', 'u', '0', '0', (u8)hex[c >> 4], (u8)hex[c & 15]};
      ch_push(buf, len, cap, esc, 6);
    } else {
      ch_push(buf, len, cap, &c, 1);
    }
  }
  ch_push(buf, len, cap, &q, 1);
}

static void ch_push_i64(u8 **buf, usize *len, usize *cap, i64 v) {
  char tmp[32];
  int i = 0;
  u64 u = v < 0 ? (u64)(-v) : (u64)v;
  if (v < 0) tmp[i++] = '-';
  char rev[32];
  int r = 0;
  do {
    rev[r++] = (char)('0' + (u % 10));
    u /= 10;
  } while (u);
  while (r--) tmp[i++] = rev[r];
  ch_push(buf, len, cap, tmp, (usize)i);
}

static void ch_set_nonblock(int fd) {
  i64 fl = sys_fcntl(fd, F_GETFL, 0);
  if (fl >= 0) sys_fcntl(fd, F_SETFL, (int)(fl | O_NONBLOCK));
}

static const char *ch_find(const char *hay, const char *needle) {
  usize n = strlen(needle);
  if (!n) return hay;
  for (; *hay; hay++) if (!strncmp(hay, needle, n)) return hay;
  return NULL;
}

static void ch_shift(u8 *dst, const u8 *src, usize n) {
  for (usize i = 0; i < n; i++) dst[i] = src[i];
}

static int cmd_chrome(int argc, char **argv) {
  // Invoked via shebang ("#!/bin/toolbox chrome"): argv[1] is the script path.
  int start = (argc >= 2 && argv[1][0] == '/') ? 2 : 1;
  const char *name = (start == 2) ? base_name(argv[1]) : "chrome";
  prog = name;
  sys_prctl(PR_SET_NAME, name, 0, 0, 0);
  set_handler(SIGPIPE, (void (*)(int))SIG_IGN, 0);

  int has_pipe = 0, has_port = 0;
  for (int i = start; i < argc; i++) {
    if (!strcmp(argv[i], "--version") || !strcmp(argv[i], "-version")) {
      print("Chromium 159.0.0.0 h5box\n");
      return 0;
    }
    if (!strcmp(argv[i], "--remote-debugging-pipe")) has_pipe = 1;
    else if (!strncmp(argv[i], "--remote-debugging-port=", 24) || !strcmp(argv[i], "--remote-debugging-port")) has_port = 1;
  }
  if (has_port && !has_pipe) {
    eprint("%s: --remote-debugging-port is not supported in h5box; use --remote-debugging-pipe\n", name);
    return 1;
  }

  int sock = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) return fail("socket", sock), 1;
  struct ksockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_UNIX;
  const char *spath = "/run/h5box/browser";
  memcpy(addr.path, spath, strlen(spath));
  i64 r = sys_connect(sock, &addr, sizeof addr);
  if (r < 0) {
    eprint("%s: cannot connect to %s: %s\n", name, spath, errstr(r));
    sys_close(sock);
    return 1;
  }

  // Send NUL-delimited hello frame with pid and argv.
  u8 *hello = NULL;
  usize hlen = 0, hcap = 0;
  ch_push_str(&hello, &hlen, &hcap, "{\"type\":\"hello\",\"pid\":");
  ch_push_i64(&hello, &hlen, &hcap, sys_getpid());
  ch_push_str(&hello, &hlen, &hcap, ",\"argv\":[");
  for (int i = start; i < argc; i++) {
    if (i > start) ch_push_str(&hello, &hlen, &hcap, ",");
    ch_push_json_str(&hello, &hlen, &hcap, argv[i]);
  }
  ch_push_str(&hello, &hlen, &hcap, "]}");
  u8 nul = 0;
  ch_push(&hello, &hlen, &hcap, &nul, 1);
  if (hc_write(sock, hello, hlen) < 0) {
    eprint("%s: failed to send hello to browser bridge\n", name);
    sys_close(sock);
    return 1;
  }

  // Read initial ready/error reply up to NUL; keep any trailing bytes for fd 4.
  enum { CH_BUF = 65536 };
  u8 *s2c = alloc(CH_BUF), *c2s = alloc(CH_BUF);
  usize rlen = 0, nul_at = 0;
  int found = 0;
  while (!found) {
    if (rlen >= CH_BUF) {
      eprint("%s: browser bridge handshake frame too large\n", name);
      sys_close(sock);
      return 1;
    }
    i64 n = sys_read(sock, s2c + rlen, CH_BUF - rlen);
    if (n == -EINTR) continue;
    if (n <= 0) {
      eprint("%s: browser bridge closed before ready\n", name);
      sys_close(sock);
      return 1;
    }
    for (usize i = rlen; i < rlen + (usize)n; i++) {
      if (s2c[i] == 0) {
        nul_at = i;
        found = 1;
        break;
      }
    }
    rlen += (usize)n;
  }
  const char *reply = (const char *)s2c;
  if (!ch_find(reply, "\"ready\"")) {
    // Extract "message":"..." if present, else print raw JSON reply.
    const char *m = ch_find(reply, "\"message\":\"");
    if (m) {
      m += 11;
      eprint("%s: ", name);
      for (; *m && *m != '"'; m++) {
        if (*m == '\\' && m[1]) m++;
        char ch = *m;
        sys_write(2, &ch, 1);
      }
      sys_write(2, "\n", 1);
    } else {
      eprint("%s: %s\n", name, reply);
    }
    sys_close(sock);
    return 1;
  }

  // Move any bytes received after the handshake NUL to the front of s2c.
  usize s2c_off = 0, s2c_len = rlen - (nul_at + 1);
  if (s2c_len) ch_shift(s2c, s2c + nul_at + 1, s2c_len);
  usize c2s_off = 0, c2s_len = 0;

  // Without fd 3/4 pipe (e.g. launched manually with a URL): wait until host closes.
  int pipe_ok = has_pipe && sys_fcntl(3, F_GETFL, 0) >= 0 && sys_fcntl(4, F_GETFL, 0) >= 0;
  if (!pipe_ok) {
    if (has_pipe) {
      eprint("%s: --remote-debugging-pipe requires open fd 3 and fd 4\n", name);
      sys_close(sock);
      return 1;
    }
    for (;;) {
      i64 n = sys_read(sock, s2c, CH_BUF);
      if (n == -EINTR) continue;
      if (n <= 0) break;
    }
    sys_close(sock);
    return 0;
  }

  ch_set_nonblock(sock);
  ch_set_nonblock(3);
  ch_set_nonblock(4);
  int c_eof = 0, s_eof = 0;

  for (;;) {
    if (s_eof && s2c_len == 0) break;
    if (c_eof && c2s_len == 0) break;
    struct kpollfd fds[3];
    int nfds = 0, idx_in = -1, idx_out = -1, idx_sock = -1;
    if (!c_eof && c2s_len < CH_BUF) {
      idx_in = nfds;
      fds[nfds++] = (struct kpollfd){3, POLLIN, 0};
    }
    if (s2c_len > 0) {
      idx_out = nfds;
      fds[nfds++] = (struct kpollfd){4, POLLOUT, 0};
    }
    short sev = 0;
    if (!s_eof && s2c_len < CH_BUF) sev |= POLLIN;
    if (c2s_len > 0) sev |= POLLOUT;
    if (sev) {
      idx_sock = nfds;
      fds[nfds++] = (struct kpollfd){sock, sev, 0};
    }
    if (nfds == 0) break;
    i64 pr = sys_poll(fds, (u64)nfds, -1);
    if (pr == -EINTR) continue;
    if (pr < 0) break;

    if (idx_in >= 0 && (fds[idx_in].revents & (POLLIN | POLLHUP | POLLERR))) {
      if (c2s_off && c2s_len) ch_shift(c2s, c2s + c2s_off, c2s_len);
      c2s_off = 0;
      i64 n = sys_read(3, c2s + c2s_len, CH_BUF - c2s_len);
      if (n > 0) c2s_len += (usize)n;
      else if (n == 0 || (n < 0 && n != -EAGAIN && n != -EINTR)) c_eof = 1;
    }
    if (idx_sock >= 0 && (fds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR))) {
      if (s2c_off && s2c_len) ch_shift(s2c, s2c + s2c_off, s2c_len);
      s2c_off = 0;
      i64 n = sys_read(sock, s2c + s2c_len, CH_BUF - s2c_len);
      if (n > 0) s2c_len += (usize)n;
      else if (n == 0 || (n < 0 && n != -EAGAIN && n != -EINTR)) s_eof = 1;
    }
    if (idx_sock >= 0 && c2s_len > 0 && (fds[idx_sock].revents & (POLLOUT | POLLERR | POLLHUP))) {
      i64 n = sys_write(sock, c2s + c2s_off, c2s_len);
      if (n > 0) {
        c2s_off += (usize)n;
        c2s_len -= (usize)n;
        if (c2s_len == 0) c2s_off = 0;
      } else if (n < 0 && n != -EAGAIN && n != -EINTR) {
        s_eof = 1;
        c2s_len = 0;
      }
    }
    if (idx_out >= 0 && s2c_len > 0 && (fds[idx_out].revents & (POLLOUT | POLLERR | POLLHUP))) {
      i64 n = sys_write(4, s2c + s2c_off, s2c_len);
      if (n > 0) {
        s2c_off += (usize)n;
        s2c_len -= (usize)n;
        if (s2c_len == 0) s2c_off = 0;
      } else if (n < 0 && n != -EAGAIN && n != -EINTR) {
        break;
      }
    }
  }
  sys_close(sock);
  return 0;
}

// --- desktop web-app runner (h5box-webapp) ---
static volatile int webapp_stop = 0;
static void on_webapp_stop(int sig) { (void)sig; webapp_stop = 1; }

static i64 wa_now_ms(void) {
  struct ktimespec ts;
  if (sys_clock_gettime(CLOCK_MONOTONIC, &ts) < 0) return 0;
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static void wa_sleep_ms(int ms) {
  struct ktimespec req = { ms / 1000, (ms % 1000) * 1000000L };
  sys_nanosleep(&req, NULL);
}

static void wa_stop_backend(int *child_p) {
  int child = *child_p;
  if (child <= 0) return;
  sys_kill(-child, SIGTERM);
  sys_kill(child, SIGTERM);
  int reaped = 0, st = 0;
  for (int i = 0; i < 50; i++) {
    if (!reaped) {
      i64 w = sys_wait4(child, &st, WNOHANG, NULL);
      if (w > 0 || w == -ECHILD) reaped = 1;
    }
    if (reaped && sys_kill(-child, 0) < 0) break;
    wa_sleep_ms(40);
  }
  if (!reaped || sys_kill(-child, 0) == 0) {
    sys_kill(-child, SIGKILL);
    sys_kill(child, SIGKILL);
    for (int i = 0; i < 20 && !reaped; i++) {
      i64 w = sys_wait4(child, &st, WNOHANG, NULL);
      if (w > 0 || w == -ECHILD) { reaped = 1; break; }
      wa_sleep_ms(20);
    }
  }
  *child_p = 0;
}

static int wa_parse_local_port(const char *url) {
  if (strncmp(url, "http://", 7) != 0) return 0;
  const char *p = url + 7;
  char host[64];
  usize hl = 0;
  if (*p == '[') {
    p++;
    while (*p && *p != ']' && hl < sizeof(host) - 1) host[hl++] = *p++;
    host[hl] = 0;
    if (*p == ']') p++;
  } else {
    while (*p && *p != ':' && *p != '/' && *p != '?' && *p != '#' && hl < sizeof(host) - 1) host[hl++] = *p++;
    host[hl] = 0;
  }
  if (strcmp(host, "localhost") && strcmp(host, "127.0.0.1") && strcmp(host, "::1")) return 0;
  if (*p == ':') {
    i64 port = parse_int(p + 1);
    return (port > 0 && port <= 65535) ? (int)port : 0;
  }
  return 80;
}

static int wa_tcp_ready(int port) {
  int fd = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 0;
  struct ksockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_INET;
  addr.port = htons((u16)port);
  addr.addr[0] = 127;
  addr.addr[3] = 1;
  i64 r = sys_connect(fd, &addr, sizeof addr);
  sys_close(fd);
  return r == 0;
}

static void wa_print_json_error(const char *name, const char *reply) {
  const char *m = ch_find(reply, "\"message\":\"");
  if (m) {
    m += 11;
    eprint("%s: ", name);
    for (; *m && *m != '"'; m++) {
      if (*m == '\\' && m[1]) m++;
      char ch = *m;
      sys_write(2, &ch, 1);
    }
    sys_write(2, "\n", 1);
  } else {
    eprint("%s: %s\n", name, reply);
  }
}

static int cmd_webapp(int argc, char **argv) {
  int start = (argc >= 2 && argv[1][0] == '/' && !strcmp(base_name(argv[0]), "webapp")) ? 2 : 1;
  const char *name = "h5box-webapp";
  prog = name;
  sys_prctl(PR_SET_NAME, name, 0, 0, 0);
  webapp_stop = 0;
  set_handler(SIGPIPE, (void (*)(int))SIG_IGN, 0);
  set_handler(SIGTERM, on_webapp_stop, 0);
  set_handler(SIGINT, on_webapp_stop, 0);

  const char *url = NULL;
  const char *title = "";
  const char *app_id = getenv("H5BOX_APP_ID");
  int width = 960, height = 640, timeout_sec = 30;
  int resizable = 1, frameless = 0;
  int cmd_idx = 0;

  for (int i = start; i < argc; i++) {
    const char *a = argv[i];
    if (!strcmp(a, "--")) {
      if (i + 1 < argc) cmd_idx = i + 1;
      break;
    }
    if (!strcmp(a, "-h") || !strcmp(a, "--help")) {
      print("usage: h5box-webapp --url <http://localhost:PORT/...> [--title <name>] [--width N] [--height N]\n"
            "                    [--timeout SEC] [--frameless] [--no-resize] [--app-id ID] [-- <backend> [args...]]\n");
      return 0;
    }
    if (!strcmp(a, "--url") && i + 1 < argc) url = argv[++i];
    else if (!strncmp(a, "--url=", 6)) url = a + 6;
    else if (!strcmp(a, "--title") && i + 1 < argc) title = argv[++i];
    else if (!strncmp(a, "--title=", 8)) title = a + 8;
    else if (!strcmp(a, "--width") && i + 1 < argc) width = (int)parse_int(argv[++i]);
    else if (!strncmp(a, "--width=", 8)) width = (int)parse_int(a + 8);
    else if (!strcmp(a, "--height") && i + 1 < argc) height = (int)parse_int(argv[++i]);
    else if (!strncmp(a, "--height=", 9)) height = (int)parse_int(a + 9);
    else if (!strcmp(a, "--timeout") && i + 1 < argc) timeout_sec = (int)parse_int(argv[++i]);
    else if (!strncmp(a, "--timeout=", 10)) timeout_sec = (int)parse_int(a + 10);
    else if (!strcmp(a, "--app-id") && i + 1 < argc) app_id = argv[++i];
    else if (!strncmp(a, "--app-id=", 9)) app_id = a + 9;
    else if (!strcmp(a, "--frameless")) frameless = 1;
    else if (!strcmp(a, "--no-resize")) resizable = 0;
    else if (a[0] != '-' && !url) url = a;
    else {
      eprint("%s: unknown option '%s'\n", name, a);
      return 2;
    }
  }
  if (!url || !*url) {
    eprint("%s: --url is required\n", name);
    return 2;
  }
  if (width <= 0) width = 960;
  if (height <= 0) height = 640;
  if (timeout_sec <= 0) timeout_sec = 30;

  int child = 0;
  if (cmd_idx > 0) {
    char *full = find_in_path(argv[cmd_idx]);
    if (!full) {
      eprint("%s: backend command not found: %s\n", name, argv[cmd_idx]);
      return 127;
    }
    i64 pid = sys_fork();
    if (pid < 0) {
      fail("fork", pid);
      return 1;
    }
    if (pid == 0) {
      sys_setpgid(0, 0);
      set_handler(SIGTERM, (void (*)(int))SIG_DFL, 0);
      set_handler(SIGINT, (void (*)(int))SIG_DFL, 0);
      set_handler(SIGPIPE, (void (*)(int))SIG_DFL, 0);
      i64 r = sys_execve(full, argv + cmd_idx, environ);
      eprint("%s: exec %s: %s\n", name, argv[cmd_idx], errstr(r));
      sys_exit_group(r == -ENOENT ? 127 : 126);
    }
    child = (int)pid;
    sys_setpgid(child, child);
  }

  // Wait until the local loopback HTTP server is accepting connections before opening the window.
  int port = wa_parse_local_port(url);
  if (port > 0) {
    i64 deadline = wa_now_ms() + (i64)timeout_sec * 1000;
    int ready = 0;
    while (!webapp_stop) {
      if (wa_tcp_ready(port)) { ready = 1; break; }
      if (child > 0) {
        int st = 0;
        i64 w = sys_wait4(child, &st, WNOHANG, NULL);
        if (w > 0) {
          child = 0;
          eprint("%s: backend exited (%d) before %s became ready\n", name, status_code(st), url);
          return 1;
        }
      }
      if (wa_now_ms() >= deadline) break;
      wa_sleep_ms(40);
    }
    if (!ready) {
      if (!webapp_stop) eprint("%s: timed out waiting for %s\n", name, url);
      wa_stop_backend(&child);
      return 1;
    }
  }
  if (webapp_stop) {
    wa_stop_backend(&child);
    return 0;
  }

  const char *spath = getenv("H5BOX_BROWSER_SOCKET");
  if (!spath || !*spath) spath = "/run/h5box/browser";
  int sock = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) {
    fail("socket", sock);
    wa_stop_backend(&child);
    return 1;
  }
  struct ksockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_UNIX;
  usize sl = strlen(spath);
  if (sl >= sizeof(addr.path)) sl = sizeof(addr.path) - 1;
  memcpy(addr.path, spath, sl);
  i64 cr = sys_connect(sock, &addr, sizeof addr);
  if (cr < 0) {
    eprint("%s: cannot connect to %s: %s\n", name, spath, errstr(cr));
    sys_close(sock);
    wa_stop_backend(&child);
    return 1;
  }

  // Handshake in mode: 'app'.
  u8 *msg = NULL;
  usize mlen = 0, mcap = 0;
  ch_push_str(&msg, &mlen, &mcap, "{\"type\":\"hello\",\"mode\":\"app\",\"protocolVersion\":1,\"pid\":");
  ch_push_i64(&msg, &mlen, &mcap, sys_getpid());
  if (app_id && *app_id) {
    ch_push_str(&msg, &mlen, &mcap, ",\"appId\":");
    ch_push_json_str(&msg, &mlen, &mcap, app_id);
  }
  ch_push_str(&msg, &mlen, &mcap, "}");
  u8 nul = 0;
  ch_push(&msg, &mlen, &mcap, &nul, 1);
  if (hc_write(sock, msg, mlen) < 0) {
    eprint("%s: failed to send hello\n", name);
    sys_close(sock);
    wa_stop_backend(&child);
    return 1;
  }

  enum { WA_BUF = 65536 };
  u8 *buf = alloc(WA_BUF);
  usize rlen = 0;
  int phase = 0; // 0: wait ready, 1: wait createWindow reply, 2: wait closed
  int rc = 0;

  while (!webapp_stop) {
    // Drain any complete NUL-delimited frames already in buf.
    int progressed = 0;
    while (1) {
      usize nul_at = (usize)-1;
      for (usize i = 0; i < rlen; i++) {
        if (buf[i] == 0) { nul_at = i; break; }
      }
      if (nul_at == (usize)-1) break;
      progressed = 1;
      const char *frame = (const char *)buf;
      if (phase == 0) {
        if (!ch_find(frame, "\"ready\"")) {
          wa_print_json_error(name, frame);
          rc = 1;
          goto done;
        }
        // Send app.createWindow.
        mlen = 0;
        ch_push_str(&msg, &mlen, &mcap, "{\"id\":1,\"method\":\"app.createWindow\",\"params\":{\"uid\":\"main\",\"title\":");
        ch_push_json_str(&msg, &mlen, &mcap, title);
        ch_push_str(&msg, &mlen, &mcap, ",\"url\":");
        ch_push_json_str(&msg, &mlen, &mcap, url);
        ch_push_str(&msg, &mlen, &mcap, ",\"width\":");
        ch_push_i64(&msg, &mlen, &mcap, width);
        ch_push_str(&msg, &mlen, &mcap, ",\"height\":");
        ch_push_i64(&msg, &mlen, &mcap, height);
        ch_push_str(&msg, &mlen, &mcap, ",\"resizable\":");
        ch_push_str(&msg, &mlen, &mcap, resizable ? "true" : "false");
        ch_push_str(&msg, &mlen, &mcap, ",\"frameless\":");
        ch_push_str(&msg, &mlen, &mcap, frameless ? "true" : "false");
        ch_push_str(&msg, &mlen, &mcap, ",\"askClose\":false}}");
        ch_push(&msg, &mlen, &mcap, &nul, 1);
        if (hc_write(sock, msg, mlen) < 0) {
          eprint("%s: failed to send app.createWindow\n", name);
          rc = 1;
          goto done;
        }
        phase = 1;
      } else if (phase == 1) {
        if (ch_find(frame, "\"id\":1")) {
          if (ch_find(frame, "\"error\"")) {
            wa_print_json_error(name, frame);
            rc = 1;
            goto done;
          }
          phase = 2;
        } else if (ch_find(frame, "\"app.closed\"") || ch_find(frame, "\"app.crashed\"")) {
          goto done;
        }
      } else {
        if (ch_find(frame, "\"app.closed\"") || ch_find(frame, "\"app.crashed\"")) {
          goto done;
        }
      }
      usize rem = rlen - (nul_at + 1);
      if (rem) ch_shift(buf, buf + nul_at + 1, rem);
      rlen = rem;
    }
    if (progressed) continue;

    if (child > 0) {
      int st = 0;
      i64 w = sys_wait4(child, &st, WNOHANG, NULL);
      if (w > 0 || w == -ECHILD) child = 0;
    }

    struct kpollfd pfd = { sock, POLLIN, 0 };
    i64 pr = sys_poll(&pfd, 1, 100);
    if (pr == -EINTR) continue;
    if (pr < 0) break;
    if (pr == 0) continue;
    if (rlen >= WA_BUF) {
      // Discard oversized single event frame gracefully.
      rlen = 0;
    }
    i64 n = sys_read(sock, buf + rlen, WA_BUF - rlen);
    if (n == -EINTR) continue;
    if (n <= 0) break;
    rlen += (usize)n;
  }

done:
  sys_close(sock);
  wa_stop_backend(&child);
  return rc;
}
// --- browser bridge (end) ---

// --- dispatch ---------------------------------------------------------------------------

struct applet {
  const char *name;
  int kind;
};

static int run_applet(int argc, char **argv) {
  const char *name = base_name(argv[0]);
  prog = name;
  if (!strcmp(name, "sh")) return cmd_sh(argc, argv);
  if (!strcmp(name, "echo")) return cmd_echo(argc, argv);
  if (!strcmp(name, "cat")) return cmd_cat(argc, argv);
  if (!strcmp(name, "ls")) return cmd_ls(argc, argv);
  if (!strcmp(name, "mkdir")) return cmd_mkdir(argc, argv);
  if (!strcmp(name, "rmdir")) return cmd_rmdir(argc, argv);
  if (!strcmp(name, "rm")) return cmd_rm(argc, argv);
  if (!strcmp(name, "cp")) return cmd_cp_mv(argc, argv, 0);
  if (!strcmp(name, "mv")) return cmd_cp_mv(argc, argv, 1);
  if (!strcmp(name, "ln")) return cmd_ln(argc, argv);
  if (!strcmp(name, "touch")) return cmd_touch(argc, argv);
  if (!strcmp(name, "chmod")) return cmd_chmod(argc, argv);
  if (!strcmp(name, "pwd")) return cmd_pwd();
  if (!strcmp(name, "head")) return cmd_head_tail(argc, argv, 0);
  if (!strcmp(name, "tail")) return cmd_head_tail(argc, argv, 1);
  if (!strcmp(name, "wc")) return cmd_wc(argc, argv);
  if (!strcmp(name, "grep")) return cmd_grep(argc, argv);
  if (!strcmp(name, "sort")) return cmd_sort(argc, argv);
  if (!strcmp(name, "tee")) return cmd_tee(argc, argv);
  if (!strcmp(name, "seq")) return cmd_seq(argc, argv);
  if (!strcmp(name, "yes")) return cmd_yes(argc, argv);
  if (!strcmp(name, "env")) return cmd_env(argc, argv);
  if (!strcmp(name, "printenv")) return print_environment();
  if (!strcmp(name, "uname")) return cmd_uname(argc, argv);
  if (!strcmp(name, "hostname")) return cmd_hostname();
  if (!strcmp(name, "sleep")) return cmd_sleep(argc, argv);
  if (!strcmp(name, "kill")) return cmd_kill(argc, argv);
  if (!strcmp(name, "ps")) return cmd_ps();
  if (!strcmp(name, "date")) return cmd_date();
  if (!strcmp(name, "which")) return cmd_which(argc, argv);
  if (!strcmp(name, "httpd")) return cmd_httpd(argc, argv);
  if (!strcmp(name, "curl")) return cmd_curl(argc, argv);
  if (!strcmp(name, "whoami")) return print(sys_getuid() == 0 ? "root\n" : "user\n"), 0;
  if (!strcmp(name, "id")) return print("uid=%d gid=%d\n", (int)sys_getuid(), (int)sys_getgid()), 0;
  if (!strcmp(name, "clear")) return print("\033[H\033[2J\033[3J"), 0;
  if (!strcmp(name, "true")) return 0;
  if (!strcmp(name, "false")) return 1;
  // --- host commands (begin) ---
  if (!strcmp(name, "hostcmd")) return cmd_hostcmd(argc, argv);
  // --- host commands (end) ---
  if (!strcmp(name, "chrome")) return cmd_chrome(argc, argv);
  if (!strcmp(name, "h5box-webapp") || !strcmp(name, "webapp")) return cmd_webapp(argc, argv);
  if (!strcmp(name, "toolbox")) {
    if (argc > 1) return run_applet(argc - 1, argv + 1);
    print("toolbox: multi-call binary. Applets:\n  sh echo cat ls mkdir rmdir rm cp mv ln touch chmod pwd head tail wc grep sort\n"
          "  tee seq yes env printenv uname hostname sleep kill ps date which whoami id clear true false\n"
          "  httpd curl\n");
    return 0;
  }
  eprint("toolbox: unknown applet '%s'\n", name);
  return 127;
}

int app_main(int argc, char **argv) { return run_applet(argc, argv); }
