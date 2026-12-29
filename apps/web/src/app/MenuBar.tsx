/** File, Edit, Selection… in the title bar. Every entry works on the editor used last. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Menu } from "lucide-react";
import { Modal, cn } from "@/components/ui";
import { useApp } from "@/stores/app";
import { dataStore } from "@/stores/data";
import { activeCodeEditor } from "@/features/editor/CodeView";
import { ContextMenu, type MenuItem } from "@/features/editor/ContextMenu";
import { go, useNav } from "@/features/editor/nav";
import { useEditor, type EditorCommand } from "@/features/editor/store";
import { extEnabled, goLive, setExtEnabled } from "@/features/extensions/store";
import { closeSession, createSession, runInTerminal, useTerminals } from "@/features/terminal/sessions";
import { startNewChat } from "@/lib/actions";
import { useShell } from "./shellStore";

/** run one of Monaco's own actions */
const edit = (id: string) => () => {
  activeCodeEditor?.focus();
  activeCodeEditor?.trigger("menu", id, null);
};
const editorCommand = (id: EditorCommand) => () => {
  useApp.getState().setView("editor");
  useEditor.getState().run(id);
};
const newEntry = (id: "newFile" | "newFolder") => () => {
  useApp.getState().openSide("files");
  useEditor.getState().run(id);
};
export function openFilePicker() {
  useApp.getState().setView("editor");
  useEditor.getState().setQuickOpen(true);
}
export function newTerminal(split = false) {
  const app = useApp.getState();
  if (!app.projectId) return;
  app.openPanel("terminal");
  const t = useTerminals.getState();
  const cur = t.sessions.find((s) => s.id === t.active[app.projectId!]);
  createSession(app.projectId, split && cur ? { group: cur.group, shell: cur.shellId } : {});
}

const NAMES = ["File", "Edit", "Selection", "View", "Go", "Run", "Terminal", "Help"] as const;
type Name = (typeof NAMES)[number];

