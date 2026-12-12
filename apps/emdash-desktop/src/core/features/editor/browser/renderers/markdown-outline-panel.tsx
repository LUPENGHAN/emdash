import type { MarkdownHeading } from '@emdash/ui/react/components';
import { List, PanelRightClose, PanelRightOpen, X } from 'lucide-react';
import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from 'react';

export function MarkdownOutlinePanel(props: OutlineProps) {
  const collapsed = useSyncExternalStore(subscribeOutlineCollapsed, readOutlineCollapsed);
  if (props.headings.length === 0) return null;
  return (
    <>
      <MarkdownOutline {...props} collapsed={collapsed} />
      <FloatingMarkdownOutline {...props} />
    </>
  );
}

type OutlineProps = {
  headings: MarkdownHeading[];
  activeId: string | null;
  onSelect: (id: string) => void;
};

/** The outline beside the file, in a pane wide enough for both. */
function MarkdownOutline({ collapsed, ...props }: OutlineProps & { collapsed: boolean }) {
  if (collapsed) {
    return (
      <div className="hidden w-8 shrink-0 justify-center border-l border-border pt-2 @2xl:flex">
        <OutlineButton label="显示大纲" onClick={() => writeOutlineCollapsed(false)}>
          <PanelRightOpen className="size-3.5" />
        </OutlineButton>
      </div>
    );
  }
  return (
    <nav
      aria-label="大纲"
      className="hidden w-56 shrink-0 flex-col border-l border-border pr-3 pl-3 @2xl:flex"
    >
      <OutlineHeader>
        <OutlineButton label="隐藏大纲" onClick={() => writeOutlineCollapsed(true)}>
          <PanelRightClose className="size-3.5" />
        </OutlineButton>
      </OutlineHeader>
      <OutlineList {...props} />
    </nav>
  );
}

/** In a narrow pane: a button that opens the outline over the file. */
function FloatingMarkdownOutline({ onSelect, ...props }: OutlineProps) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (open || returnFocus.current) toggleRef.current?.focus();
    returnFocus.current = false;
  }, [open]);
  const dismiss = () => {
    returnFocus.current = true;
    setOpen(false);
  };
  if (!open) {
    return (
      <div className="absolute top-2 right-4 @2xl:hidden">
        <OutlineButton buttonRef={toggleRef} label="显示大纲" onClick={() => setOpen(true)}>
          <List className="size-3.5" />
        </OutlineButton>
      </div>
    );
  }
  return (
    <div className="absolute inset-0 z-10 @2xl:hidden" onClick={dismiss}>
      <nav
        aria-label="大纲"
        className="absolute top-0 right-0 bottom-0 flex w-56 max-w-[80%] flex-col border-l border-border bg-(--em-surface) pr-3 pl-3 shadow-lg"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            dismiss();
          }
        }}
      >
        <OutlineHeader>
          <OutlineButton buttonRef={toggleRef} label="隐藏大纲" onClick={dismiss}>
            <X className="size-3.5" />
          </OutlineButton>
        </OutlineHeader>
        <OutlineList
          {...props}
          onSelect={(id) => {
            setOpen(false);
            onSelect(id);
          }}
        />
      </nav>
    </div>
  );
}

function OutlineHeader({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center justify-between py-2 pl-2">
      <span className="text-xs font-medium text-foreground-muted">大纲</span>
      {children}
    </div>
  );
}

function OutlineButton({
  buttonRef,
  label,
  onClick,
  children,
}: {
  buttonRef?: Ref<HTMLButtonElement>;
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      title={label}
      className="hover:bg-muted flex size-6 items-center justify-center rounded text-foreground-muted hover:text-foreground"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function OutlineList({ headings, activeId, onSelect }: OutlineProps) {
  return (
    <ul translate="no" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pb-6">
      {headings.map((heading) => (
        <li key={heading.id}>
          <button
            type="button"
            aria-current={activeId === heading.id ? 'location' : undefined}
            className={`hover:bg-muted block w-full truncate rounded px-2 py-1 text-left text-xs ${
              heading.depth === 2 ? 'pl-4' : heading.depth === 3 ? 'pl-6' : ''
            } ${activeId === heading.id ? 'text-foreground' : 'text-foreground-muted'}`}
            onClick={() => onSelect(heading.id)}
          >
            {heading.text}
          </button>
        </li>
      ))}
    </ul>
  );
}

const OUTLINE_COLLAPSED_KEY = 'emdash:markdown-outline-collapsed';
const outlineListeners = new Set<() => void>();
let outlineCollapsedState: boolean | undefined;

function readOutlineCollapsed(): boolean {
  if (outlineCollapsedState === undefined) {
    try {
      outlineCollapsedState = localStorage.getItem(OUTLINE_COLLAPSED_KEY) === 'true';
    } catch {
      outlineCollapsedState = false;
    }
  }
  return outlineCollapsedState;
}

function writeOutlineCollapsed(collapsed: boolean): void {
  outlineCollapsedState = collapsed;
  try {
    localStorage.setItem(OUTLINE_COLLAPSED_KEY, String(collapsed));
  } catch {
    // localStorage may be unavailable
  }
  for (const listener of outlineListeners) listener();
}

function subscribeOutlineCollapsed(listener: () => void): () => void {
  outlineListeners.add(listener);
  return () => outlineListeners.delete(listener);
}
