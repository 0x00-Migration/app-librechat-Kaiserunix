import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { registerDopameActions } from './actions';

/**
 * Mounts inside QueryClientProvider so supervisor actions stay registered
 * and can refresh React Query caches immediately after mutations.
 */
export default function DopameActionsBridge() {
  const queryClient = useQueryClient();

  useEffect(() => {
    void registerDopameActions(queryClient);
  }, [queryClient]);

  return null;
}
