// The file manager (docs/app-packages.md 第 6 步): react-file-manager over the box's files, through window.h5box.files.
// It starts at /root; each folder is read when it is opened, and again after a change in it. A double click previews an
// image or a text and downloads anything else; uploads come from the toolbar's dialog or a drop of files on the window.

import { FileManager } from '@cubone/react-file-manager';
import '@cubone/react-file-manager/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PageFiles } from '../../../src/portal/app.ts';
import { join, operations, Tree, type Item } from './box.ts';
import './files.css';
import { drawnFirst, imageType, language, looksLikeText, previewKind, words } from './strings.ts';
import { UPLOAD_URL, uploads, writeNew } from './upload.ts';

const HOME = '/root';
/** The most of a text the preview shows. */
const TEXT_MAX = 256 << 10;

const lang = language(navigator.languages?.length ? navigator.languages : [navigator.language]);
const t = words(lang);
document.title = t.title;
document.documentElement.lang = lang;

/** A failure as the user reads it: the box's errno name, then what it says. */
function failure(err: unknown): string {
  const e = err as { code?: string; message?: string };
  const message = String(e?.message ?? err);
  return e?.code && !message.startsWith(e.code) ? `${e.code}: ${message}` : message;
}

/**
 * Whether the screen the window is on is itself in a frame (the package's page's parent is not the top window): as in
 * boot({ frame }), whose iframe's sandbox has no allow-downloads, so the browser drops a download without a word.
 * Whether it does cannot be seen from here; a download then says that it may not come.
 */
const framedScreen = window.parent !== window.top;

