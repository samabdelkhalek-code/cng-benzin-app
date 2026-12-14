import { useEffect } from 'react';
import { useShareIntent } from 'expo-share-intent';
import { useAppStore } from '../store/useAppStore';

/**
 * Receives a destination shared from another app.
 *
 * Google Maps' "Teilen" sends ACTION_SEND with text/plain, which expo-linking
 * never sees — only a share-intent module does. The payload is a
 * maps.app.goo.gl short link carrying no coordinates, so it is handed to the
 * store as-is and /resolve expands it, exactly like a pasted link.
 */
export function useShareTarget(): void {
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent({
    debug: false,
    resetOnBackground: true,
  });
  const setSharedDestination = useAppStore((s) => s.setSharedDestination);

  useEffect(() => {
    if (!hasShareIntent) return;
    // Maps puts the link in `webUrl`; other apps may bury it in free text.
    const url =
      shareIntent.webUrl ??
      shareIntent.text?.match(/https?:\/\/\S+/)?.[0] ??
      null;
    if (url) setSharedDestination(url);
    resetShareIntent();
  }, [hasShareIntent, shareIntent, resetShareIntent, setSharedDestination]);
}
