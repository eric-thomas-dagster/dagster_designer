import { useState, useEffect, useRef, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Editor from '@monaco-editor/react';
import {
  Folder,
  FolderOpen,
  Save,
  RefreshCw,
  Terminal as TerminalIcon,
  ChevronRight,
  ChevronDown,
  FileCode,
  FilePlus,
  FolderPlus,
  Trash2,
  X,
  Sparkles,
  Edit,
  Search,
  
  
} from 'lucide-react';
import { FilePreview, canPreview } from './FilePreview';
import { filesApi, projectsApi, type FileTreeNode } from '@/services/api';
import { FoldedPanel, HidePanel } from './SidePanel';
import { Terminal } from './Terminal';
import { DagsterExpertPanel } from './DagsterExpertPanel';
import { notify, confirmDialog } from './Notifications';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';
import { useUnsavedChangesStore } from '@/hooks/useUnsavedChanges';
import { useProjectStore } from '@/hooks/useProject';
import { FILES_CHANGED_EVENT, openFileImpact, type FilesChangedDetail } from '@/lib/liveRefresh';

interface AssetRefInfo {
  key: string;
  description?: string;
  group?: string;
  kind?: string;
  lastRunStatus?: string | null;
}

interface AssetRefMatch {
  name: string;
  start: number;
  end: number;
}

/** Asset names referenced from a component's `defs.yaml` -- block-style
 * `deps:` lists, inline `deps: [a, b]`, and bare `asset_key:`/`key:`
 * scalars. Position-tracked so callers can turn each match into a Monaco
 * marker/range without re-scanning the text. */
function extractYamlAssetRefs(text: string): AssetRefMatch[] {
  const refs: AssetRefMatch[] = [];

  const blockRe = /\bdeps:[ \t]*\n((?:[ \t]*-[ \t]*[^\n#]+\n?)+)/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(text))) {
    const block = m[1];
    const blockStart = m.index + m[0].indexOf(block);
    const itemRe = /-[ \t]*["']?([A-Za-z0-9_][A-Za-z0-9_\-./]*)["']?/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(block))) {
      const name = im[1];
      const localStart = im.index + im[0].lastIndexOf(name);
      refs.push({ name, start: blockStart + localStart, end: blockStart + localStart + name.length });
    }
  }

  const inlineRe = /\bdeps:[ \t]*\[([^\]]*)\]/g;
  while ((m = inlineRe.exec(text))) {
    const list = m[1];
    const listStart = m.index + m[0].indexOf(list);
    const itemRe = /["']?([A-Za-z0-9_][A-Za-z0-9_\-./]*)["']?/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(list))) {
      const name = im[1];
      const localStart = im.index + im[0].lastIndexOf(name);
      refs.push({ name, start: listStart + localStart, end: listStart + localStart + name.length });
    }
  }

  // Deliberately not bare "key:" -- far too generic a YAML field name
  // across component attributes to treat every value as an asset ref.
  const scalarRe = /\basset_key:[ \t]*["']?([A-Za-z0-9_][A-Za-z0-9_\-./]*)["']?/g;
  while ((m = scalarRe.exec(text))) {
    const name = m[1];
    const localStart = m.index + m[0].lastIndexOf(name);
    refs.push({ name, start: localStart, end: localStart + name.length });
  }

  return refs;
}

/** Asset names referenced from Python -- `deps=[...]`/`non_argument_deps=[...]`
 * on an `@asset`, including bare string entries and `AssetKey("...")`. Doesn't
 * attempt to resolve `@asset` function-parameter names (the other way
 * Dagster infers deps): a plain identifier is too ambiguous to flag as
 * "unknown" without false-positiving on `context`, `config`, resource
 * params, etc. Hover still works on those via the asset-name index below. */
function extractPythonAssetRefs(text: string): AssetRefMatch[] {
  const refs: AssetRefMatch[] = [];
  const depsRe = /\b(?:deps|non_argument_deps)\s*=\s*[\[{]([^\]}]*)[\]}]/g;
  let m: RegExpExecArray | null;
  while ((m = depsRe.exec(text))) {
    const list = m[1];
    const listStart = m.index + m[0].indexOf(list);
    const itemRe = /AssetKey\(\s*\[?["']([A-Za-z0-9_][A-Za-z0-9_\-./]*)["']\]?\s*\)|["']([A-Za-z0-9_][A-Za-z0-9_\-./]*)["']/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(list))) {
      const name = im[1] || im[2];
      if (!name) continue;
      const localStart = im.index + im[0].lastIndexOf(name);
      refs.push({ name, start: listStart + localStart, end: listStart + localStart + name.length });
    }
  }
  return refs;
}

const ASSET_REF_MARKER_OWNER = 'dagster-asset-refs';

/** Squiggle any `deps`/`asset_key` reference that doesn't resolve to a real
 * asset in this project's graph. Scoped to structured refs only (see
 * extractPythonAssetRefs) so it can't false-positive on an ordinary
 * parameter or local variable name. */
function runAssetRefDiagnostics(monacoNs: any, model: any, assetIndex: Map<string, AssetRefInfo>) {
  try {
    const language = model.getLanguageId();
    if (language !== 'python' && language !== 'yaml') {
      monacoNs.editor.setModelMarkers(model, ASSET_REF_MARKER_OWNER, []);
      return;
    }
    const text = model.getValue();
    const refs = language === 'yaml' ? extractYamlAssetRefs(text) : extractPythonAssetRefs(text);
    const markers = refs
      .filter((ref) => !assetIndex.has(ref.name))
      .map((ref) => {
        const start = model.getPositionAt(ref.start);
        const end = model.getPositionAt(ref.end);
        return {
          severity: monacoNs.MarkerSeverity.Warning,
          message: `Unknown asset "${ref.name}" — not found in this project's asset graph.`,
          startLineNumber: start.lineNumber,
          startColumn: start.column,
          endLineNumber: end.lineNumber,
          endColumn: end.column,
        };
      });
    monacoNs.editor.setModelMarkers(model, ASSET_REF_MARKER_OWNER, markers);
  } catch {
    // Best-effort diagnostics -- never let a regex/position edge case break the editor.
  }
}

interface CodeEditorProps {
  projectId: string;
  fileToOpen?: string | null;
  onFileOpened?: () => void;
}

interface OpenFile {
  path: string;
  content: string;
  isDirty: boolean;
  /** It isn't text: something to look at. */
  preview?: boolean;
  /** What the file held when it was last read or saved. */
  onDisk: string;
}

/** The files that were open in a project. The editor is taken away when another page is picked, and what was typed must not go with it. */
const keptFiles = new Map<string, { files: OpenFile[]; active: string | null }>();

export function CodeEditor({ projectId, fileToOpen, onFileOpened }: CodeEditorProps) {
  const isDark = useIsDarkMode();
  const [openFiles, setOpenFiles] = useState<OpenFile[]>(() => keptFiles.get(projectId)?.files ?? []);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(() => keptFiles.get(projectId)?.active ?? null);
  useEffect(() => { keptFiles.set(projectId, { files: openFiles, active: activeFilePath }); }, [projectId, openFiles, activeFilePath]);
  const setDirty = useUnsavedChangesStore((s) => s.setDirty);
  useEffect(() => {
    // Also what waits in a project that isn't open now: closing Designer would lose it.
    setDirty('codeEditor', openFiles.some((f) => f.isDirty) || [...keptFiles].some(([id, kept]) => id !== projectId && kept.files.some((f) => f.isDirty)));
  }, [openFiles, setDirty, projectId]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set(['/']));
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [showNewFileModal, setShowNewFileModal] = useState(false);
  const [showNewFolderModal, setShowNewFolderModal] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [hasSelection, setHasSelection] = useState(false);
  const [editorInstance, setEditorInstance] = useState<any>(null);
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiPanelPendingQuestion, setAiPanelPendingQuestion] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(256);
  const [isResizing, setIsResizing] = useState(false);
  const [fileSidebarCollapsed, setFileSidebarCollapsed] = useState(false);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string; type: 'file' | 'directory' } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState('');
  const [quickOpenIndex, setQuickOpenIndex] = useState(0);
  const queryClient = useQueryClient();
  const revalidateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const graphSyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quickOpenInputRef = useRef<HTMLInputElement | null>(null);
  const { currentProject } = useProjectStore();
  const providersRegisteredRef = useRef(false);
  const monacoRef = useRef<any>(null);

  const recentFilesKey = `code.recent.${projectId}`;

  // Every name an asset in this project could plausibly be referenced by --
  // its full key, last path segment, and the underscore/identifier form
  // Python code uses -- mapped to the metadata we already have in the
  // graph. Backs both the hover provider (any matching token, anywhere)
  // and the "unknown asset" markers (only for structured deps refs).
  const assetIndex = useMemo(() => {
    const idx = new Map<string, AssetRefInfo>();
    const nodes = currentProject?.graph?.nodes ?? [];
    for (const n of nodes) {
      if (n.node_kind !== 'asset') continue;
      const data = (n.data || {}) as any;
      const key: string | undefined = data.asset_key || n.id;
      if (!key) continue;
      const info: AssetRefInfo = {
        key,
        description: data.description,
        group: data.group_name || data.group,
        kind: data.compute_kind || data.kinds?.[0],
        lastRunStatus: data.last_run_status ?? null,
      };
      const lastSeg = key.split(/[/.]/).pop();
      const variants = new Set<string>([key, key.replace(/[/.]/g, '_')]);
      if (lastSeg) {
        variants.add(lastSeg);
        variants.add(lastSeg.replace(/-/g, '_'));
      }
      for (const v of variants) idx.set(v, info);
    }
    return idx;
  }, [currentProject?.graph?.nodes]);

  const assetIndexRef = useRef(assetIndex);
  useEffect(() => {
    assetIndexRef.current = assetIndex;
  }, [assetIndex]);

  // Re-validate the active model's asset-dep references whenever the asset
  // index changes (project graph reloaded/regenerated) -- not just when the
  // user types. The hover provider always reads assetIndexRef live, so it
  // doesn't need this; markers are computed eagerly and cached on the
  // model, so they do.
  useEffect(() => {
    const editor = editorInstance;
    const monacoNs = monacoRef.current;
    if (!editor || !monacoNs) return;
    const model = editor.getModel();
    if (model) runAssetRefDiagnostics(monacoNs, model, assetIndex);
  }, [assetIndex, editorInstance]);

  // Load recent files from localStorage on mount / project change.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(recentFilesKey);
      setRecentFiles(raw ? JSON.parse(raw) : []);
    } catch {
      setRecentFiles([]);
    }
  }, [recentFilesKey]);

  const pushRecentFile = (filePath: string) => {
    setRecentFiles((prev) => {
      const next = [filePath, ...prev.filter((p) => p !== filePath)].slice(0, 10);
      try {
        localStorage.setItem(recentFilesKey, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Cmd/Ctrl+P → open quick file picker
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'p') {
        // Don't hijack browser Print in editable inputs unless we're in Code tab focus.
        e.preventDefault();
        setQuickOpenOpen(true);
        setQuickOpenQuery('');
        setQuickOpenIndex(0);
        setTimeout(() => quickOpenInputRef.current?.focus(), 0);
      } else if (e.key === 'Escape' && quickOpenOpen) {
        setQuickOpenOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [quickOpenOpen]);

  // Fetch file tree
  const { data: fileTree, refetch: refetchFileTree } = useQuery({
    queryKey: ['files', projectId],
    queryFn: () => filesApi.list(projectId),
  });

  // Flatten the file tree into a list of file paths (for Cmd+P + recent-files list).
  const flatFiles = useMemo(() => {
    const out: string[] = [];
    const walk = (nodes: FileTreeNode[] | undefined) => {
      if (!nodes || !Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (n.type === 'file') out.push(n.path);
        if (n.children) walk(n.children);
      }
    };
    // Backend returns { tree: { children: [...] } }. Handle both a bare array
    // and the wrapped-tree shape.
    const root: any = fileTree;
    const roots =
      Array.isArray(root) ? root :
      Array.isArray(root?.tree) ? root.tree :
      root?.tree?.children ? root.tree.children :
      Array.isArray(root?.items) ? root.items :
      Array.isArray(root?.files) ? root.files :
      [];
    walk(roots);
    return out;
  }, [fileTree]);

  const quickOpenResults = useMemo(() => {
    const q = quickOpenQuery.toLowerCase().trim();
    if (!q) return recentFiles.filter((p) => flatFiles.includes(p)).slice(0, 20);
    return flatFiles
      .filter((p) => p.toLowerCase().includes(q))
      .slice(0, 50);
  }, [quickOpenQuery, flatFiles, recentFiles]);

  // Read file mutation
  const readFileMutation = useMutation({
    mutationFn: ({ projectId, filePath }: { projectId: string; filePath: string }) =>
      filesApi.read(projectId, filePath),
    onError: (error: any) => {
      notify.error(`Failed to open file: ${error?.response?.data?.detail || error?.message || 'Unknown error'}`);
    },
    onSuccess: (data, variables) => {
      const preview = !!data.is_binary && canPreview(variables.filePath);
      if (data.is_binary && !preview) {
        notify.info('This file isn’t text, so it can’t be shown here. Open it in the program it was made with.');
        return;
      }

      // Check if file is already open
      const existingFile = openFiles.find((f) => f.path === variables.filePath);
      if (existingFile) {
        setActiveFilePath(variables.filePath);
        pushRecentFile(variables.filePath);
        return;
      }

      // Add to open files
      setOpenFiles((prev) => [
        ...prev,
        {
          path: variables.filePath,
          content: data.content || '',
          isDirty: false,
          preview,
          onDisk: data.content || '',
        },
      ]);
      setActiveFilePath(variables.filePath);
      pushRecentFile(variables.filePath);
    },
  });

  // Live refresh: files changed outside Designer (see LiveRefreshHost). Open files without unsaved edits reload quietly; ones
  // with unsaved edits keep them, with a warning that saving overwrites the disk's newer version.
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;
  const warnedConflicts = useRef(new Set<string>());
  // Files that were open before another page was picked may have changed since.
  useEffect(() => {
    for (const { path, preview } of openFilesRef.current) {
      if (preview) continue;
      filesApi.read(projectId, path).then((data) => {
        const now = data.content || '';
        const file = openFilesRef.current.find((f) => f.path === path);
        if (!file || data.is_binary || now === file.onDisk) return;
        if (!file.isDirty) setOpenFiles((prev) => prev.map((f) => (f.path === path && !f.isDirty ? { ...f, content: now, onDisk: now } : f)));
        else if (!warnedConflicts.current.has(path)) {
          warnedConflicts.current.add(path);
          notify.warning(`${path} changed on disk while you have unsaved edits here. Saving will overwrite the newer version on disk.`, 10_000);
        }
      }).catch(() => { /* moved or deleted since: saving creates it again */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the editor comes back
  }, [projectId]);
  useEffect(() => {
    const onChanged = (event: Event) => {
      const { projectId: changedProject, changes } = (event as CustomEvent<FilesChangedDetail>).detail;
      if (changedProject !== projectId) return;
      queryClient.invalidateQueries({ queryKey: ['files', projectId] });
      const { reload, conflicts, deleted } = openFileImpact(openFilesRef.current, changes);
      void queryClient.invalidateQueries({ queryKey: ['file-preview', projectId] });
      for (const path of reload) {
        filesApi
          .read(projectId, path)
          .then((data) => {
            if (data.is_binary) return;
            setOpenFiles((prev) => prev.map((f) => (f.path === path && !f.isDirty ? { ...f, content: data.content || '', onDisk: data.content || '' } : f)));
          })
          .catch(() => {});
      }
      for (const path of conflicts) {
        if (warnedConflicts.current.has(path)) continue;
        warnedConflicts.current.add(path);
        notify.warning(`${path} changed on disk while you have unsaved edits here. Saving will overwrite the newer version on disk.`, 10_000);
      }
      for (const path of deleted) {
        notify.warning(`${path} was deleted outside Designer. It's still open here; saving would create it again.`, 8000);
      }
    };
    window.addEventListener(FILES_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(FILES_CHANGED_EVENT, onChanged);
  }, [projectId, queryClient]);

  // Write file mutation
  const writeFileMutation = useMutation({
    mutationFn: ({
      projectId,
      filePath,
      content,
    }: {
      projectId: string;
      filePath: string;
      content: string;
    }) => filesApi.write(projectId, filePath, content),
    onError: (error, variables) => notify.problem(error, { title: `Could not save ${variables.filePath.split('/').pop()}` }),
    onSuccess: (_, variables) => {
      // Mark file as clean
      warnedConflicts.current.delete(variables.filePath);
      setOpenFiles((prev) =>
        // Typed on while it was being saved: that part isn't saved yet.
        prev.map((f) => (f.path === variables.filePath ? { ...f, isDirty: f.content !== variables.content, onDisk: variables.content } : f))
      );
      refetchFileTree();
      // The project's validation status is polled once a minute, so a freshly
      // saved edit (say, a bad value) wouldn't surface -- or clear -- the
      // validation banner for up to a minute. Re-check shortly after saving
      // (debounced, so a burst of saves is one re-check). The backend drops its
      // cached validation when the file is written.
      if (!/^(data|\.venv|venv|logs)\//.test(variables.filePath)) {
        if (revalidateTimer.current) clearTimeout(revalidateTimer.current);
        revalidateTimer.current = setTimeout(() => {
          queryClient.invalidateQueries({ queryKey: ['validation-status', variables.projectId] });
        }, 1200);
      }
      // The re-check above only refreshes the validation banner. A saved change to a component/dbt file can
      // also add, remove or rewire assets, so refresh the asset graph too -- later and debounced, since
      // discovery re-loads the whole project. Skipped for very large projects, where one reload is costly.
      if (/(^|\/)defs\//.test(variables.filePath) || /\.(sql|ya?ml)$/.test(variables.filePath)) {
        if (!/^(data|\.venv|venv|logs|target)\//.test(variables.filePath)) {
          if (graphSyncTimer.current) clearTimeout(graphSyncTimer.current);
          graphSyncTimer.current = setTimeout(async () => {
            const proj = useProjectStore.getState().currentProject;
            if (!proj || proj.id !== variables.projectId || (proj as any).is_dagster_plus) return;
            if (proj.graph.nodes.length > 2000) return;
            try {
              await projectsApi.regenerateAssets(proj.id, false);
              await useProjectStore.getState().loadProject(proj.id, { silent: true });
            } catch {
              // best effort: the next explicit refresh will pick the change up
            }
          }, 4000);
        }
      }
    },
  });

  // Handle external file open requests
  useEffect(() => {
    if (fileToOpen && projectId) {
      // Parse file path and line number if present (e.g., "path/file.yml:4")
      const [filePath, lineNumberStr] = fileToOpen.split(':');
      const lineNumber = lineNumberStr ? parseInt(lineNumberStr, 10) : undefined;

      readFileMutation.mutate(
        { projectId, filePath },
        {
          onSuccess: () => {
            // After file is loaded, scroll to line number if specified
            if (lineNumber && editorInstance) {
              setTimeout(() => {
                editorInstance.revealLineInCenter(lineNumber);
                editorInstance.setPosition({ lineNumber, column: 1 });
              }, 100);
            }
          }
        }
      );
      onFileOpened?.();
    }
  }, [fileToOpen, projectId, editorInstance]);


  // Create file mutation
  const createFileMutation = useMutation({
    mutationFn: ({ projectId, filePath, content }: { projectId: string; filePath: string; content: string }) =>
      filesApi.write(projectId, filePath, content),
    onSuccess: () => {
      refetchFileTree();
      setShowNewFileModal(false);
      setNewFileName('');
    },
    onError: (error) => notify.problem(error, { title: 'Could not create the file' }),
  });

  // Create folder mutation
  const createFolderMutation = useMutation({
    mutationFn: ({ projectId, dirPath }: { projectId: string; dirPath: string }) =>
      filesApi.createDirectory(projectId, dirPath),
    onSuccess: () => {
      refetchFileTree();
      setShowNewFolderModal(false);
      setNewFolderName('');
    },
    onError: (error) => notify.problem(error, { title: 'Could not create the folder' }),
  });

  // Delete file mutation
  const deleteFileMutation = useMutation({
    mutationFn: ({ projectId, filePath }: { projectId: string; filePath: string }) =>
      filesApi.delete(projectId, filePath),
    onError: (error) => notify.problem(error, { title: 'Could not delete the file' }),
    onSuccess: (_, variables) => {
      // Close the file if it's open
      handleCloseFile(variables.filePath);
      refetchFileTree();
    },
  });

  // Delete directory mutation
  const deleteDirectoryMutation = useMutation({
    mutationFn: ({ projectId, dirPath }: { projectId: string; dirPath: string }) =>
      filesApi.deleteDirectory(projectId, dirPath),
    onError: (error) => notify.problem(error, { title: 'Could not delete the folder' }),
    onSuccess: (_, variables) => {
      // Close any files in that directory
      const dirPrefix = variables.dirPath + '/';
      openFiles.forEach(file => {
        if (file.path.startsWith(dirPrefix) || file.path === variables.dirPath) {
          handleCloseFile(file.path);
        }
      });
      refetchFileTree();
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ projectId, oldPath, newPath }: { projectId: string; oldPath: string; newPath: string }) =>
      filesApi.rename(projectId, oldPath, newPath),
    onSuccess: (_data, variables) => {
      // Update open files if the renamed file was open
      setOpenFiles((prev) =>
        prev.map((f) => {
          if (f.path === variables.oldPath) {
            return { ...f, path: variables.newPath };
          }
          // Also update files that are in renamed directory
          if (f.path.startsWith(variables.oldPath + '/')) {
            const relativePath = f.path.substring(variables.oldPath.length + 1);
            return { ...f, path: `${variables.newPath}/${relativePath}` };
          }
          return f;
        })
      );

      // Update active file path if it was renamed
      if (activeFilePath === variables.oldPath) {
        setActiveFilePath(variables.newPath);
      } else if (activeFilePath && activeFilePath.startsWith(variables.oldPath + '/')) {
        const relativePath = activeFilePath.substring(variables.oldPath.length + 1);
        setActiveFilePath(`${variables.newPath}/${relativePath}`);
      }

      refetchFileTree();
      setRenamingPath(null);
      setRenameValue('');
    },
    onError: (error: any) => {
      notify.error(`Failed to rename: ${error.response?.data?.detail || error.message}`);
      setRenamingPath(null);
      setRenameValue('');
    },
  });

  const activeFile = openFiles.find((f) => f.path === activeFilePath);

  const handleFileClick = (filePath: string) => {
    readFileMutation.mutate({ projectId, filePath });
  };

  const handleDirToggle = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  };

  const handleEditorChange = (value: string | undefined) => {
    if (!activeFilePath || value === undefined) return;

    setOpenFiles((prev) =>
      prev.map((f) => (f.path === activeFilePath ? { ...f, content: value, isDirty: true } : f))
    );
  };

  const handleSaveFile = () => {
    if (!activeFile) return;

    writeFileMutation.mutate({
      projectId,
      filePath: activeFile.path,
      content: activeFile.content,
    });
  };

  const handleCloseFile = async (filePath: string) => {
    const file = openFiles.find((f) => f.path === filePath);
    if (file?.isDirty) {
      const proceed = await confirmDialog(
        `"${filePath.split('/').pop()}" has unsaved changes. Discard them?`,
        { title: 'Discard unsaved changes?', destructive: true }
      );
      if (!proceed) return;
    }
    setOpenFiles((prev) => prev.filter((f) => f.path !== filePath));
    if (activeFilePath === filePath) {
      const remainingFiles = openFiles.filter((f) => f.path !== filePath);
      setActiveFilePath(remainingFiles.length > 0 ? remainingFiles[0].path : null);
    }
  };

  const handleCreateFile = () => {
    if (!newFileName.trim()) return;

    createFileMutation.mutate({
      projectId,
      filePath: newFileName,
      content: '',
    });
  };

  const handleCreateFolder = () => {
    if (!newFolderName.trim()) return;

    createFolderMutation.mutate({
      projectId,
      dirPath: newFolderName,
    });
  };

  const handleDeleteFile = async (filePath: string) => {
    const fileName = filePath.split('/').pop();
    if (!(await confirmDialog(`Are you sure you want to delete "${fileName}"?`, { title: 'Delete file', destructive: true }))) {
      return;
    }

    deleteFileMutation.mutate({
      projectId,
      filePath,
    });
  };

  const handleDeleteDirectory = async (dirPath: string) => {
    const dirName = dirPath.split('/').pop();
    if (!(await confirmDialog(`Are you sure you want to delete the folder "${dirName}" and ALL its contents? This cannot be undone.`, { title: 'Delete folder', destructive: true }))) {
      return;
    }

    deleteDirectoryMutation.mutate({
      projectId,
      dirPath,
    });
  };

  const handleStartRename = (path: string) => {
    const fileName = path.split('/').pop() || '';
    setRenamingPath(path);
    setRenameValue(fileName);
    setContextMenu(null);
  };

  const handleRenameSubmit = (oldPath: string) => {
    if (!renameValue.trim() || renameValue === oldPath.split('/').pop()) {
      setRenamingPath(null);
      setRenameValue('');
      return;
    }

    // Calculate new path (replace only the file/folder name, keep the directory path)
    const pathParts = oldPath.split('/');
    pathParts[pathParts.length - 1] = renameValue.trim();
    const newPath = pathParts.join('/');

    renameMutation.mutate({
      projectId,
      oldPath,
      newPath,
    });
  };

  const handleRenameCancel = () => {
    setRenamingPath(null);
    setRenameValue('');
  };

  const handleContextMenu = (e: React.MouseEvent, path: string, type: 'file' | 'directory') => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, path, type });
  };

  const handleAskDagsterAI = () => {
    if (!editorInstance || !activeFile) return;

    const selection = editorInstance.getSelection();
    if (!selection) return;

    const selectedText = editorInstance.getModel()?.getValueInRange(selection);
    if (!selectedText || selectedText.trim() === '') {
      notify.info('Please select some code first');
      return;
    }

    // Get file extension for context
    const fileExt = activeFile.path.split('.').pop() || 'code';

    // Format a concise prompt - just send the code with minimal context
    const prompt = `Explain this code:\n\`\`\`${fileExt}\n${selectedText}\n\`\`\``;

    // Open the AI panel and hand it the question directly — DagsterExpertPanel
    // is a real React component we own now (not a third-party widget reached
    // into via shadow-DOM polling + a private handleSubmit API), so this is
    // just a prop instead of a retry loop against the DOM.
    setAiPanelOpen(true);
    setAiPanelPendingQuestion(prompt);
  };

  // Resize handlers for sidebar
  const handleMouseDown = (e: React.MouseEvent) => {
    setIsResizing(true);
    e.preventDefault();
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isResizing) {
        const newWidth = e.clientX;
        if (newWidth >= 200 && newWidth <= 600) {
          setSidebarWidth(newWidth);
        }
      }
    };

    const handleMouseUp = () => {
      setIsResizing(false);
    };

    if (isResizing) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isResizing]);

  // Close context menu when clicking elsewhere
  useEffect(() => {
    const handleClick = () => setContextMenu(null);
    if (contextMenu) {
      document.addEventListener('click', handleClick);
      return () => document.removeEventListener('click', handleClick);
    }
  }, [contextMenu]);

  // Handle F2 keyboard shortcut for renaming (when file tree has focus)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2' && activeFilePath && !renamingPath) {
        e.preventDefault();
        handleStartRename(activeFilePath);
      } else if (e.key === 'Escape' && renamingPath) {
        e.preventDefault();
        handleRenameCancel();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [activeFilePath, renamingPath]);

  // Auto-expand directories when searching
  useEffect(() => {
    if (!fileTree || !searchQuery.trim()) return;

    const collectAllPaths = (nodes: FileTreeNode[], parentPath: string = ''): string[] => {
      const paths: string[] = [];
      nodes.forEach(node => {
        const fullPath = parentPath ? `${parentPath}/${node.name}` : node.name;
        if (node.type === 'directory') {
          paths.push(fullPath);
          if (node.children) {
            paths.push(...collectAllPaths(node.children, fullPath));
          }
        }
      });
      return paths;
    };

    // Expand all directories when searching
    const allPaths = collectAllPaths(fileTree.tree.children);
    setExpandedDirs(new Set(allPaths));
  }, [searchQuery, fileTree]);

  // Filter file tree based on search query
  const filterFileTree = (nodes: FileTreeNode[]): FileTreeNode[] => {
    if (!searchQuery.trim()) return nodes;

    const query = searchQuery.toLowerCase();

    return nodes.reduce<FileTreeNode[]>((acc, node) => {
      if (node.type === 'directory') {
        // Recursively filter children
        const filteredChildren = node.children ? filterFileTree(node.children) : [];

        // Include directory if name matches or if it has matching children
        if (node.name.toLowerCase().includes(query) || filteredChildren.length > 0) {
          acc.push({
            ...node,
            children: filteredChildren
          });
        }
      } else {
        // Include file if name matches
        if (node.name.toLowerCase().includes(query)) {
          acc.push(node);
        }
      }
      return acc;
    }, []);
  };

  const renderFileTree = (nodes: FileTreeNode[], parentPath: string = '') => {
    return nodes.map((node) => {
      const fullPath = parentPath ? `${parentPath}/${node.name}` : node.name;
      const isExpanded = expandedDirs.has(fullPath);

      if (node.type === 'directory') {
        const isRenaming = renamingPath === fullPath;

        return (
          <div key={fullPath} className="select-none">
            <div
              className="flex items-center justify-between group px-2 py-1 hover:bg-gray-100"
              onContextMenu={(e) => handleContextMenu(e, fullPath, 'directory')}
            >
              <div
                className="flex items-center space-x-1 flex-1 min-w-0 cursor-pointer"
                onClick={() => !isRenaming && handleDirToggle(fullPath)}
              >
                {isExpanded ? (
                  <ChevronDown className="w-3 h-3 text-gray-500 flex-shrink-0" />
                ) : (
                  <ChevronRight className="w-3 h-3 text-gray-500 flex-shrink-0" />
                )}
                {isExpanded ? (
                  <FolderOpen className="w-4 h-4 text-blue-500 flex-shrink-0" />
                ) : (
                  <Folder className="w-4 h-4 text-blue-500 flex-shrink-0" />
                )}
                {isRenaming ? (
                  <input
                    type="text"
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={() => handleRenameSubmit(fullPath)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        handleRenameSubmit(fullPath);
                      } else if (e.key === 'Escape') {
                        handleRenameCancel();
                      }
                    }}
                    autoFocus
                    className="text-sm text-gray-700 px-1 py-0 border border-blue-500 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                    onClick={(e) => e.stopPropagation()}
                  />
                ) : (
                  <span className="text-sm text-gray-700 truncate">{node.name}</span>
                )}
              </div>
              <div className="flex items-center space-x-1">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleStartRename(fullPath);
                  }}
                  className="flex-shrink-0 p-1 hover:bg-blue-100 rounded opacity-60 hover:opacity-100 transition-opacity"
                  title="Rename folder"
                >
                  <Edit className="w-3 h-3 text-blue-600" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteDirectory(fullPath);
                  }}
                  className="flex-shrink-0 p-1 hover:bg-red-100 rounded opacity-60 hover:opacity-100 transition-opacity"
                  title="Delete folder and all contents"
                >
                  <Trash2 className="w-3 h-3 text-red-600" />
                </button>
              </div>
            </div>
            {isExpanded && node.children && (
              <div className="ml-4">{renderFileTree(node.children, fullPath)}</div>
            )}
          </div>
        );
      }

      const isRenaming = renamingPath === node.path;

      return (
        <div
          key={fullPath}
          className={`flex items-center justify-between group px-2 py-1 ml-4 hover:bg-gray-100 ${
            activeFilePath === node.path ? 'bg-blue-50' : ''
          }`}
          onContextMenu={(e) => handleContextMenu(e, node.path, 'file')}
        >
          <div className="flex items-center space-x-1 flex-1 min-w-0 cursor-pointer" onClick={() => !isRenaming && handleFileClick(node.path)}>
            <FileCode className="w-4 h-4 text-gray-400 flex-shrink-0" />
            {isRenaming ? (
              <input
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={() => handleRenameSubmit(node.path)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleRenameSubmit(node.path);
                  } else if (e.key === 'Escape') {
                    handleRenameCancel();
                  }
                }}
                autoFocus
                className="text-sm text-gray-700 px-1 py-0 border border-blue-500 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <span className="text-sm text-gray-700 truncate">{node.name}</span>
            )}
          </div>
          <div className="flex items-center space-x-1">
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleStartRename(node.path);
              }}
              className="flex-shrink-0 p-1 hover:bg-blue-100 rounded opacity-60 hover:opacity-100 transition-opacity"
              title="Rename file"
            >
              <Edit className="w-3 h-3 text-blue-600" />
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleDeleteFile(node.path);
              }}
              className="flex-shrink-0 p-1 hover:bg-red-100 rounded opacity-60 hover:opacity-100 transition-opacity"
              title="Delete file"
            >
              <Trash2 className="w-3 h-3 text-red-600" />
            </button>
          </div>
        </div>
      );
    });
  };

  const getLanguageFromPath = (path: string): string => {
    const ext = path.split('.').pop()?.toLowerCase();
    const languageMap: Record<string, string> = {
      py: 'python',
      js: 'javascript',
      ts: 'typescript',
      tsx: 'typescript',
      jsx: 'javascript',
      json: 'json',
      yaml: 'yaml',
      yml: 'yaml',
      md: 'markdown',
      sql: 'sql',
      sh: 'shell',
      bash: 'shell',
      html: 'html',
      css: 'css',
      txt: 'plaintext',
    };
    return languageMap[ext || ''] || 'plaintext';
  };

  return (
    <div className="flex h-full bg-white relative">
      {/* File Browser - Left Sidebar */}
      {fileSidebarCollapsed ? (
        <FoldedPanel name="Files" onClick={() => setFileSidebarCollapsed(false)} />
      ) : (
      <div
        className="border-r border-gray-200 flex flex-col shrink-0 relative"
        style={{ width: `${sidebarWidth}px`, minWidth: '200px', maxWidth: '600px' }}
      >
        <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-900">Files</h3>
          <div className="flex items-center space-x-1">
            <button
              onClick={() => setShowNewFileModal(true)}
              className="p-1 hover:bg-gray-200 rounded"
              title="New file"
            >
              <FilePlus className="w-4 h-4 text-gray-600" />
            </button>
            <button
              onClick={() => setShowNewFolderModal(true)}
              className="p-1 hover:bg-gray-200 rounded"
              title="New folder"
            >
              <FolderPlus className="w-4 h-4 text-gray-600" />
            </button>
            <button
              onClick={() => refetchFileTree()}
              className="p-1 hover:bg-gray-200 rounded"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-gray-600" />
            </button>
            <HidePanel onClick={() => setFileSidebarCollapsed(true)} />
          </div>
        </div>

        {/* Search Input */}
        <div className="px-2 py-2 border-b border-gray-200">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 transform -translate-y-1/2 w-4 h-4 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search files..."
              className="w-full pl-8 pr-3 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-600"
                title="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {fileTree && renderFileTree(filterFileTree(fileTree.tree.children))}
        </div>

        {/* Resize Handle */}
        <div
          className={`absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-blue-400 transition-colors ${
            isResizing ? 'bg-blue-500' : ''
          }`}
          onMouseDown={handleMouseDown}
          title="Drag to resize"
        />
      </div>
      )}

      {/* Editor Area - Center */}
      <div className={`flex flex-col ${aiPanelOpen ? 'flex-1 min-w-0' : 'flex-1'}`}>
        {/* Open Files Tabs */}
        {openFiles.length > 0 && (
          <div className="flex items-center space-x-1 px-2 py-1 border-b border-gray-200 bg-gray-50 overflow-x-auto">
            {openFiles.map((file) => (
              <div
                key={file.path}
                className={`flex items-center space-x-2 px-3 py-1.5 rounded-t cursor-pointer ${
                  activeFilePath === file.path
                    ? 'bg-white border-t border-x border-gray-200'
                    : 'bg-gray-100 hover:bg-gray-200'
                }`}
                onClick={() => setActiveFilePath(file.path)}
              >
                <span className="text-xs text-gray-700">
                  {file.path.split('/').pop()}
                  {file.isDirty && '*'}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCloseFile(file.path);
                  }}
                  className="hover:text-gray-900"
                >
                  <span className="text-xs">×</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Editor Controls */}
        {activeFile && (
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50">
            {/* Breadcrumbs */}
            <div className="flex items-center space-x-2 flex-1 min-w-0">
              <FileCode className="w-4 h-4 text-gray-500 flex-shrink-0" />
              <div className="flex items-center space-x-1 overflow-x-auto">
                {activeFile.path.split('/').map((part, index, arr) => (
                  <div key={index} className="flex items-center space-x-1">
                    <span className={`text-sm ${index === arr.length - 1 ? 'text-gray-900 font-medium' : 'text-gray-500'}`}>
                      {part}
                    </span>
                    {index < arr.length - 1 && (
                      <ChevronRight className="w-3 h-3 text-gray-400 flex-shrink-0" />
                    )}
                  </div>
                ))}
                {activeFile.isDirty && (
                  <span className="text-sm text-gray-500 ml-1">•</span>
                )}
              </div>
            </div>
            <div className="flex items-center space-x-2">
              {!activeFile.preview && <button
                onClick={handleSaveFile}
                disabled={!activeFile.isDirty || writeFileMutation.isPending}
                className="flex items-center space-x-2 px-4 py-2 text-sm bg-blue-600 text-white rounded-md disabled:opacity-50 disabled:cursor-not-allowed hover:bg-blue-700"
              >
                <Save className="w-4 h-4" />
                <span>Save</span>
              </button>}
              <button
                onClick={() => {
                  if (hasSelection) {
                    handleAskDagsterAI();
                  } else {
                    setAiPanelOpen(!aiPanelOpen);
                  }
                }}
                className={`flex items-center space-x-2 px-4 py-2 text-sm border rounded-md ${
                  aiPanelOpen
                    ? 'border-purple-500 bg-purple-100 text-purple-700'
                    : 'border-purple-300 bg-purple-50 text-purple-700 hover:bg-purple-100'
                }`}
                title={
                  hasSelection
                    ? "Ask Dagster AI about selected code"
                    : aiPanelOpen
                    ? "Close AI panel"
                    : "Open AI panel"
                }
              >
                <Sparkles className="w-4 h-4" />
                <span>{aiPanelOpen ? 'Dagster AI' : 'Ask Dagster AI'}</span>
              </button>
              <button
                onClick={() => setTerminalOpen(!terminalOpen)}
                className="flex items-center space-x-2 px-4 py-2 text-sm border border-gray-300 rounded-md hover:bg-gray-100"
              >
                <TerminalIcon className="w-4 h-4" />
                <span>Terminal</span>
              </button>
            </div>
          </div>
        )}

        {/* Monaco Editor */}
        <div className={terminalOpen ? 'flex-1 min-h-0' : 'flex-1'}>
          {activeFile?.preview ? <FilePreview projectId={projectId} path={activeFile.path} /> : activeFile ? (
            <Editor
              height="100%"
              language={getLanguageFromPath(activeFile.path)}
              value={activeFile.content}
              onChange={handleEditorChange}
              onMount={(editor, monacoNs) => {
                // Store editor instance
                setEditorInstance(editor);
                monacoRef.current = monacoNs;

                // Track selection changes to enable/disable the AI button
                editor.onDidChangeCursorSelection(() => {
                  const selection = editor.getSelection();
                  if (selection) {
                    const selectedText = editor.getModel()?.getValueInRange(selection);
                    setHasSelection(!!selectedText && selectedText.trim() !== '');
                  } else {
                    setHasSelection(false);
                  }
                });

                // Asset-aware hover + "unknown asset" squiggles -- the one
                // thing Monaco can do here that a generic VS Code Python
                // extension can't, since it's keyed off this project's own
                // live asset graph rather than Python/YAML language
                // semantics. Providers are registered once per `monaco`
                // instance (not per file); re-registering on every mount
                // would stack duplicate hovers.
                if (!providersRegisteredRef.current) {
                  providersRegisteredRef.current = true;
                  monacoNs.languages.registerHoverProvider(['python', 'yaml'], {
                    provideHover(model: any, position: any) {
                      const word = model.getWordAtPosition(position);
                      if (!word) return null;
                      const info = assetIndexRef.current.get(word.word);
                      if (!info) return null;
                      const lines = [`**Asset:** \`${info.key}\``];
                      const facts: string[] = [];
                      if (info.group) facts.push(`group: ${info.group}`);
                      if (info.kind) facts.push(`kind: ${info.kind}`);
                      if (info.lastRunStatus) facts.push(`last run: ${info.lastRunStatus}`);
                      if (facts.length) lines.push(facts.join(' · '));
                      if (info.description) lines.push('', info.description);
                      return {
                        range: new monacoNs.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
                        contents: [{ value: lines.join('\n\n') }],
                      };
                    },
                  });
                }

                const runDiagnostics = () => {
                  const model = editor.getModel();
                  if (model) runAssetRefDiagnostics(monacoNs, model, assetIndexRef.current);
                };
                runDiagnostics();
                editor.onDidChangeModelContent(runDiagnostics);
              }}
              theme={isDark ? 'vs-dark' : 'vs-light'}
              options={{
                minimap: { enabled: true },
                fontSize: 14,
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                automaticLayout: true,
                tabSize: 2,
                insertSpaces: true,
              }}
            />
          ) : (
            <div className="flex items-center justify-center h-full text-gray-500">
              <div className="w-full max-w-md">
                <div className="text-center mb-6">
                  <FileCode className="w-12 h-12 mx-auto mb-2 text-gray-400" />
                  <p className="text-sm">Select a file, or press <kbd className="mx-1 px-1.5 py-0.5 text-xs bg-white border border-gray-300 rounded">⌘P</kbd> to search files</p>
                </div>

                {/* Quick actions */}
                <div className="flex items-center gap-2 mb-4">
                  <button
                    onClick={() => setShowNewFileModal(true)}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-sm text-primary bg-white border border-primary/30 rounded-md hover:bg-primary/5"
                  >
                    <FilePlus className="w-4 h-4" />
                    New file
                  </button>
                  <button
                    onClick={() => setShowNewFolderModal(true)}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
                  >
                    <FolderPlus className="w-4 h-4" />
                    New folder
                  </button>
                  <button
                    onClick={() => {
                      setQuickOpenOpen(true);
                      setQuickOpenQuery('');
                      setQuickOpenIndex(0);
                      setTimeout(() => quickOpenInputRef.current?.focus(), 0);
                    }}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
                    title="Search files (⌘P)"
                  >
                    <Search className="w-4 h-4" />
                    Search…
                  </button>
                </div>

                {recentFiles.length > 0 && (() => {
                  const validRecents = recentFiles.filter((p) => flatFiles.includes(p)).slice(0, 8);
                  if (!validRecents.length) return null;
                  return (
                    <div className="bg-white border border-gray-200 rounded-lg p-4 shadow-sm">
                      <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Recent files</div>
                      <ul className="space-y-1">
                        {validRecents.map((path) => (
                          <li key={path}>
                            <button
                              onClick={() => handleFileClick(path)}
                              className="w-full text-left px-2 py-1.5 rounded hover:bg-gray-50 text-sm truncate flex items-center gap-2"
                              title={path}
                            >
                              <FileCode className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                              <span className="truncate">{path}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
        </div>

        {/* Terminal */}
        {terminalOpen && (
          <div className="border-t border-border flex flex-col flex-shrink-0" style={{ height: '40vh', minHeight: '300px', maxHeight: '50vh' }}>
            <div className="flex items-center space-x-2 px-4 py-2 bg-[#121926] border-b border-[#4B5565]">
              <TerminalIcon className="w-4 h-4 text-[#4F43DD]" />
              <span className="text-xs font-semibold text-[#F7F7FF]">Terminal</span>
            </div>
            <div className="flex-1 min-h-0">
              <Terminal projectId={projectId} />
            </div>
          </div>
        )}
      </div>

      {/* New File Modal */}
      {showNewFileModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-96 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-900">Create New File</h3>
              <button
                onClick={() => {
                  setShowNewFileModal(false);
                  setNewFileName('');
                }}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                File Path
              </label>
              <input
                type="text"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleCreateFile();
                  }
                }}
                placeholder="e.g., assets/my_asset.py or utils/helper.py"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                autoFocus
              />
              <p className="mt-1 text-xs text-gray-500">
                Include the full path relative to project root
              </p>
            </div>
            <div className="flex justify-end space-x-2">
              <button
                onClick={() => {
                  setShowNewFileModal(false);
                  setNewFileName('');
                }}
                className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateFile}
                disabled={!newFileName.trim() || createFileMutation.isPending}
                className="px-4 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {createFileMutation.isPending ? 'Creating...' : 'Create File'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Folder Modal */}
      {showNewFolderModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-96 shadow-xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-900">Create New Folder</h3>
              <button
                onClick={() => {
                  setShowNewFolderModal(false);
                  setNewFolderName('');
                }}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Folder Path
              </label>
              <input
                type="text"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    handleCreateFolder();
                  }
                }}
                placeholder="e.g., utils or data/raw"
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                autoFocus
              />
              <p className="mt-1 text-xs text-gray-500">
                Include the full path relative to project root
              </p>
            </div>
            <div className="flex justify-end space-x-2">
              <button
                onClick={() => {
                  setShowNewFolderModal(false);
                  setNewFolderName('');
                }}
                className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-md"
              >
                Cancel
              </button>
              <button
                onClick={handleCreateFolder}
                disabled={!newFolderName.trim() || createFolderMutation.isPending}
                className="px-4 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {createFolderMutation.isPending ? 'Creating...' : 'Create Folder'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dagster AI Panel - Right Sidebar */}
      {aiPanelOpen && (
        <div
          id="dagster-ai-panel"
          className="border-l border-gray-200 flex flex-col bg-white shrink-0"
          style={{
            width: '400px',
            minWidth: '400px',
            maxWidth: '400px',
            height: '100%',
            flexShrink: 0,
            flexGrow: 0,
            flexBasis: '400px'
          }}
        >
          <DagsterExpertPanel
            onClose={() => setAiPanelOpen(false)}
            pendingQuestion={aiPanelPendingQuestion}
            onPendingQuestionConsumed={() => setAiPanelPendingQuestion(null)}
          />
        </div>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <div
          className="fixed bg-white border border-gray-300 rounded-md shadow-lg py-1 z-50"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => handleStartRename(contextMenu.path)}
            className="w-full px-4 py-2 text-sm text-left hover:bg-gray-100 flex items-center space-x-2"
          >
            <Edit className="w-4 h-4" />
            <span>Rename</span>
          </button>
          <button
            onClick={() => {
              setContextMenu(null);
              if (contextMenu.type === 'file') {
                handleDeleteFile(contextMenu.path);
              } else {
                handleDeleteDirectory(contextMenu.path);
              }
            }}
            className="w-full px-4 py-2 text-sm text-left hover:bg-gray-100 flex items-center space-x-2 text-red-600"
          >
            <Trash2 className="w-4 h-4" />
            <span>Delete</span>
          </button>
        </div>
      )}

      {/* Quick Open modal (⌘P) */}
      {quickOpenOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-24 bg-black/40"
          onClick={() => setQuickOpenOpen(false)}
        >
          <div
            className="w-full max-w-xl bg-white rounded-lg shadow-2xl border border-gray-200 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-200">
              <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
              <input
                ref={quickOpenInputRef}
                type="text"
                value={quickOpenQuery}
                onChange={(e) => {
                  setQuickOpenQuery(e.target.value);
                  setQuickOpenIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setQuickOpenIndex((i) => Math.min(i + 1, quickOpenResults.length - 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setQuickOpenIndex((i) => Math.max(i - 1, 0));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const target = quickOpenResults[quickOpenIndex];
                    if (target) {
                      handleFileClick(target);
                      setQuickOpenOpen(false);
                    }
                  } else if (e.key === 'Escape') {
                    setQuickOpenOpen(false);
                  }
                }}
                placeholder={quickOpenQuery === '' && quickOpenResults.length === 0 ? 'Type to search files…' : 'Search files by name or path…'}
                className="flex-1 text-sm bg-transparent outline-none placeholder-gray-400"
              />
              <kbd className="text-[10px] px-1.5 py-0.5 bg-gray-100 text-gray-500 rounded">Esc</kbd>
            </div>
            <div className="max-h-80 overflow-y-auto">
              {quickOpenQuery === '' && quickOpenResults.length > 0 && (
                <div className="px-4 py-1.5 text-xs font-semibold text-gray-400 uppercase tracking-wide bg-gray-50 border-b border-gray-100">
                  Recent
                </div>
              )}
              {quickOpenResults.length === 0 ? (
                <div className="px-4 py-6 text-center text-sm text-gray-500">
                  {quickOpenQuery ? 'No files match' : 'No recent files. Type to search.'}
                </div>
              ) : (
                quickOpenResults.map((path, i) => {
                  const name = path.split('/').pop();
                  const dir = path.slice(0, -(name?.length ?? 0) - 1) || '/';
                  const active = i === quickOpenIndex;
                  return (
                    <button
                      key={path}
                      onMouseEnter={() => setQuickOpenIndex(i)}
                      onClick={() => {
                        handleFileClick(path);
                        setQuickOpenOpen(false);
                      }}
                      className={`w-full text-left px-4 py-2 text-sm flex items-center gap-2 ${
                        active ? 'bg-primary/10 text-gray-900' : 'text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      <FileCode className={`w-4 h-4 flex-shrink-0 ${active ? 'text-primary' : 'text-gray-400'}`} />
                      <span className="font-medium truncate">{name}</span>
                      <span className="text-xs text-gray-400 truncate">{dir}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
