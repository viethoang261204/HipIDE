import type { ReactNode } from "react";
import { Button, Modal } from "@/components/ui";

export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = "OK",
  danger,
  loading,
  onConfirm,
  onClose,
  extra,
}: {
  open: boolean;
  title: ReactNode;
  body: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  /** optional extra button(s) between cancel and confirm */
  extra?: ReactNode;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width={440}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {extra}
          <Button
            autoFocus
            variant={danger ? "danger" : "primary"}
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed text-muted">{body}</div>
    </Modal>
  );
}
