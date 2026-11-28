// The words of the desktop's file views (docs/desktop.md 文件窗口): Chinese for a zh language, else English, as the
// desktop's other words (desktop.ts). `{name}`, `{n}`, `{dir}` are filled in. Those of the view and the file layer
// (fileWords, in desktop.js) apart from those only a file window has around its view (windowWords, in desktop.files.js).

import type { FileKind } from './open.ts';

const ZH = {
  explorer: '文件资源管理器',
  home: '主文件夹',
  desktop: '桌面',
  root: '文件系统',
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
  moveTo: '移动到 {dir}',
  copyTo: '复制到 {dir}',
  deleteOne: '确实要永久删除“{name}”吗？',
  deleteMany: '确实要永久删除这 {n} 项吗？',
  deleteNote: '此操作无法撤销。',
  cancel: '取消',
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
  could: { copy: '没能复制到 {dir}', move: '没能移动到 {dir}', delete: '没能删除', upload: '没能上传到 {dir}', download: '没能下载' },
  readOnly: '这个位置是只读的，或者要先授予写入：这里改不了。',
  exists: '已有同名的项。',
  badName: '文件名不能为空，也不能含“/”。',
  intoItself: '目标文件夹是源文件夹的子文件夹。',
  noFolderDownload: '文件夹不能下载：请下载里面的文件。',
  tasks: '文件操作',
  failures: '没做成的文件操作：{n}',
};

export type FileWords = typeof ZH;

const EN: FileWords = {
  explorer: 'File Explorer',
  home: 'Home',
  desktop: 'Desktop',
  root: 'File system',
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
  moveTo: 'Move to {dir}',
  copyTo: 'Copy to {dir}',
  deleteOne: 'Are you sure you want to permanently delete “{name}”?',
  deleteMany: 'Are you sure you want to permanently delete these {n} items?',
  deleteNote: 'This cannot be undone.',
  cancel: 'Cancel',
  copying: 'Copying {n} items to {dir}',
  moving: 'Moving {n} items to {dir}',
  deleting: 'Deleting {n} items',
  uploading: 'Uploading {n} items to {dir}',
  downloading: 'Downloading {n} items',
  counting: 'Preparing…',
  progress: '{n} / {total}: {name}',
  done: 'Done',
  stopped: 'Cancelled',
  partly: '{n} done, {left} not done.',
  unfinished: '“{name}” is whole where it was; {dir} holds an unfinished copy of it ({n} items copied).',
  keptOne: '“{name}” is in a read-only location and cannot be moved away: it was copied here, and is still where it was.',
  keptMany: '{n} items are in a read-only location and cannot be moved away: they were copied here, and are still where they were.',
  could: { copy: 'Could not copy to {dir}', move: 'Could not move to {dir}', delete: 'Could not delete', upload: 'Could not upload to {dir}', download: 'Could not download' },
  readOnly: 'This location is read-only, or writing to it needs a grant first: nothing can be changed here.',
  exists: 'There is already an item with that name.',
  badName: 'A file name cannot be empty or contain “/”.',
  intoItself: 'The destination folder is a subfolder of the source folder.',
  noFolderDownload: 'Folders cannot be downloaded: download the files in them.',
  tasks: 'File operations',
  failures: 'File operations that failed: {n}',
};

const WINDOW_ZH = {
  close: '关闭',
  empty: '此文件夹为空。',
  gone: '“{name}”已经不在原处：这里是它上面的“{dir}”。',
  computer: '此电脑',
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
  ascending: '递增',
  descending: '递减',
  items: '{n} 个项目',
  selected: '已选择 {n} 个项目',
  noMatch: '没有与搜索匹配的项。',
  loading: '正在读取…',
  truncated: '只显示前 {n} 项。',
  firstPart: '只显示开头 {n} KB。',
  cannotShow: '无法显示这张图片。',
  tooLarge: '这张图片太大，不在这里显示：可以下载。',
  kinds: { folder: '文件夹', file: '文件', text: '文本文档', code: '源代码', image: '图片', audio: '音频', video: '视频', archive: '压缩文件', pdf: 'PDF 文档', doc: '文字文档', sheet: '电子表格', slides: '演示文稿', app: '快捷方式' } as Record<FileKind, string>,
  ext: '{ext} 文件',
  link: '链接',
};

export type WindowWords = typeof WINDOW_ZH;

const WINDOW_EN: WindowWords = {
  close: 'Close',
  empty: 'This folder is empty.',
  gone: '“{name}” is no longer where it was: this is “{dir}”, above it.',
  computer: 'This PC',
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
  ascending: 'Ascending',
  descending: 'Descending',
  items: '{n} items',
  selected: '{n} selected',
  noMatch: 'No items match your search.',
  loading: 'Loading…',
  truncated: 'Only the first {n} items are shown.',
  firstPart: 'The first {n} KB of it.',
  cannotShow: 'This picture cannot be shown.',
  tooLarge: 'This picture is too large to show here: it can be downloaded.',
  kinds: { folder: 'File folder', file: 'File', text: 'Text document', code: 'Source code', image: 'Picture', audio: 'Audio', video: 'Video', archive: 'Archive', pdf: 'PDF document', doc: 'Document', sheet: 'Spreadsheet', slides: 'Presentation', app: 'Shortcut' },
  ext: '{ext} file',
  link: 'Link',
};

const zh = (lang: string): boolean => /^zh\b/i.test(lang);
export const fileWords = (lang: string): FileWords => (zh(lang) ? ZH : EN);
export const windowWords = (lang: string): WindowWords => (zh(lang) ? WINDOW_ZH : WINDOW_EN);

/** `text` with its {keys} filled in from `values`. */
export const fill = (text: string, values: Record<string, string | number>): string => text.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));

// The task manager's (docs/desktop.md 任务管理器): what the desktop says itself (its entries, a limit that took
// effect: by box.onLimit's kind), in desktop.js; what only its window has, in desktop.tasks.js.
const TASK_ZH = {
  taskManager: '任务管理器',
  limit: { memory: '内存到上限了', processes: '进程数到上限了', tasks: '任务数到上限了', fs: '存储到上限了', files: '文件数到上限了', cpu: 'CPU 时间到上限了' } as Record<string, string>,
  limitNote: '盒里的程序起不了新进程或要不到更多：在任务管理器里看看谁占得多，结束不要的任务。',
};

export type TaskWords = typeof TASK_ZH;

const TASK_EN: TaskWords = {
  taskManager: 'Task Manager',
  limit: { memory: 'The memory limit was reached', processes: 'The process limit was reached', tasks: 'The task limit was reached', fs: 'The storage limit was reached', files: 'The file limit was reached', cpu: 'The CPU time limit was reached' },
  limitNote: 'Programs in the box cannot start more or get more: see what uses it in Task Manager, and end what you do not need.',
};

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
};

export const taskWords = (lang: string): TaskWords => (zh(lang) ? TASK_ZH : TASK_EN);
export const taskWindowWords = (lang: string): TaskWindowWords => (zh(lang) ? TASK_WINDOW_ZH : TASK_WINDOW_EN);