function itemsOf(name: Name, showKeys: () => void): MenuItem[] {
  const app = useApp.getState();
  const st = useEditor.getState();
  const has = !!activeCodeEditor;
  const project = app.projectId;
  const tabs = project ? st.projects[project] : undefined;
  const tick = (on: boolean) => (on ? <Check size={13} /> : undefined);
  const e = (label: string, id: string, shortcut?: string): MenuItem => ({ label, shortcut, disabled: !has, onClick: edit(id) });
  switch (name) {
    case "File": {
      const others = dataStore.get().projects.filter((p) => p.id !== project);
      const recent = useShell.getState().recentProjects;
      others.sort((a, b) => (recent.indexOf(a.id) + 1 || 1e6) - (recent.indexOf(b.id) + 1 || 1e6));
      return [
        { label: "New File…", disabled: !project, onClick: newEntry("newFile") },
        { label: "New Folder…", disabled: !project, onClick: newEntry("newFolder") },
        { label: "New Chat", shortcut: "Ctrl+N", onClick: startNewChat },
        "sep",
        { label: "Open Folder…", onClick: () => useShell.getState().setOpenFolder(true) },
        ...others.slice(0, 5).map((p): MenuItem => ({ label: <span title={p.rootPath}>Open {p.name}</span>, onClick: () => app.setProject(p.id) })),
        "sep",
        { label: "Save", shortcut: "Ctrl+S", disabled: !tabs?.active, onClick: editorCommand("save") },
        { label: "Save All", shortcut: "Ctrl+Alt+S", disabled: !tabs?.active, onClick: editorCommand("saveAll") },
        { label: "Auto Save", icon: tick(extEnabled("auto-save")), onClick: () => setExtEnabled("auto-save", !extEnabled("auto-save")) },
        "sep",
        { label: "Settings", shortcut: "Ctrl+,", onClick: () => app.openSettings() },
        { label: "Extensions", shortcut: "Ctrl+Shift+X", onClick: () => app.openSide("extensions") },
        "sep",
        { label: "Close Editor", shortcut: "Alt+W", disabled: !tabs?.active, onClick: editorCommand("close") },
        { label: "Close All Editors", disabled: !tabs?.active, onClick: editorCommand("closeAll") },
      ];
    }
    case "Edit":
      return [
        e("Undo", "undo", "Ctrl+Z"),
        e("Redo", "redo", "Ctrl+Y"),
        "sep",
        e("Cut", "editor.action.clipboardCutAction", "Ctrl+X"),
        e("Copy", "editor.action.clipboardCopyAction", "Ctrl+C"),
        e("Paste", "editor.action.clipboardPasteAction", "Ctrl+V"),
        "sep",
        e("Find", "actions.find", "Ctrl+F"),
        e("Replace", "editor.action.startFindReplaceAction", "Ctrl+H"),
        { label: "Find in Files", shortcut: "Ctrl+Shift+F", disabled: !project, onClick: () => st.focusSearch() },
        "sep",
        e("Toggle Line Comment", "editor.action.commentLine", "Ctrl+/"),
        e("Toggle Block Comment", "editor.action.blockComment", "Shift+Alt+A"),
        e("Format Document", "hipide.prettier", "Shift+Alt+F"),
      ];
    case "Selection":
      return [
        e("Select All", "editor.action.selectAll", "Ctrl+A"),
        e("Expand Selection", "editor.action.smartSelect.expand", "Shift+Alt+Right"),
        e("Shrink Selection", "editor.action.smartSelect.shrink", "Shift+Alt+Left"),
        "sep",
        e("Copy Line Up", "editor.action.copyLinesUpAction", "Shift+Alt+Up"),
        e("Copy Line Down", "editor.action.copyLinesDownAction", "Shift+Alt+Down"),
        e("Move Line Up", "editor.action.moveLinesUpAction", "Alt+Up"),
        e("Move Line Down", "editor.action.moveLinesDownAction", "Alt+Down"),
        "sep",
        e("Add Cursor Above", "editor.action.insertCursorAbove", "Ctrl+Alt+Up"),
        e("Add Cursor Below", "editor.action.insertCursorBelow", "Ctrl+Alt+Down"),
        e("Add Next Occurrence", "editor.action.addSelectionToNextFindMatch", "Ctrl+D"),
        e("Select All Occurrences", "editor.action.selectHighlights", "Ctrl+Shift+L"),
      ];
    case "View": {
      const prose = activeCodeEditor?.getModel()?.getLanguageId();
      const wrap = st.prefs.wrap ?? (prose === "markdown" || prose === "plaintext");
      return [
        { label: "Command Palette…", shortcut: "Ctrl+Shift+P", onClick: () => app.setCommandPalette(true) },
        "sep",
        { label: "Explorer", shortcut: "Ctrl+Shift+E", onClick: () => app.openSide("files") },
        { label: "Search", shortcut: "Ctrl+Shift+F", onClick: () => st.focusSearch() },
        { label: "Source Control", shortcut: "Ctrl+Shift+G", onClick: () => app.openSide("git") },
        { label: "Chats", onClick: () => app.openSide("chats") },
        "sep",
        { label: "Problems", shortcut: "Ctrl+Shift+M", onClick: () => app.openPanel("problems") },
        { label: "Terminal", shortcut: "Ctrl+`", onClick: () => app.openPanel("terminal") },
        "sep",
        { label: "Side Bar", icon: tick(app.sidebarOpen), shortcut: "Ctrl+B", onClick: () => app.toggleSidebar() },
        { label: "Chat beside the editor", icon: tick(app.chatBeside), shortcut: "Ctrl+Alt+B", onClick: () => app.toggleChatBeside() },
        { label: "Split Editor Right", shortcut: "Ctrl+\\", disabled: !tabs?.active, onClick: editorCommand("split") },
        "sep",
        { label: "Word Wrap", icon: tick(wrap), shortcut: "Alt+Z", onClick: () => st.setPrefs({ wrap: !wrap }) },
        { label: "Minimap", icon: tick(st.prefs.minimap), onClick: () => st.setPrefs({ minimap: !st.prefs.minimap }) },
        { label: "Bigger Text", disabled: st.prefs.fontSize >= 28, onClick: () => st.setPrefs({ fontSize: st.prefs.fontSize + 1 }) },
        { label: "Smaller Text", disabled: st.prefs.fontSize <= 9, onClick: () => st.setPrefs({ fontSize: st.prefs.fontSize - 1 }) },
      ];
    }
    case "Go": {
      const { places, at } = useNav.getState();
      return [
        { label: "Back", shortcut: "Alt+Left", disabled: at < 1, onClick: () => go(-1) },
        { label: "Forward", shortcut: "Alt+Right", disabled: at >= places.length - 1, onClick: () => go(1) },
        "sep",
        { label: "Go to File…", shortcut: "Ctrl+P", disabled: !project, onClick: openFilePicker },
        e("Go to Symbol…", "editor.action.quickOutline", "Ctrl+Shift+O"),
        e("Go to Line…", "editor.action.gotoLine", "Ctrl+G"),
        "sep",
        e("Go to Definition", "editor.action.revealDefinition", "F12"),
        e("Go to References", "editor.action.goToReferences", "Shift+F12"),
        e("Go to Bracket", "editor.action.jumpToBracket", "Ctrl+Shift+\\"),
        "sep",
        e("Next Problem", "editor.action.marker.nextInFiles", "F8"),
        e("Previous Problem", "editor.action.marker.prevInFiles", "Shift+F8"),
      ];
    }
    case "Run":
      return [
        { label: "Run Active File", shortcut: "Ctrl+F5", disabled: !tabs?.active, onClick: editorCommand("run") },
        { label: "Open with Live Server", disabled: !project || !extEnabled("live-server"), onClick: () => project && void goLive(project) },
      ];
    case "Terminal": {
      const t = useTerminals.getState();
      const cur = project ? t.sessions.find((s) => s.id === t.active[project]) : undefined;
      const picked = () => {
        const ed = activeCodeEditor;
        const m = ed?.getModel();
        const sel = ed?.getSelection();
        if (!project || !m || !sel) return;
        runInTerminal(project, () => (sel.isEmpty() ? m.getLineContent(sel.startLineNumber) : m.getValueInRange(sel, 1)).replace(/\n$/, ""));
      };
      return [
        { label: "New Terminal", shortcut: "Ctrl+Shift+`", disabled: !project, onClick: () => newTerminal() },
        { label: "Split Terminal", shortcut: "Ctrl+Shift+5", disabled: !cur, onClick: () => newTerminal(true) },
        "sep",
        { label: "Run Active File", shortcut: "Ctrl+F5", disabled: !tabs?.active, onClick: editorCommand("run") },
        { label: "Run Selected Text", disabled: !has, onClick: picked },
        "sep",
        { label: "Kill Terminal", disabled: !cur, onClick: () => cur && closeSession(cur.id) },
      ];
    }
    case "Help":
      return [
        { label: "Show All Commands", shortcut: "Ctrl+Shift+P", onClick: () => app.setCommandPalette(true) },
        { label: "Keyboard Shortcuts", onClick: showKeys },
      ];
  }
}

