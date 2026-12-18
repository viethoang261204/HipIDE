import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { Button, Input, Label, Modal } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { openProjectFolder } from "@/lib/actions";
import { basename } from "@/lib/format";
import { toast } from "sonner";
import { useShell } from "./shellStore";

export function OpenFolderDialog() {
  const open = useShell((s) => s.openFolder);
  const setOpen = useShell((s) => s.setOpenFolder);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cwd, setCwd] = useState<string | null>(null);
  const [platform, setPlatform] = useState<string>("");

  useEffect(() => {
    if (!open) return;
    setPath("");
    setName("");
    setNameTouched(false);
    setError(null);
    rpc("system.info", {})
      .then((i) => {
        setCwd(i.cwd);
        setPlatform(i.platform);
      })
      .catch(() => {});
  }, [open]);

  const onPath = (v: string) => {
    setPath(v);
    setError(null);
    if (!nameTouched) setName(basename(v.trim()));
  };

  const close = () => setOpen(false);

  const submit = async () => {
    const p = path.trim().replace(/^"(.*)"$/, "$1");
    if (!p) return;
    const isAbs = /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p);
    if (!isAbs) {
      setError("Please enter an absolute path (e.g. D:\\projects\\my-app or /home/me/my-app).");
      return;
    }
    setBusy(true);
    try {
      const proj = await openProjectFolder(p, name);
      toast.success(`Opened ${proj.name}`);
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const example = platform === "win32" ? "D:\\projects\\my-app" : "/home/me/projects/my-app";

  return (
    <Modal
      open={open}
      onClose={close}
      width={520}
      title={
        <div className="flex items-center gap-2">
          <FolderOpen size={15} className="text-accent" /> Open folder
        </div>
      }
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!path.trim()} onClick={submit}>
            Open
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <Label hint="Absolute path of the folder on the machine running the HipIDE server">Folder path</Label>
          <Input autoFocus value={path} onChange={(e) => onPath(e.target.value)} placeholder={example} className="font-mono text-[12px]" spellCheck={false} />
          {cwd && (
            <button type="button" className="mt-1 text-[11px] text-muted hover:text-accent" onClick={() => onPath(cwd)}>
              Use server directory: <span className="font-mono">{cwd}</span>
            </button>
          )}
        </div>
        <div>
          <Label>Project name</Label>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(true);
            }}
            placeholder="my-app"
          />
        </div>
        {error && <div className="rounded-lg border border-err/30 bg-err/10 px-3 py-2 text-xs text-err">{error}</div>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}
