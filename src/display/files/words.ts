// The words of the desktop's file views (docs/desktop.md 文件窗口): Chinese for a zh language, else English, as the
// desktop's other words (desktop.ts). `{name}`, `{n}`, `{dir}` are filled in. Those of the view and the file layer
// (fileWords, in desktop.js) apart from those only a file window has around its view (windowWords), and those of the
// operations' engine and cards (opWords), in desktop.files.js.

import type { FileKind } from './open.ts';

const ZH = {
  tooMany: '外壳的窗口已经开了 16 个：先关掉一个。',
  home: '主文件夹',
  desktop: '桌面',
  root: '文件系统',
  computer: '此电脑',
  properties: '属性',
  open: '打开',
  openWith: '用“{name}”打开',
  openInWindow: '在新窗口中打开',
  openHere: '在文件资源管理器中打开',
  cut: '剪切',
  copy: '复制',
  paste: '粘贴',
  rename: '重命名',
  remove: '删除',
  download: '下载',
  upload: '上传文件…',
  newFolder: '新建文件夹',
  newFile: '新建文本文档',
  newFileName: '新建文本文档.txt',
  refresh: '刷新',
  more: '还有 {n} 项',
  cancel: '取消',
  readOnly: '这个位置是只读的，或者要先授予写入：这里改不了。',
  exists: '已有同名的项。',
  noSpace: '空间不够。',
  notTextFile: '“{name}”不是文本文件，没有打开。',
  badName: '文件名不能为空，也不能含“/”。',
  tasks: '文件操作',
  undo: '撤销 {what}',
  undoNothing: '撤销',
  undoKinds: { trash: '删除', rename: '重命名', move: '移动' },
  notSame: '原处的已经不是那一项：撤销不了。',
  notLoaded: '文件操作没能载入，可以再试一次。',
  trash: {
    name: '回收站',
    empty: '清空回收站',
    restore: '还原',
  },
};

export type FileWords = typeof ZH;

const EN: FileWords = {
  tooMany: 'The desktop has 16 windows of its own open already: close one first.',
  home: 'Home',
  desktop: 'Desktop',
  root: 'File system',
  computer: 'This PC',
  properties: 'Properties',
  open: 'Open',
  openWith: 'Open with {name}',
  openInWindow: 'Open in new window',
  openHere: 'Open in File Explorer',
  cut: 'Cut',
  copy: 'Copy',
  paste: 'Paste',
  rename: 'Rename',
  remove: 'Delete',
  download: 'Download',
  upload: 'Upload files…',
  newFolder: 'New folder',
  newFile: 'New text document',
  newFileName: 'New Text Document.txt',
  refresh: 'Refresh',
  more: '{n} more',
  cancel: 'Cancel',
  readOnly: 'This location is read-only, or writing to it needs a grant first: nothing can be changed here.',
  exists: 'There is already an item with that name.',
  noSpace: 'There is not enough space.',
  notTextFile: '“{name}” is not a text file: it was not opened.',
  badName: 'A file name cannot be empty or contain “/”.',
  tasks: 'File operations',
  undo: 'Undo {what}',
  undoNothing: 'Undo',
  undoKinds: { trash: 'Delete', rename: 'Rename', move: 'Move' },
  notSame: 'What is there is no longer that item: it cannot be undone.',
  notLoaded: 'The file operations could not be loaded. Try again.',
  trash: {
    name: 'Recycle Bin',
    empty: 'Empty Recycle Bin',
    restore: 'Restore',
  },
};

