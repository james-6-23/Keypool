import { CircleAlert, CircleCheck, CircleX, Info, Loader2 } from 'lucide-react';

/** Sonner icons for the app's toasters; styled by `.app-toaster` in index.css. */
export const TOAST_ICONS = {
  success: <CircleCheck size={15} strokeWidth={2.25} />,
  info: <Info size={15} strokeWidth={2.25} />,
  warning: <CircleAlert size={15} strokeWidth={2.25} />,
  error: <CircleX size={15} strokeWidth={2.25} />,
  loading: <Loader2 size={15} strokeWidth={2.25} className="animate-spin" />,
};
