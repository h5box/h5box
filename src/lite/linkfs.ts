// The file system of a lite box: just-bash's MountableFs (memory, with the page's directories mounted into it:
// dirfs.ts), with every path resolved through the symbolic links on it before it is used (docs/lite.md, 符号链接).
//
// just-bash resolves links inside one file system only, and its memory only where it reads: what is written through
// a link to a directory is kept under the name it was written by, where nothing reads it; and MountableFs picks the
// file system by the path as written, so a link into a mount ends in the memory that the mount covers. Here a path
// is walked from the root as a kernel walks it: a name that is a link gives way to what it points to (the last name
// only for what follows links: reading, writing, listing, stat, chmod, copying without -r), and what comes out names
// its file with no link on the way, in memory or in a mount. A mount holds no links (DirFs): the walk ends where one
// begins.

import { MountableFs, type CpOptions, type CreateExclusiveOptions, type FileContent, type FsStat, type MkdirOptions, type MountableFsOptions, type RmOptions } from 'just-bash/browser';

/** As many links as a kernel follows on one path. */
const MAX_LINKS = 40;

type ReadOptions = Parameters<MountableFs['readFile']>[1];
type WriteOptions = Parameters<MountableFs['writeFile']>[2];

export class LinkFs extends MountableFs {
  private readonly mountedAt: (path: string) => boolean;

  /**
   * `mountedAt` says where directories are mounted, for a file system laid over the one that has them (a command
   * line's own: service.ts); without it, where they are mounted in this one.
   */
  constructor(options: MountableFsOptions, mountedAt?: (path: string) => boolean) {
    super(options);
    this.mountedAt = mountedAt ?? ((path) => this.isMountPoint(path));
  }

  /**
   * `path` as it names its file with no link on the way: the links before its last name resolved, and its last
   * name too if that is a link and `follow`. What is not there stays as written: the operation says so. ELOOP
   * after MAX_LINKS links.
   */
  private async real(path: string, follow: boolean, op: string): Promise<string> {
    let names = this.resolvePath('/', path).split('/').filter(Boolean);
    let at = '';
    for (let links = 0; names.length > 0; ) {
      const next = `${at}/${names[0]}`;
      if (this.mountedAt(next)) return [next, ...names.slice(1)].join('/');
      const target = names.length > 1 || follow ? await this.linkAt(next) : null;
      names = names.slice(1);
      if (target === null) at = next;
      else {
        if (++links > MAX_LINKS) throw Object.assign(new Error(`ELOOP: too many levels of symbolic links, ${op} '${path}'`), { code: 'ELOOP' });
        // From the directory the link is in.
        names = [...this.resolvePath(at || '/', target).split('/').filter(Boolean), ...names];
        at = '';
      }
    }
    return at || '/';
  }

  /** `path` with every link on it resolved, whether what it names is there or not: where a directory mounted at it is. */
  where(path: string): Promise<string> {
    return this.real(path, true, 'mount');
  }

  /** What the link at `path` (resolved so far) points to; null where there is no link. */
  private async linkAt(path: string): Promise<string | null> {
    try {
      return (await super.lstat(path)).isSymbolicLink ? await super.readlink(path) : null;
    } catch {
      return null;
    }
  }

  // --- what follows a link in the last name ---

  override async readFile(path: string, options?: ReadOptions): Promise<string> {
    return super.readFile(await this.real(path, true, 'open'), options);
  }

  override async readFileBytes(path: string): ReturnType<MountableFs['readFileBytes']> {
    return super.readFileBytes(await this.real(path, true, 'open'));
  }

  override async readFileBuffer(path: string): Promise<Uint8Array> {
    return super.readFileBuffer(await this.real(path, true, 'open'));
  }

  override async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    return super.writeFile(await this.real(path, true, 'open'), content, options);
  }

  override async appendFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    return super.appendFile(await this.real(path, true, 'open'), content, options);
  }

  /** False for links in a circle too, as for anything that cannot be reached. */
  override async exists(path: string): Promise<boolean> {
    const real = await this.real(path, true, 'access').catch(() => null);
    return real !== null && super.exists(real);
  }

  override async stat(path: string): Promise<FsStat> {
    return super.stat(await this.real(path, true, 'stat'));
  }

  override async readdir(path: string): Promise<string[]> {
    return super.readdir(await this.real(path, true, 'scandir'));
  }

  override async chmod(path: string, mode: number): Promise<void> {
    return super.chmod(await this.real(path, true, 'chmod'), mode);
  }

  override async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
    return super.utimes(await this.real(path, true, 'utimes'), atime, mtime);
  }

  override async realpath(path: string): Promise<string> {
    return super.realpath(await this.real(path, true, 'realpath'));
  }

  // --- what takes the last name as it is: a link is looked at, made, removed or renamed itself ---

  override async lstat(path: string): Promise<FsStat> {
    return super.lstat(await this.real(path, false, 'lstat'));
  }

  override async readlink(path: string): Promise<string> {
    return super.readlink(await this.real(path, false, 'readlink'));
  }

  override async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    return super.mkdir(await this.real(path, false, 'mkdir'), options);
  }

  override async createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    return super.createExclusive(await this.real(path, false, options.directory ? 'mkdir' : 'open'), options);
  }

  override async rm(path: string, options?: RmOptions): Promise<void> {
    return super.rm(await this.real(path, false, 'rm'), options);
  }

  /** As cp: without -r it opens what it copies and what it writes, a link in the last name of either followed; with -r a link is copied as a link. */
  override async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const follow = !options?.recursive;
    return super.cp(await this.real(src, follow, 'cp'), await this.real(dest, follow, 'cp'), options);
  }

  /** As rename(2): the file itself at another mount of its directory (dirfs.ts) is left as it is. */
  override async mv(src: string, dest: string): Promise<void> {
    const from = await this.real(src, false, 'mv');
    const to = await this.real(dest, false, 'mv');
    if (this.mountOf(from) !== this.mountOf(to)) {
      const [a, b] = await Promise.all([from, to].map((p) => super.lstat(p).catch(() => null)));
      if (a?.identity !== undefined && a.identity === b?.identity) return;
    }
    return super.mv(from, to);
  }

  /** Where the mount that `path` (with no link on it) is in is mounted; "" for the box's memory. */
  private mountOf(path: string): string {
    for (let p = path; p.length > 1; p = p.slice(0, p.lastIndexOf('/'))) if (this.mountedAt(p)) return p;
    return '';
  }

  override async symlink(target: string, linkPath: string): Promise<void> {
    return super.symlink(target, await this.real(linkPath, false, 'symlink'));
  }

  override async link(existingPath: string, newPath: string): Promise<void> {
    return super.link(await this.real(existingPath, false, 'link'), await this.real(newPath, false, 'link'));
  }
}