const WINDOW_ZH = {
  // The panel of Alt+PageDown (winkeys.ts).
  switchWindows: '切换窗口',
  // Where a drag would put what it holds (drag.ts), and a folder chosen to download.
  moveTo: '移动到 {dir}',
  copyTo: '复制到 {dir}',
  noFolderDownload: '文件夹不能下载：请下载里面的文件。',
  // An address typed that is nowhere.
  noPath: '找不到“{name}”。',
  erase: '永久删除',
  close: '关闭',
  empty: '此文件夹为空。',
  gone: '“{name}”已经不在原处：这里是它上面的“{dir}”。',
  create: '新建',
  sort: '排序',
  view: '查看',
  icons: '图标',
  details: '详细信息',
  hidden: '隐藏的项目',
  back: '后退',
  forward: '前进',
  up: '上移',
  address: '地址',
  search: '在 {name} 中搜索',
  name: '名称',
  time: '修改日期',
  type: '类型',
  size: '大小',
  /** The desktop's menu that orders its icons by one of the above. */
  sortBy: '排序方式',
  ascending: '递增',
  descending: '递减',
  items: '{n} 个项目',
  selected: '已选择 {n} 个项目',
  noMatch: '没有与搜索匹配的项。',
  loading: '正在读取…',
  truncated: '只显示前 {n} 项。',
  firstPart: '文件太大，只能查看开头 {n} KB。',
  cannotShow: '无法显示这张图片。',
  tooLarge: '这张图片太大，不在这里显示：可以下载。',
  kinds: { folder: '文件夹', file: '文件', text: '文本文档', code: '源代码', image: '图片', audio: '音频', video: '视频', archive: '压缩文件', pdf: 'PDF 文档', doc: '文字文档', sheet: '电子表格', slides: '演示文稿', app: '快捷方式' } as Record<FileKind, string>,
  ext: '{ext} 文件',
  link: '链接',
  origin: '原位置',
  deleted: '删除日期',
  unknown: '未知',
  binEmpty: '回收站是空的。',
  folders: '文件夹',
  locations: '位置',
  kind: '种类',
  free: '可用空间',
  total: '总大小',
  room: '可用 {free}，共 {total}',
  roomShared: '可用 {free}，共 {total}（整个网站共用）',
  usedRoom: '已用 {used}',
  sized: '大小 {size}',
  /** What each kind of storage is (此电脑、属性), as is true by default: DesktopStrings' storage* in their place where given. */
  storage: { memory: '内存：刷新页面后不保留', volume: '持久卷：刷新页面后保留', opfs: '浏览器存储（OPFS）：刷新页面后保留', local: '本地文件夹：在你的电脑上', files: '只读的文件' },
  readOnlyMark: '只读',
  grantMark: '要先授予写入',
  props: {
    title: '“{name}”的属性',
    many: '{n} 个项目的属性',
    where: '位置',
    bytes: '{size}（{n} 字节）',
    modified: '修改时间',
    mode: '权限',
    target: '指向',
    targetIs: '目标',
    targets: { file: '文件', directory: '文件夹', other: '其他', missing: '不存在（链接断了）' },
    contains: '包含',
    counts: '{files} 个文件，{dirs} 个文件夹',
    counting: '正在计算…',
    unreadable: '有 {n} 项读不到',
    items: '项目',
    sameDir: '都在“{dir}”',
    mixed: '在不同的位置',
    mounted: '挂在',
    capacity: '容量',
    unknownRoom: '存储没有说',
    writes: '写入',
    system: '系统位置',
    places: '{dirs} 个文件夹，{n} 个位置',
    binItems: '{n} 个项目',
  },
};

export type WindowWords = typeof WINDOW_ZH;

