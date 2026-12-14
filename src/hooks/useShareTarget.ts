/**
 * Web build: nothing to receive. Android's share sheet has no counterpart in
 * the browser, and the native module must not be bundled here — Metro picks
 * `.native.ts` for the app and this file for the web.
 */
export function useShareTarget(): void {}
