import { useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';

interface Props {
  title: string;
  wide?: boolean;
  saving: boolean;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  children: ReactNode;
}

// An overlay alone lets the keyboard activate Edit on a different row while
// the old draft is mounted. showModal makes the rest of the document inert.
export function SystemSettingsDialog({ title, wide, saving, onSubmit, onCancel, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const mouseDownOnOverlay = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={ref} className="modal-overlay" aria-label={title}
      style={{ width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, border: 0, color: 'inherit' }}
      onCancel={e => { e.preventDefault(); if (!saving) onCancel(); }}
      onMouseDown={e => { mouseDownOnOverlay.current = e.target === e.currentTarget; }}
      onClick={e => { if (!saving && e.target === e.currentTarget && mouseDownOnOverlay.current) onCancel(); }}
    >
      <div className={wide ? 'modal-content modal-wide' : 'modal-content'}>
        <h3 className="modal-title">{title}</h3>
        <form onSubmit={onSubmit} aria-busy={saving}>
          <fieldset disabled={saving} style={{ minWidth: 0, margin: 0, padding: 0, border: 0 }}>
            {children}
          </fieldset>
        </form>
      </div>
    </dialog>
  );
}