const WINDOW_EN: WindowWords = {
  switchWindows: 'Switch windows',
  moveTo: 'Move to {dir}',
  copyTo: 'Copy to {dir}',
  noFolderDownload: 'Folders cannot be downloaded: download the files in them.',
  noPath: 'Cannot find “{name}”.',
  erase: 'Delete permanently',
  close: 'Close',
  empty: 'This folder is empty.',
  gone: '“{name}” is no longer where it was: this is “{dir}”, above it.',
  create: 'New',
  sort: 'Sort',
  view: 'View',
  icons: 'Icons',
  details: 'Details',
  hidden: 'Hidden items',
  back: 'Back',
  forward: 'Forward',
  up: 'Up',
  address: 'Address',
  search: 'Search {name}',
  name: 'Name',
  time: 'Date modified',
  type: 'Type',
  size: 'Size',
  sortBy: 'Sort by',
  ascending: 'Ascending',
  descending: 'Descending',
  items: '{n} {n?item|items}',
  selected: '{n} selected',
  noMatch: 'No items match your search.',
  loading: 'Loading…',
  truncated: 'Only the first {n} {n?item is|items are} shown.',
  firstPart: 'The file is too large: only its first {n} KB can be viewed.',
  cannotShow: 'This picture cannot be shown.',
  tooLarge: 'This picture is too large to show here: it can be downloaded.',
  kinds: { folder: 'File folder', file: 'File', text: 'Text document', code: 'Source code', image: 'Picture', audio: 'Audio', video: 'Video', archive: 'Archive', pdf: 'PDF document', doc: 'Document', sheet: 'Spreadsheet', slides: 'Presentation', app: 'Shortcut' },
  ext: '{ext} file',
  link: 'Link',
  origin: 'Original location',
  deleted: 'Date deleted',
  unknown: 'Unknown',
  binEmpty: 'The Recycle Bin is empty.',
  folders: 'Folders',
  locations: 'Locations',
  kind: 'Kind',
  free: 'Free space',
  total: 'Total size',
  room: '{free} free of {total}',
  roomShared: '{free} free of {total} (shared by the whole site)',
  usedRoom: '{used} used',
  sized: 'Size {size}',
  storage: { memory: 'In memory: gone when the page reloads', volume: 'Volume: kept when the page reloads', opfs: 'Browser storage (OPFS): kept when the page reloads', local: 'Local folder: on your computer', files: 'Read-only files' },
  readOnlyMark: 'Read-only',
  grantMark: 'Needs a grant to write',
  props: {
    title: '“{name}” Properties',
    many: 'Properties of {n} {n?item|items}',
    where: 'Location',
    bytes: '{size} ({n} {n?byte|bytes})',
    modified: 'Modified',
    mode: 'Permissions',
    target: 'Points to',
    targetIs: 'Target',
    targets: { file: 'File', directory: 'Folder', other: 'Other', missing: 'Nothing (a broken link)' },
    contains: 'Contains',
    counts: '{files} {files?file|files}, {dirs} {dirs?folder|folders}',
    counting: 'Counting…',
    unreadable: '{n} {n?item|items} could not be read',
    items: 'Items',
    sameDir: 'All in “{dir}”',
    mixed: 'In more than one location',
    mounted: 'Mounted at',
    capacity: 'Capacity',
    unknownRoom: 'The storage does not say',
    writes: 'Writing',
    system: 'System location',
    places: '{dirs} {dirs?folder|folders}, {n} {n?location|locations}',
    binItems: '{n} {n?item|items}',
  },
};

// What the operations' engine and their cards say (engine.ts, cards.ts): with them, in desktop.files.js.
const OP_ZH = {
  deleteOne: '确实要永久删除“{name}”吗？',
  deleteMany: '确实要永久删除这 {n} 项吗？',
  deleteNote: '此操作无法撤销。',
  copying: '正在复制 {n} 个项目到 {dir}',
  moving: '正在移动 {n} 个项目到 {dir}',
  deleting: '正在删除 {n} 个项目',
  uploading: '正在上传 {n} 个项目到 {dir}',
  downloading: '正在下载 {n} 个项目',
  counting: '正在准备…',
  progress: '{n} / {total}：{name}',
  done: '已完成',
  stopped: '已取消',
  partly: '已完成 {n} 项，{left} 项没有做。',
  unfinished: '“{name}”原样留在原处；{dir} 里是没做完的一份（已复制 {n} 项）。',
  keptOne: '“{name}”在只读的位置，移不走：已复制过来，原处的还在。',
  keptMany: '有 {n} 项在只读的位置，移不走：已复制过来，原处的还在。',
  could: { copy: '没能复制到 {dir}', move: '没能移动到 {dir}', delete: '没能删除', trash: '没能移到回收站', upload: '没能上传到 {dir}', download: '没能下载', restore: '没能还原' },
  intoItself: '目标文件夹是源文件夹的子文件夹。',
  mounted: { inside: '“{name}”里面有挂进来的位置（{at}），{what}；先卸下它。', self: '“{name}”是挂进来的位置，{what}；先卸下它。', delete: '删不了', move: '移不走' },
  failures: '没做成的文件操作：{n}',
  notBack: '没做成的（{n} 项）：{names}。',
  leftOne: '“{name}”（{why}）',
  reasons: { ENOENT: '已经不在了', EEXIST: '原处已有同名的项', ESTALE: '原处的已经不是那一项', EBUSY: '里面有挂进来的位置', ECANCELED: '取消了' },
  trash: {
  restoring: '正在还原 {n} 个项目',
  putting: '正在将 {n} 个项目移到回收站',
  restoredAs: '“{name}”的原处已有同名的项：还原成了“{to}”。',
  restoredMany: '有 {n} 项的原处已有同名的项：还原成了带编号的名字。',
  unknownLeft: '有 {n} 项的原位置未知，没有还原。',
  emptyAsk: '确实要永久删除回收站里的 {n} 个项目吗？',
  emptyAskOne: '确实要永久删除回收站里的这 1 个项目吗？',
  notHere: '这个位置不经回收站，删除就是永久删除。',
  holds: '它含着回收站，删除就是永久删除。',
  inside: '回收站里的项，删除就是永久删除。',
  insideOne: '它在回收站里，删除就是永久删除。',
  none: '回收站建不出来（{code}），删除就是永久删除。',
  otherDisk: '不在回收站所在的文件系统上，什么也没有删除。',
  replaced: '它在列出之后被换成了另一项，没有动它。',
  emptyFailed: '没能清空回收站：列不全它里面的项（{error}），什么也没有删。',
  },
};

