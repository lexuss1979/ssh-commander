import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import {
  api,
  downloadBatch,
  downloadDirUrl,
  downloadUrl,
  formatDate,
  formatSize,
  searchFiles,
  uploadDirArchive,
  uploadFile,
} from '../api';
import type { AgentAskMode, FileEntry, FileListResponse, FileSearchResult, Profile } from '../types';
import { LogViewer } from '../components/LogViewer';
import { Modal } from '../components/Modal';
import { TipBanner } from '../components/TipBanner';
import { UploadStatusBar } from '../components/UploadStatusBar';
import { useSortBy, SortableTh } from '../hooks/useSortBy';
import { useT } from '../i18n';
import { isTipSeen, markTipSeen } from '../tips';
import { entriesForPath, type PathListing } from '../file-listing';
import {
  createUploadStore,
  UploadQueueTracker,
  type UploadProgressTotals,
  type UploadStatus,
} from '../upload-progress';

// The editor with highlighting loads as a separate chunk to keep the main bundle small
const CodeEditor = lazy(() => import('../components/CodeEditor'));

// Directory listing auto-sync: sequential, visible-tab-only polling. Five
// seconds matches the other live tabs (Services, Nginx, Ports, Cron) and a
// single readdir on the persistent SFTP connection is cheap.
const AUTO_SYNC_INTERVAL_MS = 5000;
const AUTO_SYNC_INTERVAL_SEC = AUTO_SYNC_INTERVAL_MS / 1000;

interface Props {
  profile: Profile;
  showError: (msg: string) => void;
  visible: boolean;
  onAskAgent: (text: string, mode?: AgentAskMode, source?: string) => void;
  onProfilesChanged: () => void;
  /** One-shot navigation to a path (from the "What takes space" navigator); App resets it via onFilesPathConsumed. */
  openPath?: string | null;
  onFilesPathConsumed?: () => void;
  /** "Open in terminal" — open the profile's terminal tab with a cd into the path directory. */
  onOpenInTerminal?: (path: string) => void;
}

function fileQuery(profileId: string, path: string): string {
  const params = new URLSearchParams({ profileId, path });
  return `/api/files/list?${params}`;
}

// SVG icons on currentColor — readable on both themes (instead of emoji,
// which are nearly invisible on the light theme).
const FOLDER_ICON = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z" />
  </svg>
);
const FILE_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6z" />
    <path d="M14 2v6h6" />
  </svg>
);
const DOWN_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3v12M6 11l6 6 6-6" />
    <path d="M5 21h14" />
  </svg>
);
const EDIT_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
  </svg>
);
const EYE_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);
// "View" — read-only with extension-based highlighting (a magnifier),
// distinguishable from the eye (a live tail) and the pencil (editing).
const VIEW_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="11" cy="11" r="7" />
    <line x1="20.5" y1="20.5" x2="16" y2="16" />
  </svg>
);
// Rename — a "pencil on a name field" (distinct from the content-editing
// pencil) and clearly readable at 13px.
const RENAME_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
    <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
  </svg>
);
const LOCK_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3.5" y="11" width="17" height="10" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);
const X_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);
// Copy path — a "two sheets" icon (distinct from the edit pencil).
const COPY_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);
// The checkmark — brief "copied" feedback.
const CHECK_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M20 6L9 17l-5-5" />
  </svg>
);
// Open in terminal — a shell prompt.
const TERMINAL_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M4 17l6-5-6-5" />
    <path d="M12 19h8" />
  </svg>
);
// "More" — three dots (the overflow menu of rarely used actions).
const MORE_ICON = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <circle cx="5" cy="12" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="19" cy="12" r="1.6" />
  </svg>
);

