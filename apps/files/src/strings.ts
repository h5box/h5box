// The file manager's own words (react-file-manager has its own, in the same two languages) and what it previews.

/** zh for a browser whose first language is Chinese, else en. */
export function language(languages: readonly string[]): 'zh' | 'en' {
  return /^zh\b/i.test(languages[0] ?? '') ? 'zh' : 'en';
}

const WORDS = {
  en: {
    title: 'Files',
    notInBox: "This page shows the box's files in a web window of the box's desktop: open Files there.",
    noFolderDownload: 'Folders cannot be downloaded: download the files in them.',
    close: 'Close',
    download: 'Download',
    loading: 'Loading…',
    firstPart: (kb: number) => `The first ${kb} KB of it.`,
    uploading: (name: string, done: number, total: number) => `Uploading ${name}: ${done} of ${total}`,
    dropped: (n: number) => `${n} uploaded.`,
    dismiss: 'Dismiss',
    downloadInFrame: (name: string) => `If ${name} does not download: this box runs in an isolated frame, whose sandbox lets no downloads through.`,
  },
  zh: {
    title: '文件管理器',
    notInBox: '这个页面要在盒的桌面上的网页窗口里看盒里的文件：请从那里打开文件管理器。',
    noFolderDownload: '文件夹不能下载：请下载里面的文件。',
    close: '关闭',
    download: '下载',
    loading: '正在读取…',
    firstPart: (kb: number) => `只显示开头 ${kb} KB。`,
    uploading: (name: string, done: number, total: number) => `正在上传 ${name}：${done} / ${total}`,
    dropped: (n: number) => `已上传 ${n} 个。`,
    dismiss: '知道了',
    downloadInFrame: (name: string) => `如果 ${name} 没有下载下来：这个盒运行在隔离的 frame 里，它的 sandbox 不放行下载。`,
  },
};

export type Words = (typeof WORDS)['en'];
export const words = (lang: 'zh' | 'en'): Words => WORDS[lang];

/** The images previewed, by extension, with the type their bytes are shown as. */
const IMAGE = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'], ['bmp', 'image/bmp'], ['ico', 'image/x-icon'], ['avif', 'image/avif'],
]);

/** The type an image named `name` is shown as (previewKind() 'image'): never none, which a browser would sniff. */
export function imageType(name: string): string {
  return IMAGE.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase()) ?? 'application/octet-stream';
}

/**
 * Whether an image of `type` is shown as a picture drawn from it (rasterize() in main.tsx) rather than as itself: an
 * SVG is a document, with scripts, and the box's files are not to be trusted (the package's page is of the screen's
 * origin), so its own address is never shown, nor kept.
 */
export const drawnFirst = (type: string): boolean => type === 'image/svg+xml';
const TEXT = new Set([
  'txt', 'md', 'markdown', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'html', 'htm', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf',
  'cfg', 'log', 'csv', 'tsv', 'sh', 'bash', 'py', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp', 'go', 'java', 'rb', 'php', 'sql', 'desktop',
]);

/**
 * How a double-clicked file opens: an image or a text is previewed, a file whose name does not say is looked at
 * (sniff: text if its start has no NUL and is UTF-8), anything else is downloaded.
 */
export function previewKind(name: string): 'image' | 'text' | 'sniff' | 'download' {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'sniff';
  const ext = name.slice(dot + 1).toLowerCase();
  return IMAGE.has(ext) ? 'image' : TEXT.has(ext) ? 'text' : 'download';
}

/** Whether `bytes` (the start of a file) look like text: no NUL, UTF-8 (a sequence cut at the end is fine). */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}
