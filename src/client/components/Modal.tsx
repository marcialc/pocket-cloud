import { useRef, type ReactNode } from "react";
import { useDialog } from "./useDialog";

/** Centered plastic dialog over a dimmed page. Esc or a backdrop click closes it. */
export function Modal({
  labelledBy,
  onClose,
  children,
  className = "",
  role = "dialog",
}: {
  labelledBy: string;
  onClose?: () => void;
  children: ReactNode;
  className?: string;
  role?: "dialog" | "alertdialog";
}) {
  const dialog = useRef<HTMLDivElement>(null);
  // Only a press that started on the backdrop closes: dragging a text selection out of a field must not.
  const pressedBackdrop = useRef(false);
  useDialog(dialog, onClose);
  return (
    <div
      className="backdrop"
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) onClose?.();
        pressedBackdrop.current = false;
      }}
    >
      <div
        ref={dialog}
        className={`dialog plastic enter ${className}`}
        role={role}
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        // A Modal can be nested in a SidePanel's React tree: its clicks must not reach that backdrop.
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