async function download(files: PageFiles, item: Item, tell: (message: string) => void): Promise<void> {
  const blob = await files.blob(item.path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = item.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  if (framedScreen) tell(t.downloadInFrame(item.name));
}

/** The PNG of a picture drawn from `blob` (an SVG): its own address only while it is drawn; null where it cannot be. */
async function rasterize(blob: Blob): Promise<Blob | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    // One without a size of its own: as a browser lays it out in an <img>.
    const [w, h] = img.naturalWidth > 0 && img.naturalHeight > 0 ? [img.naturalWidth, img.naturalHeight] : [300, 150];
    const scale = Math.min(1, 4096 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    // A tainted canvas (an SVG with foreignObject, in some browsers) throws: none.
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

type Shown = { item: Item; kind: 'image'; url: string } | { item: Item; kind: 'text'; text: string; cut: boolean } | { item: Item; kind: 'loading' };

function Preview({ shown, close, save }: { shown: Shown; close: () => void; save: (item: Item) => void }) {
  useEffect(() => {
    const key = (ev: KeyboardEvent) => ev.key === 'Escape' && close();
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [close]);
  return (
    <div className="fm-preview" onClick={(ev) => ev.target === ev.currentTarget && close()}>
      <div role="dialog" aria-label={shown.item.name}>
        <header>
          <strong title={shown.item.path}>{shown.item.name}</strong>
          <button onClick={() => save(shown.item)}>{t.download}</button>
          <button onClick={close}>{t.close}</button>
        </header>
        <div className="fm-body">
          {shown.kind === 'loading' && t.loading}
          {shown.kind === 'image' && <img src={shown.url} alt={shown.item.name} />}
          {shown.kind === 'text' && (
            <>
              <pre>{shown.text}</pre>
              {shown.cut && <div className="fm-note">{t.firstPart(TEXT_MAX >> 10)}</div>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function App({ files }: { files: PageFiles }) {
  const tree = useMemo(() => new Tree(files), [files]);
  const ops = useMemo(() => operations(files, tree), [files, tree]);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [ready, setReady] = useState(false);
  const current = useRef(HOME);

  const show = useCallback(() => setItems(tree.items()), [tree]);
  /** Runs `op`, then reads again the folders of the paths it changed (and on failure, the current one). */
  const run = useCallback(
    async (op: () => Promise<string[] | void>) => {
      setError(null);
      let changed: string[] = [];
      try {
        changed = (await op()) ?? [];
      } catch (err) {
        setError(failure(err));
        changed = [join(current.current, '.')];
      }
      await tree.reload(changed).catch(() => {});
      show();
    },
    [tree, show],
  );

  useEffect(() => {
    let reloading: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<string>();
    uploads.files = files;
    uploads.done = (path) => {
      pending.add(path);
      clearTimeout(reloading);
      reloading = setTimeout(() => {
        const paths = [...pending];
        pending.clear();
        void tree.reload(paths).then(show, () => {});
      }, 100);
    };
    tree
      .open(HOME)
      .catch(() => {
        current.current = '';
        return tree.load('');
      })
      .catch((err) => setError(failure(err)))
      .finally(() => {
        show();
        setLoading(false);
        setReady(true);
      });
  }, [files, tree, show]);

  // Files dropped on the window from outside (not react-file-manager's own drags, nor a drop on its upload dialog,
  // which takes them itself): into the folder shown, by names that are free there.
  useEffect(() => {
    const outside = (ev: DragEvent) => ev.dataTransfer?.types.includes('Files') === true;
    const over = (ev: DragEvent) => {
      if (!outside(ev) || ev.defaultPrevented) return;
      ev.preventDefault();
      ev.dataTransfer!.dropEffect = 'copy';
    };
    const drop = (ev: DragEvent) => {
      if (!outside(ev) || ev.defaultPrevented) return;
      ev.preventDefault();
      const dropped = [...(ev.dataTransfer!.items ?? [])]
        .filter((i) => i.kind === 'file' && i.webkitGetAsEntry?.()?.isDirectory !== true)
        .map((i) => i.getAsFile())
        .filter((f): f is File => f !== null);
      const dir = current.current;
      void run(async () => {
        // Each a new file, never over one (writeNew): by a free name where the folder has its name.
        const taken = tree.names(dir);
        const changed: string[] = [];
        for (const f of dropped) {
          const path = (await writeNew(files, dir, f.name, f, (bytes) => setInfo(t.uploading(f.name, bytes, f.size)), () => false, taken))!;
          taken.add(path.slice(path.lastIndexOf('/') + 1));
          changed.push(path);
        }
        setInfo(t.dropped(dropped.length));
        return changed;
      });
    };
    addEventListener('dragover', over);
    addEventListener('drop', drop);
    return () => {
      removeEventListener('dragover', over);
      removeEventListener('drop', drop);
    };
  }, [files, tree, run]);

  const open = useCallback(
    async (item: Item) => {
      let kind = previewKind(item.name);
      try {
        if (kind === 'sniff') kind = looksLikeText(await files.read(item.path, { length: 4096 })) ? 'text' : 'download';
        if (kind === 'download') return await download(files, item, setInfo);
        setShown({ item, kind: 'loading' });
        const type = kind === 'image' ? imageType(item.name) : '';
        const blob = kind === 'image' ? await files.blob(item.path, { type }) : null;
        // An SVG as a picture drawn from it; one that cannot be drawn as its text.
        const picture = blob && drawnFirst(type) ? await rasterize(blob) : blob;
        if (picture) {
          setShown({ item, kind: 'image', url: URL.createObjectURL(picture) });
        } else {
          const bytes = await files.read(item.path, { length: TEXT_MAX + 1 });
          const cut = bytes.byteLength > TEXT_MAX;
          setShown({ item, kind: 'text', text: new TextDecoder().decode(bytes.subarray(0, TEXT_MAX)), cut });
        }
      } catch (err) {
        setShown(null);
        setError(failure(err));
      }
    },
    [files],
  );
  const closePreview = useCallback(() => {
    setShown((s) => {
      if (s?.kind === 'image') URL.revokeObjectURL(s.url);
      return null;
    });
  }, []);

  return (
    <div className="fm-app">
      {error && (
        <div className="fm-banner" role="alert">
          <span>{error}</span>
          <button onClick={() => setError(null)}>{t.dismiss}</button>
        </div>
      )}
      {info && !error && (
        <div className="fm-banner info" role="status">
          <span>{info}</span>
          <button onClick={() => setInfo(null)}>{t.dismiss}</button>
        </div>
      )}
      <div className="fm-main">
        {ready && (
          <FileManager
            files={items}
            isLoading={loading}
            initialPath={current.current}
            height="100%"
            width="100%"
            layout="list"
            language={lang === 'zh' ? 'zh-CN' : 'en-US'}
            fontFamily="inherit"
            primaryColor="#3d63dd"
            enableFilePreview={false}
            fileUploadConfig={{ url: UPLOAD_URL }}
            onFileUploading={(_file: File, parent: Item | undefined) => ({ path: parent?.path ?? current.current })}
            onFolderChange={(path: string) => {
              current.current = path;
              setLoading(true);
              void tree
                .load(path)
                .catch((err) => setError(failure(err)))
                .finally(() => {
                  show();
                  setLoading(false);
                });
            }}
            onRefresh={() => void run(async () => [join(current.current, '.')])}
            onCreateFolder={async (name: string, parent: Item | undefined) => {
              const dir = parent?.path ?? current.current;
              let made: Item | undefined;
              await run(async () => {
                made = await ops.createFolder(dir, name);
                return [made.path];
              });
              return made;
            }}
            onRename={(item: Item, name: string) => void run(() => ops.rename(item.path, name))}
            onDelete={(list: Item[]) => void run(() => ops.remove(list.map((i) => i.path)))}
            onPaste={(list: Item[], dest: Item | undefined, how: 'copy' | 'move') => void run(() => ops.paste(list, dest?.path ?? current.current, how))}
            onDownload={(list: Item[]) =>
              void run(async () => {
                if (list.some((i) => i.isDirectory)) setError(t.noFolderDownload);
                for (const i of list) if (!i.isDirectory) await download(files, i, setInfo);
              })
            }
            onFileOpen={(item: Item) => void (item.isDirectory || open(item))}
            onError={(err: { message: string }) => setError(err.message)}
          />
        )}
      </div>
      {shown && <Preview shown={shown} close={closePreview} save={(item) => void download(files, item, setInfo).catch((err) => setError(failure(err)))} />}
    </div>
  );
}

const files = (globalThis as { h5box?: { files: PageFiles } }).h5box?.files;
const root = createRoot(document.getElementById('app')!);
root.render(files ? <App files={files} /> : <p style={{ padding: 16 }}>{t.notInBox}</p>);