export type OpWords = typeof OP_ZH;

const OP_EN: OpWords = {
  deleteOne: 'Are you sure you want to permanently delete “{name}”?',
  deleteMany: 'Are you sure you want to permanently delete {n?this item|these {n} items}?',
  deleteNote: 'This cannot be undone.',
  copying: 'Copying {n} {n?item|items} to {dir}',
  moving: 'Moving {n} {n?item|items} to {dir}',
  deleting: 'Deleting {n} {n?item|items}',
  uploading: 'Uploading {n} {n?item|items} to {dir}',
  downloading: 'Downloading {n} {n?item|items}',
  counting: 'Preparing…',
  progress: '{n} / {total}: {name}',
  done: 'Done',
  stopped: 'Cancelled',
  partly: '{n} done, {left} not done.',
  unfinished: '“{name}” is whole where it was; {dir} holds an unfinished copy of it ({n} {n?item|items} copied).',
  keptOne: '“{name}” is in a read-only location and cannot be moved away: it was copied here, and is still where it was.',
  keptMany: '{n} {n?item is|items are} in a read-only location and cannot be moved away: {n?it was|they were} copied here, and {n?is|are} still where {n?it was|they were}.',
  could: { copy: 'Could not copy to {dir}', move: 'Could not move to {dir}', delete: 'Could not delete', trash: 'Could not move to the Recycle Bin', upload: 'Could not upload to {dir}', download: 'Could not download', restore: 'Could not restore' },
  intoItself: 'The destination folder is a subfolder of the source folder.',
  mounted: { inside: '“{name}” has a mounted location in it ({at}): {what}; unmount it first.', self: '“{name}” is a mounted location: {what}; unmount it first.', delete: 'it cannot be deleted', move: 'it cannot be moved' },
  failures: 'File operations that failed: {n}',
  notBack: 'Not done ({n}): {names}.',
  leftOne: '“{name}” ({why})',
  reasons: { ENOENT: 'no longer there', EEXIST: 'one of that name is there', ESTALE: 'what is there is no longer that item', EBUSY: 'something is mounted in it', ECANCELED: 'cancelled' },
  trash: {
  restoring: 'Restoring {n} {n?item|items}',
  putting: 'Moving to the Recycle Bin: {n}',
  restoredAs: 'Where “{name}” was, its name is taken: it was restored as “{to}”.',
  restoredMany: '{n} {n?item|items} had one of the same name where {n?it was|they were}: {n?it was|they were} restored with a number in {n?its name|their names}.',
  unknownLeft: '{n} {n?item has|items have} no known original location and {n?was|were} not restored.',
  emptyAsk: 'Are you sure you want to permanently delete the {n} {n?item|items} in the Recycle Bin?',
  emptyAskOne: 'Are you sure you want to permanently delete the item in the Recycle Bin?',
  notHere: 'This location does not go through the Recycle Bin: deleting is for good.',
  holds: 'It holds the Recycle Bin: deleting is for good.',
  inside: 'These are in the Recycle Bin: deleting is for good.',
  insideOne: 'It is in the Recycle Bin: deleting is for good.',
  none: 'The Recycle Bin cannot be made ({code}): deleting is for good.',
  otherDisk: 'Not on the file system of the Recycle Bin: nothing was deleted.',
  replaced: 'It was replaced by another item after it was listed: it was left alone.',
  emptyFailed: 'Could not empty the Recycle Bin: not all of its items could be listed ({error}); nothing was deleted.',
  },
};

