import type { CSSProperties } from 'react';
import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from 'lucide-react';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

/*
 * shadcn/ui toast (`npx shadcn@latest add sonner`; shadcn retired its Radix `toast` for this).
 * Changes from the registry copy: no next-themes (the app passes its own night/paper theme),
 * colours map to the Board tokens in tokens.css instead of shadcn's --popover set, and no
 * `group` class (tokens.css has a `.group { overflow: hidden }` that would clip every toast).
 */
const Toaster = ({ ...props }: ToasterProps) => (
  <Sonner
    className="toaster"
    icons={{
      success: <CircleCheckIcon className="size-4" />,
      info: <InfoIcon className="size-4" />,
      warning: <TriangleAlertIcon className="size-4" />,
      error: <OctagonXIcon className="size-4" />,
      loading: <Loader2Icon className="size-4 animate-spin" />,
    }}
    style={
      {
        '--normal-bg': 'var(--raised)',
        '--normal-text': 'var(--ink)',
        '--normal-border': 'var(--rule-strong)',
        '--border-radius': 'var(--r-md)',
      } as CSSProperties
    }
    {...props}
  />
);

export { Toaster };