export function FilesPage({ profile, showError, visible, onAskAgent, onProfilesChanged, openPath, onFilesPathConsumed, onOpenInTerminal }: Props) {
  const { t } = useT();
  const [path, setPath] = useState('/');
  // The editable address bar: draft is synced with path, Enter navigates.
  const [pathDraft, setPathDraft] = useState('/');
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  // The path of the just-copied entry — a brief copy-icon highlight.
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copiedPathTimer = useRef<number | null>(null);
  // The "More" overflow menu (rarely used row actions).
  const [overflowMenu, setOverflowMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);
  // Directory listings are tagged with the path they belong to: while a new
  // directory is loading, the previous rows are never shown under the new path.
  const [listing, setListing] = useState<PathListing<FileEntry> | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  // Listing requests are sequenced and aborted on navigation/tab hide: a
  // stale response must never replace the current directory's entries.
  const listingSeq = useRef(0);
  const listingAbort = useRef<AbortController | null>(null);
  const listingBackground = useRef(false);
  const loadRef = useRef<((background?: boolean) => Promise<void>) | null>(null);
  const [editTarget, setEditTarget] = useState<FileEntry | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editLoading, setEditLoading] = useState(false);
  // "View" — a read-only file with syntax highlighting by extension.
  const [viewTarget, setViewTarget] = useState<FileEntry | null>(null);
  const [viewContent, setViewContent] = useState('');
  const [viewLoading, setViewLoading] = useState(false);
  // A stable no-op for read-only CodeMirror (onChange is required).
  const noop = useCallback(() => {}, []);
  const [promptState, setPromptState] = useState<{ title: string; value: string; action: 'mkdir' | 'rename' | 'chmod' | 'newfile'; target?: FileEntry } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const archiveInputRef = useRef<HTMLInputElement>(null);
  const [uploadingArchive, setUploadingArchive] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadStore] = useState(createUploadStore);
  const uploadBusyRef = useRef(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'name' | 'content'>('name');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<FileSearchResult[] | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragCounter = useRef(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchLoading, setBatchLoading] = useState(false);
  // Live log viewing (epic 14): tailTarget — the path of the open file,
  // addLogInput — the value of the modal's "+ path" input for the chips.
  const [tailTarget, setTailTarget] = useState<string | null>(null);
  const [addLogOpen, setAddLogOpen] = useState(false);
  const [addLogInput, setAddLogInput] = useState('');
  // One-time tips (docs/feature-discovery-plan.md, items 7-8). The folder
  // download tip is armed by the first listing containing a directory; the
  // log-pin tip lives while nothing is pinned. markTipSeen (✕ or actually
  // using the feature) retires both for good — the flag survives reloads.
  const [showFolderTip, setShowFolderTip] = useState(false);
  const [logPinTipActive, setLogPinTipActive] = useState(() => !isTipSeen('files-log-pin'));

  const entries = entriesForPath(listing, path);
  const fileAccessors = useMemo(() => ({
    // Folders always come before files; within a group — alphabetically.
    name: (e: FileEntry) => `${e.isDirectory ? '0' : '1'}${e.name.toLowerCase()}`,
    size: (e: FileEntry) => e.size,
    mtime: (e: FileEntry) => e.mtime,
    mode: (e: FileEntry) => e.mode,
  }), []);
  const { sort: fileSort, toggle: toggleFileSort, sorted: sortedEntries } = useSortBy(entries, fileAccessors, { key: 'name', dir: 'asc' });

  const load = useCallback(async (background = false): Promise<void> => {
    const seq = ++listingSeq.current;
    listingAbort.current?.abort();
    const controller = new AbortController();
    listingAbort.current = controller;
    listingBackground.current = background;
    if (background) setSyncing(true);
    else setLoading(true);
    try {
      const data = await api<FileListResponse>(fileQuery(profile.id, path), { signal: controller.signal });
      if (seq !== listingSeq.current) return;
      setListing({ path, entries: data.entries });
      // Selections of entries that disappeared on the server are dropped;
      // unchanged selections keep their identity.
      setSelected((prev) => {
        if (prev.size === 0) return prev;
        const present = new Set(data.entries.map((e) => e.path));
        const next = new Set<string>();
        for (const p of prev) if (present.has(p)) next.add(p);
        return next.size === prev.size ? prev : next;
      });
      setSyncError(null);
      // Folder-download tip: arm once, on the first listing that has a
      // directory (not re-armed per folder while the tip is alive).
      if (!isTipSeen('files-folder-download') && data.entries.some((e) => e.isDirectory)) {
        setShowFolderTip(true);
      }
    } catch (err) {
      if (seq !== listingSeq.current) return;
      if ((err as Error).name === 'AbortError') return;
      const message = (err as Error).message;
      // Background failures are visible in the toolbar indicator instead of
      // a toast every 5 seconds; an explicit refresh still reports a toast.
      setSyncError(message);
      if (!background) showError(message);
    } finally {
      if (seq === listingSeq.current) {
        setLoading(false);
        setSyncing(false);
        listingAbort.current = null;
        listingBackground.current = false;
      }
    }
  }, [profile.id, path, showError]);

  // Cancel an in-flight BACKGROUND listing and invalidate its response by
  // bumping the sequence. A foreground navigation/manual load is left alone:
  // the table shows no rows for the new path until that response arrives, and
  // cancelling it would strand the page on an old directory's listing.
  const cancelBackgroundListing = useCallback(() => {
    if (!listingBackground.current) return;
    listingSeq.current++;
    listingBackground.current = false;
    const controller = listingAbort.current;
    listingAbort.current = null;
    controller?.abort();
    setLoading(false);
    setSyncing(false);
  }, []);

  // The latest listing callback, for completions of long async actions: an
  // upload may finish after the user navigated to another directory or hid
  // the tab. Only a visible page arms it; a hidden/unmounted page ignores
  // late completions instead of firing requests and toasts on another tab.
  const refresh = useCallback(() => {
    if (uploadBusyRef.current) return;
    void loadRef.current?.();
  }, []);

  // Load immediately on navigation and when the keep-alive tab becomes visible;
  // a hidden tab holds no in-flight listing request and disarms refresh().
  useEffect(() => {
    if (!visible) {
      loadRef.current = null;
      return;
    }
    loadRef.current = load;
    void load();
    return () => {
      loadRef.current = null;
      listingAbort.current?.abort();
    };
  }, [load, visible]);

  // Auto-sync only while the tab is visible: sequential requests, never
  // overlapping a manual load or an upload, and paused while hidden.
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      if (cancelled) return;
      if (!uploadBusyRef.current && !listingAbort.current) {
        await load(true);
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void tick(), AUTO_SYNC_INTERVAL_MS);
      }
    };
    timer = window.setTimeout(() => void tick(), AUTO_SYNC_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [load, visible]);

  // "Open in files" from the "What takes space" navigator (epic 16): a
  // one-shot navigation to a path. The page is mounted keep-alive — the
  // effect fires on tab switches; App resets openPath via onFilesPathConsumed.
  useEffect(() => {
    if (!openPath) return;
    setSelected(new Set());
    setSearchResults(null);
    setPath(openPath);
    setPathDraft(openPath);
    onFilesPathConsumed?.();
  }, [openPath, onFilesPathConsumed]);

  const reconnect = async () => {
    try {
      await api(`/api/profiles/${encodeURIComponent(profile.id)}/reconnect`, { method: 'POST' });
      refresh();
    } catch (err) {
      showError((err as Error).message);
    }
  };

  const uploadArchive = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file || uploadBusyRef.current) return;
    uploadBusyRef.current = true;
    setUploadBusy(true);
    cancelBackgroundListing();
    setUploadingArchive(true);
    let sent = false;
    const show = (phase: UploadStatus['phase'], loaded: number) => {
      uploadStore.set({
        kind: 'archive',
        phase,
        fileName: file.name,
        fileIndex: 1,
        fileCount: 1,
        bytesSent: Math.max(0, Math.min(file.size, loaded)),
        bytesTotal: file.size,
        processedFiles: 0,
        failedFiles: 0,
      });
    };
    show('uploading', 0);
    try {
      await uploadDirArchive(profile.id, path, file, {
        onProgress: (loaded) => {
          if (!sent) show('uploading', loaded);
        },
        onUploaded: () => {
          sent = true;
          show('processing', file.size);
        },
      });
    } catch (err) {
      showError(`${file.name}: ${(err as Error).message}`);
    } finally {
      uploadBusyRef.current = false;
      setUploadBusy(false);
      setUploadingArchive(false);
      uploadStore.set(null);
      if (archiveInputRef.current) archiveInputRef.current.value = '';
      refresh();
    }
  };

  const runSearch = async () => {
    const pattern = searchQuery.trim();
    if (!pattern) return;
    setSearching(true);
    try {
      setSearchResults(await searchFiles(profile.id, path, pattern, searchMode));
    } catch (err) {
      setSearchResults(null);
      showError((err as Error).message);
    } finally {
      setSearching(false);
    }
  };

  const openSearchResult = async (result: FileSearchResult) => {
    const parent = result.path.replace(/\/[^/]*$/, '') || '/';
    const name = result.path.split('/').pop() ?? result.path;
    const openAsFile = () => {
      navigate(parent);
      void openEditor({ name, path: result.path, isDirectory: false, isSymlink: false, size: 0, mtime: 0, mode: '' });
    };
    if (searchMode === 'content') {
      // a content match is always a file
      openAsFile();
      return;
    }
    // by name the type is unknown: try opening as a directory, otherwise as a file
    try {
      await api<FileListResponse>(fileQuery(profile.id, result.path));
      navigate(result.path);
    } catch {
      openAsFile();
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0 || uploadBusyRef.current) return;
    const list = Array.from(files);
    uploadBusyRef.current = true;
    setUploadBusy(true);
    cancelBackgroundListing();
    const tracker = new UploadQueueTracker(list);
    try {
      for (let i = 0; i < list.length; i++) {
        const file = list[i];
        const fileIndex = i + 1;
        const fileCount = list.length;
        let sent = false;
        const show = (phase: UploadStatus['phase'], totals: UploadProgressTotals = tracker.snapshot()) => {
          uploadStore.set({
            kind: 'files',
            phase,
            fileName: file.name,
            fileIndex,
            fileCount,
            ...totals,
          });
        };
        tracker.beginFile(file.size);
        show('uploading');
        try {
          await uploadFile(profile.id, path, file.name, file, {
            onProgress: (loaded) => {
              if (!sent) show('uploading', tracker.reportProgress(loaded));
            },
            onUploaded: () => {
              sent = true;
              show('processing', tracker.reportFullySent());
            },
          });
          tracker.completeFile();
        } catch (err) {
          // Only bytes actually reported as sent count; the unsent remainder
          // stays out of bytesSent and the failure gets its own counter.
          show('uploading', tracker.failFile());
          showError(`${file.name}: ${(err as Error).message}`);
        }
      }
    } finally {
      uploadBusyRef.current = false;
      setUploadBusy(false);
      uploadStore.set(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      refresh();
    }
  };

  // Drag & drop: an enter/leave counter handles nested elements correctly.
  const onDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current++;
    if (!uploadBusyRef.current && e.dataTransfer.types.includes('Files')) setDragOver(true);
  };
  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current--;
    if (dragCounter.current <= 0) {
      dragCounter.current = 0;
      setDragOver(false);
    }
  };
  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current = 0;
    setDragOver(false);
    const files = e.dataTransfer.files;
    if (files.length > 0 && !uploadBusyRef.current) await upload(files);
  };

  // Multi-select: toggle, select all, batch download/delete.
  const toggleSelect = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };
  const toggleSelectAll = () => {
    if (selected.size === sortedEntries.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(sortedEntries.map((e) => e.path)));
    }
  };
  // A directory change clears the selection.
  const navigate = (p: string) => { setSelected(new Set()); setPath(p); setPathDraft(p); };

  // Up (the parent directory).
  const goUp = () => {
    const parent = path === '/' ? '/' : path.replace(/\/[^/]*$/, '') || '/';
    navigate(parent);
  };

  // Copy the current path; a brief button highlight.
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(path);
    } catch {
      /* clipboard may be unavailable */
    }
    setCopied(true);
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  // Copy the path of a specific entry; the copy icon highlights in the row.
  const copyEntryPath = async (entry: FileEntry) => {
    try {
      await navigator.clipboard.writeText(entry.path);
    } catch {
      /* clipboard may be unavailable */
    }
    setCopiedPath(entry.path);
    if (copiedPathTimer.current) window.clearTimeout(copiedPathTimer.current);
    copiedPathTimer.current = window.setTimeout(() => setCopiedPath(null), 1500);
  };

  // "Open in terminal": for a directory — itself, for a file — its parent.
  const openInTerminal = (entry: FileEntry) => {
    const cwd = entry.isDirectory ? entry.path : entry.path.replace(/\/[^/]*$/, '') || '/';
    onOpenInTerminal?.(cwd);
  };

  // The "More" overflow menu: positioned by the trigger button (a fixed menu
  // outside the scroll container so it is not clipped).
  const openOverflowMenu = (e: React.MouseEvent, path: string) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const w = Math.min(240, window.innerWidth);
    const h = 240;
    setOverflowMenu({
      path,
      x: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)),
      y: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - h)),
    });
  };

  // The overflow menu closes on an outside click and on Esc.
  useEffect(() => {
    if (!overflowMenu) return;
    const onDown = (e: MouseEvent) => {
      if (overflowMenuRef.current && !overflowMenuRef.current.contains(e.target as Node)) {
        setOverflowMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOverflowMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [overflowMenu]);

  // Navigate to the entered path (Enter in the address bar).
  const commitPathDraft = () => {
    const v = pathDraft.trim();
    if (!v.startsWith('/')) {
      showError(t('files.pathMustStartSlash'));
      setPathDraft(path);
      return;
    }
    navigate(v);
  };

  // Epic 14: live log viewing. buildUrl is stabilized with useCallback —
  // LogViewer restarts the stream when the prop identity changes.
  const buildTailUrl = useCallback(
    (follow: boolean) => {
      const params = new URLSearchParams({
        profileId: profile.id,
        path: tailTarget ?? '',
        lines: '500',
        follow: follow ? '1' : '0',
      });
      return `/api/files/tail?${params}`;
    },
    [profile.id, tailTarget],
  );

  // PUT log-paths — a dedicated route: a full profile update tears down the
  // SSH connection and would kill an open tail-stream.
  const putLogPaths = useCallback(
    async (paths: string[]): Promise<boolean> => {
      try {
        await api(`/api/profiles/${encodeURIComponent(profile.id)}/log-paths`, {
          method: 'PUT',
          body: JSON.stringify({ paths }),
        });
        onProfilesChanged();
        return true;
      } catch (err) {
        showError((err as Error).message);
        return false;
      }
    },
    [profile.id, onProfilesChanged, showError],
  );

  const pinnedPaths = useMemo(() => profile.logPaths ?? [], [profile.logPaths]);
  const tailPinned = tailTarget !== null && pinnedPaths.includes(tailTarget);

  const submitAddLog = async () => {
    const value = addLogInput.trim();
    if (!value.startsWith('/')) {
      showError(t('files.pathMustStartSlash'));
      return;
    }
    // on a server rejection (non-absolute, ..) the modal stays open
    if (await putLogPaths([...pinnedPaths, value])) {
      setAddLogOpen(false);
      setAddLogInput('');
    }
  };

  const batchDownload = async () => {
    if (selected.size === 0) return;
    // The checkbox flow is what the folder-download tip advertises — retire it.
    markTipSeen('files-folder-download');
    setShowFolderTip(false);
    setBatchLoading(true);
    try {
      const names = sortedEntries.filter((e) => selected.has(e.path)).map((e) => e.name);
      await downloadBatch(profile.id, path, names);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBatchLoading(false);
    }
  };
  const batchDelete = async () => {
    if (selected.size === 0) return;
    const count = selected.size;
    if (!window.confirm(t('files.batchDeleteConfirm', count))) return;
    for (const entry of sortedEntries) {
      if (!selected.has(entry.path)) continue;
      try {
        await api('/api/files/delete', {
          method: 'POST',
          body: JSON.stringify({ profileId: profile.id, path: entry.path, recursive: true }),
        });
      } catch (err) {
        showError(`${entry.name}: ${(err as Error).message}`);
      }
    }
    setSelected(new Set());
    refresh();
  };

  const remove = async (entry: FileEntry) => {
    let recursive = false;
    if (entry.isDirectory) {
      recursive = window.confirm(t('files.deleteDirRecursiveConfirm', { path: entry.path }));
      if (!recursive && !window.confirm(t('files.deleteDirEmptyConfirm', { path: entry.path }))) return;
    } else if (!window.confirm(t('files.deleteFileConfirm', { path: entry.path }))) {
      return;
    }
    try {
      await api('/api/files/delete', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id, path: entry.path, recursive }),
      });
      refresh();
    } catch (err) {
      showError((err as Error).message);
    }
  };

  const openEditor = async (entry: FileEntry) => {
    setEditTarget(entry);
    setEditLoading(true);
    setEditContent('');
    try {
      const params = new URLSearchParams({ profileId: profile.id, path: entry.path });
      const data = await api<{ content: string }>(`/api/files/read?${params}`);
      setEditContent(data.content);
    } catch (err) {
      showError((err as Error).message);
      setEditTarget(null);
    } finally {
      setEditLoading(false);
    }
  };

  // "View" (read-only): the same /api/files/read, but in a readOnly editor
  // with extension-based highlighting — no saving.
  const openView = async (entry: FileEntry) => {
    setViewTarget(entry);
    setViewLoading(true);
    setViewContent('');
    try {
      const params = new URLSearchParams({ profileId: profile.id, path: entry.path });
      const data = await api<{ content: string }>(`/api/files/read?${params}`);
      setViewContent(data.content);
    } catch (err) {
      showError((err as Error).message);
      setViewTarget(null);
    } finally {
      setViewLoading(false);
    }
  };

  const saveEdit = async () => {
    if (!editTarget) return;
    try {
      await api('/api/files/write', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id, path: editTarget.path, content: editContent }),
      });
      setEditTarget(null);
      refresh();
    } catch (err) {
      showError((err as Error).message);
    }
  };

  const submitPrompt = async () => {
    if (!promptState) return;
    try {
      if (promptState.action === 'mkdir') {
        const target = path === '/' ? `/${promptState.value}` : `${path}/${promptState.value}`;
        await api('/api/files/mkdir', { method: 'POST', body: JSON.stringify({ profileId: profile.id, path: target }) });
      } else if (promptState.action === 'newfile') {
        const target = path === '/' ? `/${promptState.value}` : `${path}/${promptState.value}`;
        await api('/api/files/write', { method: 'POST', body: JSON.stringify({ profileId: profile.id, path: target, content: '' }) });
      } else if (promptState.action === 'rename' && promptState.target) {
        const target = path === '/' ? `/${promptState.value}` : `${path}/${promptState.value}`;
        await api('/api/files/rename', {
          method: 'POST',
          body: JSON.stringify({ profileId: profile.id, from: promptState.target.path, to: target }),
        });
      } else if (promptState.action === 'chmod' && promptState.target) {
        await api('/api/files/chmod', {
          method: 'POST',
          body: JSON.stringify({ profileId: profile.id, path: promptState.target.path, mode: promptState.value }),
        });
      }
      setPromptState(null);
      refresh();
    } catch (err) {
      showError((err as Error).message);
    }
  };

  const promptTitle = {
    mkdir: t('files.promptMkdir'),
    newfile: t('files.promptNewfile'),
    rename: t('files.promptRename'),
    chmod: t('files.promptChmod'),
  }[promptState?.action ?? 'mkdir'];

  return (
    <div className="page files-page">
      <div className="toolbar files-toolbar">
        <div className="addr-row">
          <div className="addr-bar">
            <button className="addr-btn" title={t('files.goUpTitle')} onClick={goUp}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
            <button className="addr-btn" title={t('files.copyPathTitle')} onClick={() => void copyPath()}>
              {copied ? (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6L9 17l-5-5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              )}
            </button>
            <input
              className="path-input"
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && commitPathDraft()}
              onBlur={() => setPathDraft(path)}
              spellCheck={false}
            />
          </div>

          <div className="tools">
            <div className="tools-group">
              <button className="btn btn-small" onClick={() => setPromptState({ title: t('files.promptMkdir'), value: '', action: 'mkdir' })}>
                <span className="ic">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </span>
                {t('files.newFolder')}
              </button>
              <button className="btn btn-small" onClick={() => setPromptState({ title: t('files.promptNewfile'), value: '', action: 'newfile' })}>
                <span className="ic">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </span>
                {t('files.newFile')}
              </button>
            </div>
            <span className="tools-sep" />
            <div className="tools-group">
              <button
                className="btn btn-small"
                disabled={uploadBusy}
                onClick={() => fileInputRef.current?.click()}
              >
                <span className="ic">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 16V4M6 10l6-6 6 6" />
                    <path d="M4 20h16" />
                  </svg>
                </span>
                {t('files.upload')}
              </button>
              <button
                className="btn btn-small"
                disabled={uploadBusy}
                onClick={() => archiveInputRef.current?.click()}
                title={t('files.archiveTitle')}
              >
                {uploadingArchive ? (
                  t('files.extracting')
                ) : (
                  <>
                    <span className="ic">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M12 3v12M6 11l6 6 6-6" />
                        <path d="M5 21h14" />
                      </svg>
                    </span>
                    {t('files.archive')}
                  </>
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => void upload(e.target.files)}
              />
              <input
                ref={archiveInputRef}
                type="file"
                accept=".tar.gz,.tgz,application/gzip"
                hidden
                onChange={(e) => void uploadArchive(e.target.files)}
              />
            </div>
            <span className="tools-sep" />
            <div className="tools-group">
              <button className="btn btn-ghost btn-small" disabled={uploadBusy} onClick={refresh}>↻ {t('common.refresh')}</button>
              <span
                className={`files-sync${syncError ? ' files-sync-error' : loading || syncing ? ' syncing' : ''}`}
                title={
                  syncError
                    ? t('files.autoSyncErrorTitle', { error: syncError })
                    : t('files.autoSyncTitle', { sec: AUTO_SYNC_INTERVAL_SEC })
                }
              >
                <span className="files-sync-dot" aria-hidden />
                {syncError
                  ? t('files.autoSyncError')
                  : t('files.autoSyncStatus', { sec: AUTO_SYNC_INTERVAL_SEC })}
              </span>
              <button
                className="btn btn-ghost btn-small"
                title={t('files.reconnectTitle')}
                onClick={() => void reconnect()}
              >
                ⇄ {t('files.reconnect')}
              </button>
            </div>
            {selected.size > 0 && (
              <>
                <span className="tools-sep" />
                <div className="tools-group">
                  <span className="muted" style={{ fontSize: 12 }}>{t('files.selectedCount', { n: selected.size })}</span>
                  <button className="btn btn-small" disabled={batchLoading} onClick={() => void batchDownload()}>
                    {batchLoading ? (
                      t('files.packing')
                    ) : (
                      <>
                        <span className="ic">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 4v12M6 12l6 6 6-6" />
                            <path d="M5 21h14" />
                          </svg>
                        </span>
                        {t('files.download')}
                      </>
                    )}
                  </button>
                  <button className="btn btn-small btn-danger" onClick={() => void batchDelete()}>
                    <span className="ic">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M18 6L6 18M6 6l12 12" />
                      </svg>
                    </span>
                    {t('common.delete')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="crumb-rail">
          <button className="btn btn-ghost" onClick={() => navigate('/')}>/</button>
          {path !== '/' &&
            path
              .split('/')
              .filter(Boolean)
              .map((part, i, arr) => {
                const crumbsPath = `/${arr.slice(0, i + 1).join('/')}`;
                return (
                  <span key={crumbsPath} className="crumb">
                    <button className="btn btn-ghost" onClick={() => navigate(crumbsPath)}>
                      {part}
                    </button>
                  </span>
                );
              })}
        </div>
      </div>

      {/* The pinned logs row — compact chips by file name (the full path in
          the tooltip); "+" is reachable even with an empty logPaths. */}
      <div className="log-bookmarks">
        <span className="lbl">{t('files.pinnedLogs')}</span>
        {pinnedPaths.map((p) => (
          <span key={p} className="log-pin">
            <span className="ic">{FILE_ICON}</span>
            <button className="name" title={t('files.watchTitle', { path: p })} onClick={() => setTailTarget(p)}>
              {p.split('/').pop() || p}
            </button>
            <button
              className="rm"
              title={t('files.unpinTitle')}
              onClick={() => void putLogPaths(pinnedPaths.filter((x) => x !== p))}
            >
              {X_ICON}
            </button>
          </span>
        ))}
        <button
          className="log-pin-add"
          title={t('files.addLogTitle')}
          onClick={() => setAddLogOpen(true)}
        >
          <span className="ic">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </span>
          {t('files.addLog')}
        </button>
      </div>

      {/* Folder-download tip (docs/feature-discovery-plan.md, item 7): armed
          by the first listing with a directory, retired by the row/batch
          download handlers (markTipSeen) or the banner's ✕. */}
      {showFolderTip && (
        <TipBanner id="files-folder-download">{t('tips.filesFolderDownload')}</TipBanner>
      )}

      <div className="search-panel">
        <input
          className="search-input"
          placeholder={searchMode === 'name' ? t('files.searchNamePlaceholder') : t('files.searchContentPlaceholder')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void runSearch()}
        />
        <div className="search-mode">
          <button
            className={`btn${searchMode === 'name' ? ' active' : ''}`}
            onClick={() => setSearchMode('name')}
          >
            {t('files.searchModeName')}
          </button>
          <button
            className={`btn${searchMode === 'content' ? ' active' : ''}`}
            onClick={() => setSearchMode('content')}
          >
            {t('files.searchModeContent')}
          </button>
        </div>
        <button className="btn" disabled={searching || !searchQuery.trim()} onClick={() => void runSearch()}>
          {searching ? t('files.searching') : t('files.search')}
        </button>
        {searchResults !== null && !searching && (
          <button className="btn btn-ghost" onClick={() => setSearchResults(null)}>{t('files.hide')}</button>
        )}
      </div>

      {(searching || searchResults !== null) && (
        <div className="search-results">
          {searching ? (
            <p className="muted">{t('files.searchInProgress')}</p>
          ) : searchResults !== null && searchResults.length === 0 ? (
            <p className="muted">{t('files.searchEmpty')}</p>
          ) : (
            <ul>
              {(searchResults ?? []).map((r, i) => (
                <li key={`${r.path}:${r.line ?? i}`}>
                  <button className="link-cell" onClick={() => void openSearchResult(r)}>
                    <span className="search-result-path">{r.path}</span>
                    {r.line !== undefined && <span className="mono search-result-line">:{r.line}</span>}
                  </button>
                  {r.preview && <div className="search-preview mono">{r.preview}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div
        className={`table-wrap${dragOver ? ' drop-target' : ''}`}
        onDragEnter={onDragEnter}
        onDragLeave={onDragLeave}
        onDragOver={onDragOver}
        onDrop={(e) => void onDrop(e)}
      >
        {dragOver && (
          <div className="drop-overlay">
            <span>{t('files.dropHint')}</span>
          </div>
        )}
        <table className="data-table">
          <thead>
            <tr>
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  checked={sortedEntries.length > 0 && selected.size === sortedEntries.length}
                  onChange={toggleSelectAll}
                  title={t('files.selectAllTitle')}
                />
              </th>
              <SortableTh sortKey="name" currentSort={fileSort} onToggle={toggleFileSort}>{t('files.colName')}</SortableTh>
              <SortableTh sortKey="size" currentSort={fileSort} onToggle={toggleFileSort} className="col-narrow">{t('files.colSize')}</SortableTh>
              <SortableTh sortKey="mtime" currentSort={fileSort} onToggle={toggleFileSort} className="col-narrow">{t('files.colModified')}</SortableTh>
              <SortableTh sortKey="mode" currentSort={fileSort} onToggle={toggleFileSort} className="col-narrow">{t('files.colMode')}</SortableTh>
              <th className="col-narrow">{t('files.colActions')}</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={6} className="muted">{t('common.loading')}</td>
              </tr>
            )}
            {!loading && sortedEntries.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">{t('files.emptyDir')}</td>
              </tr>
            )}
            {sortedEntries.map((entry) => (
              <tr key={entry.path} className={selected.has(entry.path) ? 'selected' : ''}>
                <td>
                  <input
                    type="checkbox"
                    checked={selected.has(entry.path)}
                    onChange={() => toggleSelect(entry.path)}
                  />
                </td>
                <td>
                  <button
                    className="link-cell"
                    onClick={() => entry.isDirectory && navigate(entry.path)}
                  >
                    <span className={`file-kind ${entry.isDirectory ? 'dir' : 'file'}`}>
                      {entry.isDirectory ? FOLDER_ICON : FILE_ICON}
                    </span>
                    {entry.name}
                    {entry.isSymlink && ' →'}
                  </button>
                </td>
                <td className="col-narrow">{entry.isDirectory ? '—' : formatSize(entry.size)}</td>
                <td className="col-narrow">{formatDate(entry.mtime)}</td>
                <td className="col-narrow mono">{entry.mode}</td>
                <td className="col-narrow">
                  <div className="row-actions">
                    {/* Important actions on one row; the rest in "…" (overflowMenu). */}
                    {entry.isDirectory ? (
                      <a
                        className="btn btn-mini"
                        href={downloadDirUrl(profile.id, entry.path)}
                        title={t('files.downloadDirTitle')}
                        onClick={() => {
                          // Using the feature retires the tip for good.
                          markTipSeen('files-folder-download');
                          setShowFolderTip(false);
                        }}
                      >
                        {DOWN_ICON}
                      </a>
                    ) : (
                      <>
                        <a className="btn btn-mini" href={downloadUrl(profile.id, entry.path)} title={t('files.download')}>
                          {DOWN_ICON}
                        </a>
                        <button
                          className="btn btn-mini"
                          title={t('files.viewTitle')}
                          onClick={() => void openView(entry)}
                        >
                          {VIEW_ICON}
                        </button>
                        <button className="btn btn-mini" title={t('files.editTitle')} onClick={() => void openEditor(entry)}>
                          {EDIT_ICON}
                        </button>
                      </>
                    )}
                    {entry.isDirectory && (
                      <button
                        className="btn btn-mini"
                        title={t('files.openInTerminalTitle')}
                        onClick={() => openInTerminal(entry)}
                      >
                        {TERMINAL_ICON}
                      </button>
                    )}
                    <button className="btn btn-mini btn-danger" title={t('common.delete')} onClick={() => void remove(entry)}>
                      {X_ICON}
                    </button>
                    <button
                      className="btn btn-mini icon-btn"
                      title={t('files.moreTitle')}
                      onClick={(e) => openOverflowMenu(e, entry.path)}
                    >
                      {MORE_ICON}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <UploadStatusBar store={uploadStore} />

      {overflowMenu &&
        (() => {
          const entry = sortedEntries.find((en) => en.path === overflowMenu.path);
          if (!entry) return null;
          const close = () => setOverflowMenu(null);
          return (
            <div
              className="files-overflow-menu"
              ref={overflowMenuRef}
              style={{ left: overflowMenu.x, top: overflowMenu.y }}
            >
              {!entry.isDirectory && (
                <button className="files-overflow-item" onClick={() => { setTailTarget(entry.path); close(); }}>
                  <span className="files-overflow-ic">{EYE_ICON}</span> {t('files.watchTail')}
                </button>
              )}
              <button className="files-overflow-item" onClick={() => { void copyEntryPath(entry); close(); }}>
                <span className="files-overflow-ic">{copiedPath === entry.path ? CHECK_ICON : COPY_ICON}</span> {t('files.copyPath')}
              </button>
              {!entry.isDirectory && (
                <button className="files-overflow-item" onClick={() => { openInTerminal(entry); close(); }}>
                  <span className="files-overflow-ic">{TERMINAL_ICON}</span> {t('files.openInTerminal')}
                </button>
              )}
              <button
                className="files-overflow-item"
                onClick={() => {
                  setPromptState({ title: t('files.promptRename'), value: entry.name, action: 'rename', target: entry });
                  close();
                }}
              >
                <span className="files-overflow-ic">{RENAME_ICON}</span> {t('files.promptRename')}
              </button>
              <button
                className="files-overflow-item"
                onClick={() => {
                  setPromptState({ title: t('files.promptChmod'), value: '755', action: 'chmod', target: entry });
                  close();
                }}
              >
                <span className="files-overflow-ic">{LOCK_ICON}</span> {t('files.promptChmod')}
              </button>
            </div>
          );
        })()}

      {editTarget && (
        <Modal title={t('files.editingTitle', { name: editTarget.name })} onClose={() => setEditTarget(null)} wide>
          {editLoading ? (
            <p className="muted">{t('files.fileLoading')}</p>
          ) : (
            <>
              <Suspense fallback={<p className="muted">{t('files.editorLoading')}</p>}>
                <CodeEditor
                  value={editContent}
                  fileName={editTarget.path}
                  onChange={setEditContent}
                />
              </Suspense>
              <div className="modal-actions">
                <button className="btn btn-primary" onClick={() => void saveEdit()}>{t('common.save')}</button>
                <button className="btn" onClick={() => setEditTarget(null)}>{t('common.cancel')}</button>
              </div>
            </>
          )}
        </Modal>
      )}

      {viewTarget && (
        <Modal title={t('files.viewingTitle', { name: viewTarget.name })} onClose={() => setViewTarget(null)} wide>
          {viewLoading ? (
            <p className="muted">{t('files.fileLoading')}</p>
          ) : (
            <>
              <Suspense fallback={<p className="muted">{t('files.editorLoading')}</p>}>
                <CodeEditor value={viewContent} fileName={viewTarget.path} onChange={noop} readOnly />
              </Suspense>
              <div className="modal-actions">
                <button className="btn" onClick={() => setViewTarget(null)}>{t('common.close')}</button>
              </div>
            </>
          )}
        </Modal>
      )}

      {promptState && (
        <Modal title={promptTitle} onClose={() => setPromptState(null)}>
          <label>
            {promptState.action === 'chmod' ? t('files.chmodModeLabel') : t('files.nameLabel')}
            <input
              autoFocus
              value={promptState.value}
              onChange={(e) => setPromptState({ ...promptState, value: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && void submitPrompt()}
            />
          </label>
          <div className="modal-actions">
            <button className="btn btn-primary" onClick={() => void submitPrompt()}>{t('common.ok')}</button>
            <button className="btn" onClick={() => setPromptState(null)}>{t('common.cancel')}</button>
          </div>
        </Modal>
      )}

      {tailTarget !== null && (
        <Modal title={tailTarget} onClose={() => setTailTarget(null)} wide>
          {/* Log-pin tip (docs/feature-discovery-plan.md, item 8): shown while
              nothing is pinned and the tip is alive; the first pin retires it
              (markTipSeen + the logPinTipActive flag). */}
          {pinnedPaths.length === 0 && logPinTipActive && (
            <TipBanner id="files-log-pin">{t('tips.filesLogPin')}</TipBanner>
          )}
          <LogViewer
            kind="url"
            title={tailTarget}
            buildUrl={buildTailUrl}
            visible={visible}
            logPath={tailTarget}
            serverName={profile.name}
            onAskAgent={(text) => {
              // The modal is closed: the agent panel expands beneath it, and
              // the reply is not visible while the viewer floats on top.
              setTailTarget(null);
              onAskAgent(text, 'send');
            }}
            toolbarExtra={
              <button
                className="btn btn-mini"
                onClick={() => {
                  if (!tailPinned) {
                    // Pinning retires the log-pin tip right away — the banner
                    // would otherwise linger until the modal is reopened.
                    markTipSeen('files-log-pin');
                    setLogPinTipActive(false);
                  }
                  void putLogPaths(
                    tailPinned ? pinnedPaths.filter((p) => p !== tailTarget) : [...pinnedPaths, tailTarget],
                  );
                }}
              >
                {tailPinned ? t('files.unpin') : t('files.pin')}
              </button>
            }
          />
          <div className="modal-actions">
            <button className="btn" onClick={() => setTailTarget(null)}>{t('common.close')}</button>
          </div>
        </Modal>
      )}

      {addLogOpen && (
        <Modal title={t('files.addLogTitle')} onClose={() => setAddLogOpen(false)}>
          <label>
            {t('files.absPathLabel')}
            <input
              autoFocus
              value={addLogInput}
              onChange={(e) => setAddLogInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void submitAddLog()}
              placeholder="/var/log/nginx/error.log"
            />
          </label>
          <div className="modal-actions">
            <button className="btn btn-primary" onClick={() => void submitAddLog()}>{t('common.ok')}</button>
            <button className="btn" onClick={() => setAddLogOpen(false)}>{t('common.cancel')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
