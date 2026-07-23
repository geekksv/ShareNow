import { AnimatePresence, motion } from "framer-motion";

interface Props {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onDismiss: () => void;
}

/**
 * In-app confirmation for destructive actions. A stray click on Cancel should
 * not be able to throw away a multi-hour transfer.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel = "Keep going",
  onConfirm,
  onDismiss,
}: Props) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onDismiss}
          role="dialog"
          aria-modal="true"
          aria-label={title}
        >
          <motion.div
            className="w-full max-w-[340px] rounded-xl bg-white p-6 shadow-2xl"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.15 }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[17px] font-bold text-ink">{title}</h3>
            <p className="muted mt-2 leading-relaxed">{body}</p>
            <div className="mt-5 flex flex-col gap-2">
              <button type="button" className="btn-accent" onClick={onConfirm}>
                {confirmLabel}
              </button>
              <button
                type="button"
                className="cursor-pointer rounded-md py-2.5 text-[14px] text-subtle transition-colors hover:bg-field"
                onClick={onDismiss}
              >
                {cancelLabel}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
