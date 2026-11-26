import { AlertTriangle } from "lucide-react";

type ConfirmDialogProps = {
  open: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** 轻量二次确认弹窗（深色工程风，无第三方依赖） */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmText = "确定",
  cancelText = "取消",
  danger = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 px-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-[420px] rounded-panel border border-line-strong bg-panel shadow-[0_24px_60px_-24px_rgba(0,0,0,0.9)]">
        <div className="flex items-start gap-2 border-b border-line px-3 py-3">
          <AlertTriangle size={15} className={danger ? "mt-[1px] text-danger" : "mt-[1px] text-warn"} />
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-ink">{title}</div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">{message}</p>
          </div>
        </div>
        <div className="flex items-center justify-end gap-2 px-3 py-2">
          <button type="button" className="btn h-[28px]" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            className="btn h-[28px]"
            data-variant={danger ? "danger" : "primary"}
            onClick={onConfirm}
            autoFocus
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
