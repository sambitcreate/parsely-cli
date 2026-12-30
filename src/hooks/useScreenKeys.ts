import { createContext, useContext, useLayoutEffect, type MutableRefObject } from 'react';
import type { Key } from 'ink';

export type KeyHandler = (input: string, key: Key) => void;

/** The handler of the screen that is shown. The app calls it for each key press. */
export const ScreenKeysContext = createContext<MutableRefObject<KeyHandler | null>>({ current: null });

/**
 * Handles the keys of a screen. Ink's own `useInput` subscribes a moment after the screen is
 * drawn, so a key pressed right then would be lost or handled with old values.
 */
export function useScreenKeys(handler: KeyHandler): void {
  const current = useContext(ScreenKeysContext);
  useLayoutEffect(() => {
    current.current = handler;
    return () => {
      if (current.current === handler) current.current = null;
    };
  });
}
