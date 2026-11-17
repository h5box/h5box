// Files of this computer in the box, and back out (docs/architecture.md, 外部存储):
// picked or dropped files appear in /mnt/files without being copied into memory;
// /mnt/work is a directory of the browser's own storage (OPFS) that outlives
// reloads; a folder of this computer opened here (Chromium) is read and written
// in place at /mnt/project, its node_modules kept in the box (docs/local-dir.md);
// any file of the box can be downloaded by its path.

import type { H5Box } from '../src/index.ts';

const MiB = (n: number): string => `${(n / 2 ** 20).toFixed(n < 2 ** 20 ? 2 : 0)} MiB`;

export async function setupFiles(box: H5Box): Promise<void> {
  const input = document.getElementById('files-input') as HTMLInputElement;
  const status = document.getElementById('files-status') as HTMLElement;
  const form = document.getElementById('download') as HTMLFormElement;
  const show = (text: string): void => void (status.textContent = text);
  const message = (err: unknown): string => String((err as Error)?.message ?? err);

  /** Everything picked so far, by its path in /mnt/files. */
  const picked = new Map<string, File>();
  const add = async (files: Iterable<File>): Promise<void> => {
    for (const f of files) picked.set(f.webkitRelativePath || f.name, f);
    try {
      await box.unmount('/mnt/files');
    } catch (err) {
      // Nothing there yet (ENOENT, EINVAL), or a program uses it.
      if ((err as { code?: string }).code === 'EBUSY') return show(`/mnt/files is in use: ${message(err)}`);
    }
    try {
      const info = await box.mount('/mnt/files', { type: 'files', files: [...picked].map(([path, blob]) => ({ path, blob })) });
      show(`/mnt/files: ${info.files} file${info.files === 1 ? '' : 's'}, ${MiB(info.bytes)}`);
    } catch (err) {
      show(`/mnt/files: ${message(err)}`);
    }
  };
  document.getElementById('files-pick')?.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files?.length) void add(input.files);
    input.value = '';
  });
  document.addEventListener('dragover', (ev) => ev.preventDefault());
  document.addEventListener('drop', (ev) => {
    ev.preventDefault();
    if (ev.dataTransfer?.files.length) void add(ev.dataTransfer.files);
  });

  // A folder of this computer, read and written in place (browsers with showDirectoryPicker()).
  const folder = document.getElementById('folder-pick') as HTMLButtonElement;
  const pickDirectory = (window as { showDirectoryPicker?: (o: { mode: string }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  folder.hidden = typeof pickDirectory !== 'function';
  folder.addEventListener('click', async () => {
    const folderStatus = document.getElementById('folder-status') as HTMLElement;
    try {
      const handle = await pickDirectory!.call(window, { mode: 'readwrite' });
      await box.unmount('/mnt/project').catch(() => {});
      const info = await box.mount('/mnt/project', { type: 'directory', handle, local: ['**/node_modules'] });
      folderStatus.textContent = `/mnt/project: ${handle.name} (${info.files} files at its top; node_modules stays in the box)`;
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') folderStatus.textContent = `/mnt/project: ${message(err)}`;
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const path = (form.elements.namedItem('path') as HTMLInputElement).value.trim();
    try {
      const file = await box.getFile(path);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      show(`${path}: ${MiB(file.size)}`);
    } catch (err) {
      show(`${path}: ${message(err)}`);
    }
  });

  try {
    await box.mount('/mnt/work', { type: 'opfs', directory: 'h5box-demo/work' });
  } catch (err) {
    // Another tab has it, or this browser has no OPFS here.
    (document.getElementById('work-status') as HTMLElement).textContent = `/mnt/work: ${message(err)}`;
  }
}