export function MenuBar() {
  const [open, setOpen] = useState<Name | null>(null);
  const [anchor, setAnchor] = useState({ x: 0, y: 0 });
  const [keys, setKeys] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const menu = useMemo(() => (open ? { ...anchor, items: itemsOf(open, () => setKeys(true)) } : null), [open, anchor]);

  const show = (name: Name) => {
    const el = bar.current!.querySelector<HTMLElement>(`[data-menu="${name}"]`);
    const b = (el?.offsetParent ? el : bar.current!).getBoundingClientRect();
    setAnchor({ x: b.left, y: b.bottom + 2 });
    setOpen(name);
  };
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      show(NAMES[(NAMES.indexOf(open) + (e.key === "ArrowRight" ? 1 : NAMES.length - 1)) % NAMES.length]!);
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [open]);

  return (
    <div ref={bar} role="menubar" aria-label="Menu" className="flex shrink-0 items-center">
      {NAMES.map((n) => (
        <button
          key={n}
          data-menu={n}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={open === n}
          onMouseDown={(e) => e.preventDefault()} // the editor keeps its focus and selection
          onClick={() => (open === n ? setOpen(null) : show(n))}
          onMouseEnter={() => open && open !== n && show(n)}
          className={cn("hidden h-[22px] items-center rounded px-2 text-[12.5px] min-[1180px]:flex", open === n ? "bg-hover text-fg" : "text-muted hover:bg-hover hover:text-fg")}
        >
          {n}
        </button>
      ))}
      <button
        title="Menu"
        aria-label="Menu"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => (open ? setOpen(null) : show("File"))}
        className="flex h-[22px] w-7 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg min-[1180px]:hidden"
      >
        <Menu size={15} />
      </button>
      <ContextMenu menu={menu} onClose={() => setOpen(null)} owner={bar} />
      <Modal open={keys} onClose={() => setKeys(false)} title="Keyboard shortcuts" width={460}>
        <div className="max-h-[60vh] overflow-auto text-[12.5px]">
          {NAMES.flatMap((n) => itemsOf(n, () => undefined).filter((i): i is Exclude<MenuItem, "sep"> => i !== "sep" && !!i.shortcut)).filter((i, k, all) => all.findIndex((x) => x.label === i.label) === k).map((i, k) => (
            <div key={k} className="flex h-7 items-center justify-between border-b border-line/60">
              <span>{i.label}</span>
              <span className="font-mono text-[11.5px] text-muted">{i.shortcut}</span>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}
