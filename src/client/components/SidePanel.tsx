import { useRef, type ReactNode } from "react";
import { Icon } from "./icons";
import { useDialog, useExit } from "./useDialog";

type Props = {
  id: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** Controls handles Escape itself (it cancels rebinding first). */
  handleEscape?: boolean;
  /** Share the exit animation with a caller that closes the panel itself (Done, Escape). */
  exit?: { closing: boolean; close: () => void };
};

/** Plastic panel sliding in from the right (a bottom sheet on phones). */
export function SidePanel({ id, title, onClose, children, footer, handleEscape = true, exit }: Props) {
  const panel = useRef<HTMLElement>(null);
  const own = useExit(onClose);
  const { closing, close } = exit ?? own;
  // Only a press that started on the backdrop closes it.
  const pressedBackdrop = useRef(false);
  // handleEscape={false} still joins the dialog stack, just with no Escape handler.
  useDialog(panel, handleEscape ? close : undefined);

  return (
    <div
      className={`backdrop side${closing ? " closing" : ""}`}
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) close();
        pressedBackdrop.current = false;
      }}
    >
      <aside
        ref={panel}
        className="side-panel plastic"
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="side-head">
          <h2 id={id} className="px">
            {title}
          </h2>
          <button type="button" className="ibtn" onClick={close} aria-label={`Close ${title.toLowerCase()}`}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="side-body">{children}</div>
        {footer && <div className="side-foot">{footer}</div>}
      </aside>
    </div>
  );
}
