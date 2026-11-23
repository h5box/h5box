// The box's applications (docs/desktop.md): what freedesktop's desktop entries in the box say, as the embedder, an agent
// and the desktop shell list, draw and start them through box.display (apps(), icon(), launch(), onApps()).

/** An application of the box: a desktop entry (freedesktop's Desktop Entry Specification), as the box has it now. */
export interface AppInfo {
  /**
   * Its desktop file ID (the entry's path below an `applications` directory, `/` as `-`: 'foot.desktop'); for a
   * launcher on the desktop (a `.desktop` file in ~/Desktop) its path in the box ('/root/Desktop/foot.desktop').
   */
  id: string;
  /**
   * What it is: a program in the box ('Application'), or a link to a URL ('Link', which launch() does not open yet:
   * web windows come later). Kinds of applications that are not the box's (an embedder's web page) may come later.
   */
  type: 'Application' | 'Link';
  /** Its name (Name), in the language asked for where the entry has one (Name[zh_CN]), else as it is. */
  name: string;
  /** What kind of program it is (GenericName: 'Terminal'), and a line about it (Comment): localized likewise. */
  genericName?: string;
  comment?: string;
  /** Its icon (Icon): a name in the icon theme, or an absolute path; box.display.icon() gives the picture. */
  icon?: string;
  /** An Application's command line (Exec, with its field codes) and working directory (Path). */
  exec?: string;
  path?: string;
  /** An Application that runs in a terminal (Terminal=true): launch() starts it in foot. */
  terminal?: true;
  /** A Link's URL. */
  url?: string;
  /** Categories and MIME types it says it is of and handles (Categories, MimeType). */
  categories: string[];
  mimeTypes: string[];
  /** What its windows' app_id may be (StartupWMClass), besides its desktop file ID without `.desktop`. */
  startupWMClass?: string;
  /** Not to be shown in menus (NoDisplay=true; OnlyShowIn or NotShowIn that leave this desktop out): launch() starts it all the same. */
  noDisplay?: true;
  /** It has one main window (SingleMainWindow=true): the desktop raises that window rather than start another. */
  singleMainWindow?: true;
  /** A launcher on the desktop: a `.desktop` file in ~/Desktop. */
  desktop?: true;
  /** Where its desktop entry is in the box. */
  file: string;
}

/** What apps() and onApps() take. */
export interface AppsOptions {
  /**
   * The language of the names, generic names and comments: a BCP 47 tag ('zh-CN') or a POSIX locale ('zh_CN.UTF-8');
   * none: the entries' own (unlocalized) ones.
   */
  lang?: string;
}

/** What icon() takes. */
export interface IconOptions {
  /** The size wanted, in pixels (CSS pixels times devicePixelRatio, for a sharp picture): 48 by default, 1 to 1024. */
  size?: number;
}

/** An icon's picture, to be shown as an image (an <img>'s data: URL), never as markup. */
export interface AppIcon {
  type: 'image/png' | 'image/svg+xml';
  data: Uint8Array;
  /** A PNG's width in pixels; null for SVG, which scales. */
  width: number | null;
}

/** What launch() takes. */
export interface LaunchOptions {
  /** Files in the box to open (paths), for the entry's %f or %F. */
  files?: string[];
  /** URIs to open, for %u or %U (file:// ones for %f and %F too). */
  uris?: string[];
  /** More environment for the program, over the box's defaults (PATH, HOME, USER, LANG) and the display's two. */
  env?: Record<string, string>;
}
