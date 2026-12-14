import { useEffect } from 'react';
import * as Linking from 'expo-linking';
import { useAppStore } from '../store/useAppStore';
import { looksLikeMapsUrl } from '../services/gibgas';

/**
 * Picks up a Maps link the app was opened with — Android's "open with" rather
 * than its share sheet, which is a different intent and arrives here instead.
 * Harmless on web, where the initial URL is just the page address.
 */
export function useLinkTarget(): void {
  const initial = Linking.useURL();
  const setSharedDestination = useAppStore((s) => s.setSharedDestination);

  useEffect(() => {
    if (initial && looksLikeMapsUrl(initial)) setSharedDestination(initial);
  }, [initial, setSharedDestination]);
}