const zh = (lang: string): boolean => /^zh\b/i.test(lang);
export const fileWords = (lang: string): FileWords => (zh(lang) ? ZH : EN);
export const windowWords = (lang: string): WindowWords => (zh(lang) ? WINDOW_ZH : WINDOW_EN);
export const opWords = (lang: string): OpWords => (zh(lang) ? OP_ZH : OP_EN);

/** `text` with its {keys} filled in from `values`; `{n?one|other}`: the first where n is 1, else the second (which may hold `{n}`). */
export const fill = (text: string, values: Record<string, string | number>): string =>
  text
    .replace(/\{(\w+)\?([^|{}]*)\|((?:[^{}]|\{\w+\})*)\}/g, (m, k: string, one: string, other: string) => (k in values ? (Number(values[k]) === 1 ? one : other) : m))
    .replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));

/**
 * A deletion or a move refused where something is mounted in what it takes (kernel/page-files.ts unmounted(): "EBUSY:
 * <path> holds a mount at <where>"): what it is, and what to do; '' for any other failure.
 */
export function mountedText(w: OpWords, error: string | undefined, kind: string): string {
  const m = /^EBUSY: ([^]*) holds a mount at ([^]*)$/.exec(error ?? '');
  if (!m || (kind !== 'delete' && kind !== 'trash' && kind !== 'move') || !(m[2] === m[1] || m[2].startsWith(`${m[1]}/`))) return '';
  const what = w.mounted[kind === 'move' ? 'move' : 'delete'];
  const [path, at] = [m[1], m[2]];
  const name = path.slice(path.lastIndexOf('/') + 1);
  return path === at ? fill(w.mounted.self, { name, what }) : fill(w.mounted.inside, { name, at: at.slice(path.length + 1), what });
}

// The task manager's (docs/desktop.md 任务管理器): its name, which the desktop's entries say, in desktop.js; the rest
// (with a limit that took effect: by box.onLimit's kind, of the box's limits, which have no CPU time), in desktop.tasks.js.
const TASK_ZH = { taskManager: '任务管理器', showDesktop: '显示桌面' };

export type TaskWords = typeof TASK_ZH;

const TASK_EN: TaskWords = { taskManager: 'Task Manager', showDesktop: 'Show desktop' };

const TASK_WINDOW_ZH = {
  name: '名称',
  pid: 'PID',
  cpu: 'CPU',
  memory: '内存',
  apps: '应用 ({n})',
  background: '后台进程 ({n})',
  end: '结束任务',
  ending: '正在结束…',
  gone: '“{name}”已经不在了。',
  failed: '没能结束“{name}”：{why}',
  unread: '读不到盒子的进程：{why}',
  processes: '进程',
  tasks: '任务',
  storage: '存储',
  hit: '撞过上限 {n} 次',
  hitOne: '撞过上限 1 次',
  limit: { memory: '内存到上限了', processes: '进程数到上限了', tasks: '任务数到上限了', fs: '存储到上限了', files: '文件数到上限了' } as Record<string, string>,
  limitNote: '盒里的程序起不了新进程或要不到更多：在任务管理器里看看谁占得多，结束不要的任务。',
};

export type TaskWindowWords = typeof TASK_WINDOW_ZH;

