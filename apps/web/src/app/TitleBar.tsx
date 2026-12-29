import { ArrowLeft, ArrowRight, Code2, MessageSquare, PanelBottom, PanelLeft, PanelRight, Search } from "lucide-react";
import { cn } from "@/components/ui";
import { useApp } from "@/stores/app";
import { useProject } from "@/stores/data";
import { IconButton, MOD } from "./bits";
import { Logo } from "./Logo";
import { MenuBar } from "./MenuBar";
import { go, useNav } from "@/features/editor/nav";

/** Window title bar: search in the middle, layout switches on the right, like an editor. */
export function TitleBar() {
  const view = useApp((s) => s.view);
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const bottomOpen = useApp((s) => s.bottomPanelOpen);
  const beside = useApp((s) => s.chatBeside);
  const project = useProject(useApp((s) => s.projectId));
  const app = useApp.getState;
  const { places, at } = useNav();

  return (
    <header className="hip-titlebar flex h-[35px] shrink-0 items-center gap-2 border-b border-line bg-panel px-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Logo size={16} />
        <MenuBar />
        <div className="ml-1 hidden items-center sm:flex" role="tablist">
          <ViewTab active={view === "chat"} icon={<MessageSquare size={13} />} label="Chat" onClick={() => app().setView("chat")} />
          <ViewTab active={view === "editor"} icon={<Code2 size={13} />} label="Editor" onClick={() => app().setView("editor")} />
        </div>
      </div>
      <IconButton title="Back (Alt+Left)" onClick={() => go(-1)} className={cn("h-6 w-6", at < 1 && "pointer-events-none opacity-35")}>
        <ArrowLeft size={15} />
      </IconButton>
      <IconButton title="Forward (Alt+Right)" onClick={() => go(1)} className={cn("h-6 w-6", at >= places.length - 1 && "pointer-events-none opacity-35")}>
        <ArrowRight size={15} />
      </IconButton>
      <button
        onClick={() => app().setCommandPalette(true)}
        title={`Tìm file, chat, lệnh (${MOD}+K)`}
        className="flex h-[23px] w-[min(30vw,440px)] items-center justify-center gap-1.5 rounded-md border border-line bg-bg px-2 text-[12px] text-muted hover:bg-elev hover:text-fg"
      >
        <Search size={12} className="shrink-0" />
        <span className="truncate">{project?.name ?? "Tìm file, chat, lệnh"}</span>
      </button>
      <div className="flex flex-1 items-center justify-end gap-0.5">
        <IconButton title={`Thanh bên (${MOD}+B)`} active={sidebarOpen} onClick={() => app().toggleSidebar()} className="h-6 w-6">
          <PanelLeft size={15} />
        </IconButton>
        <IconButton title={`Terminal (${MOD}+J)`} active={bottomOpen} onClick={() => app().toggleBottomPanel()} className="h-6 w-6">
          <PanelBottom size={15} />
        </IconButton>
        <IconButton title={`Chat bên cạnh editor (${MOD}+Alt+B)`} active={beside} onClick={() => app().toggleChatBeside()} className="h-6 w-6">
          <PanelRight size={15} />
        </IconButton>
      </div>
    </header>
  );
}

function ViewTab({ active, icon, label, onClick }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn("flex h-6 items-center gap-1.5 rounded-md px-2 text-[12px]", active ? "bg-hover text-fg" : "text-muted hover:text-fg")}
    >
      {icon}
      {label}
    </button>
  );
}
