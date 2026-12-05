import {
  createContext,
  useContext,
  type ReactNode,
} from 'react';
import { useRecentRequests, type LiveRequest } from '@/hooks/useIpcEvents';

const LiveFeedContext = createContext<LiveRequest[]>([]);

/**
 * Mounted once at the app root so live in-flight & completed requests survive
 * screen navigation without resetting when leaving Dashboard.
 */
export function LiveFeedProvider({
  capacity = 50,
  children,
}: {
  capacity?: number;
  children: ReactNode;
}) {
  const recent = useRecentRequests(capacity);
  return (
    <LiveFeedContext.Provider value={recent}>
      {children}
    </LiveFeedContext.Provider>
  );
}

export function useLiveFeed(): LiveRequest[] {
  return useContext(LiveFeedContext);
}