const TASK_WINDOW_EN: TaskWindowWords = {
  name: 'Name',
  pid: 'PID',
  cpu: 'CPU',
  memory: 'Memory',
  apps: 'Apps ({n})',
  background: 'Background processes ({n})',
  end: 'End task',
  ending: 'Ending…',
  gone: '“{name}” is not running any more.',
  failed: '“{name}” could not be ended: {why}',
  unread: "The box's processes could not be read: {why}",
  processes: 'Processes',
  tasks: 'Tasks',
  storage: 'Storage',
  hit: 'Limit reached {n} times',
  hitOne: 'Limit reached once',
  limit: { memory: 'The memory limit was reached', processes: 'The process limit was reached', tasks: 'The task limit was reached', fs: 'The storage limit was reached', files: 'The file limit was reached' },
  limitNote: 'Programs in the box cannot start more or get more: see what uses it in Task Manager, and end what you do not need.',
};

export const taskWords = (lang: string): TaskWords => (zh(lang) ? TASK_ZH : TASK_EN);
export const taskWindowWords = (lang: string): TaskWindowWords => (zh(lang) ? TASK_WINDOW_ZH : TASK_WINDOW_EN);

// The notepad's (docs/desktop.md 记事本): its name and the menu's entry, in desktop.js; the window's own, in desktop.notepad.js.
const NOTEPAD_ZH = { notepad: '记事本', openInNotepad: '用记事本打开', title: '{name} - 记事本' };

export type NotepadWords = typeof NOTEPAD_ZH;

const NOTEPAD_EN: NotepadWords = { notepad: 'Notepad', openInNotepad: 'Open in Notepad', title: '{name} - Notepad' };

const NOTEPAD_WINDOW_ZH = {
  save: '保存',
  wrap: '自动换行',
  find: '查找',
  findText: '查找内容',
  next: '下一个',
  previous: '上一个',
  closeFind: '关闭查找',
  notFound: '找不到“{text}”',
  position: '第 {line} 行，第 {column} 列',
  bom: '{encoding}（带 BOM）',
  mixed: '混合换行，保存时统一为 {eol}',
  oldCr: '旧式 CR 换行，保存时改成 LF',
  readOnlyPlace: '这个位置是只读的，只能查看',
  legacy: '不是 UTF-8 编码，只能查看',
  notText: '不是文本文件，只能查看',
  loading: '正在读取…',
  saving: '正在保存…',
  saved: '已保存',
  reloaded: '已在别处修改，已重新载入',
  changed: '已在别处修改',
  stale: '“{name}”在打开之后已在别处修改或替换。',
  staleDetail: '覆盖：用这里的内容替换它。重新载入：丢掉这里没保存的改动。',
  overwrite: '覆盖',
  reload: '重新载入',
  gone: '“{name}”已经不在原处了。',
  goneDetail: '保存会在原处新建它，不覆盖别的文件。',
  saveBack: '保存到原处',
  closing: '要保存对“{name}”的更改吗？',
  closingDetail: '不保存的话，这些改动会丢失。',
  dontSave: '不保存',
  failed: '没能保存：{why}',
  unread: '读不出“{name}”：{why}',
  tooLarge: '有 {n} MB 以上，记事本存不下。',
  noFolder: '它所在的文件夹已经不在了',
  whole: '这个位置的存储不能整份替换文件（保存到一半失败会留下半个文件），所以没有保存。',
  open: '打开…',
  saveAs: '另存为…',
  textFiles: '文本文件',
  allFiles: '所有文件',
  elsewhere: '“{name}”已在另一个记事本窗口里打开。',
  tooBig: '“{name}”超过 {n} MB，记事本打不开。',
};

export type NotepadWindowWords = typeof NOTEPAD_WINDOW_ZH;

const NOTEPAD_WINDOW_EN: NotepadWindowWords = {
  save: 'Save',
  wrap: 'Word wrap',
  find: 'Find',
  findText: 'Find what',
  next: 'Next',
  previous: 'Previous',
  closeFind: 'Close find',
  notFound: 'Cannot find “{text}”',
  position: 'Ln {line}, Col {column}',
  bom: '{encoding} with BOM',
  mixed: 'Mixed line endings: saved as {eol}',
  oldCr: 'Old CR line endings: saved as LF',
  readOnlyPlace: 'This location is read-only: view only',
  legacy: 'Not UTF-8: view only',
  notText: 'Not a text file: view only',
  loading: 'Reading…',
  saving: 'Saving…',
  saved: 'Saved',
  reloaded: 'Changed elsewhere: reloaded',
  changed: 'Changed elsewhere',
  stale: '“{name}” was changed or replaced elsewhere after it was opened.',
  staleDetail: 'Overwrite: replace it with what is here. Reload: discard the changes not saved here.',
  overwrite: 'Overwrite',
  reload: 'Reload',
  gone: '“{name}” is no longer where it was.',
  goneDetail: 'Saving makes it there again, replacing no other file.',
  saveBack: 'Save it there',
  closing: 'Do you want to save changes to “{name}”?',
  closingDetail: 'If you do not, they are lost.',
  dontSave: "Don't save",
  failed: 'Could not save: {why}',
  unread: '“{name}” could not be read: {why}',
  tooLarge: 'More than {n} MB: Notepad cannot save it.',
  noFolder: 'the folder it was in is gone',
  whole: 'The storage here cannot replace a file whole (a save failing halfway would leave half a file), so it was not saved.',
  open: 'Open…',
  saveAs: 'Save As…',
  textFiles: 'Text files',
  allFiles: 'All files',
  elsewhere: '“{name}” is open in another Notepad window.',
  tooBig: '“{name}” is larger than {n} MB: Notepad cannot open it.',
};

export const notepadWords = (lang: string): NotepadWords => (zh(lang) ? NOTEPAD_ZH : NOTEPAD_EN);
export const notepadWindowWords = (lang: string): NotepadWindowWords => (zh(lang) ? NOTEPAD_WINDOW_ZH : NOTEPAD_WINDOW_EN);

// The file chooser's (docs/desktop.md 选择框), in desktop.files.js with the file windows. Its titles where none was asked
// for are the display's too (windows(), display.ts pick()).
export const PICK_TITLES_ZH = { open: '打开', save: '另存为', folder: '选择文件夹' };
export const PICK_TITLES_EN = { open: 'Open', save: 'Save As', folder: 'Select Folder' };
const PICKER_ZH = {
  titles: PICK_TITLES_ZH,
  accept: { open: '打开', save: '保存', folder: '选择文件夹' },
  cancel: '取消',
  fileName: '文件名：',
  folderName: '文件夹：',
  fileType: '文件类型',
  newFolder: '新建文件夹',
  empty: '请输入文件名。',
  dots: '“.”和“..”不能用作文件名。',
  slash: '文件名不能含“/”。',
  long: '文件名太长：至多 255 个字节。',
  notFound: '找不到“{name}”：请检查文件名。',
  noFolder: '找不到文件夹“{name}”。',
  notFile: '“{name}”是文件夹，不是文件。',
  readOnly: '不能保存到这个文件夹：它是只读的，或者要先授予写入。请换一个位置。',
  noPlace: '请先进入要保存到的文件夹。',
  replace: '“{name}”已经存在。要替换它吗？',
  replaceDetail: '替换会覆盖它原来的内容。',
  replaceYes: '替换',
};

export type PickerWords = typeof PICKER_ZH;

const PICKER_EN: PickerWords = {
  titles: PICK_TITLES_EN,
  accept: { open: 'Open', save: 'Save', folder: 'Select Folder' },
  cancel: 'Cancel',
  fileName: 'File name:',
  folderName: 'Folder:',
  fileType: 'File type',
  newFolder: 'New folder',
  empty: 'Type a file name.',
  dots: '“.” and “..” cannot be file names.',
  slash: 'A file name cannot contain “/”.',
  long: 'The file name is too long: 255 bytes at most.',
  notFound: '“{name}” was not found: check the file name.',
  noFolder: 'The folder “{name}” was not found.',
  notFile: '“{name}” is a folder, not a file.',
  readOnly: 'This folder cannot be saved to: it is read-only, or writing to it must be granted first. Choose another location.',
  noPlace: 'Go into the folder to save to first.',
  replace: '“{name}” already exists. Do you want to replace it?',
  replaceDetail: 'Replacing it overwrites what it has.',
  replaceYes: 'Replace',
};

export const pickerWords = (lang: string): PickerWords => (zh(lang) ? PICKER_ZH : PICKER_EN);
