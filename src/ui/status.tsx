import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

/**
 * What a person using a screen reader is told when something they did has worked.
 *
 * Signage shows no pop-up notifications. The Dashboard's design says a toast is only for a confirmation
 * the page does not already make, and nearly everything here is made by the page itself: a moved screen
 * appears in its new group, a renamed picture shows its new name, a new timeline opens for editing. A
 * toast for those says nothing the eyes do not already see, floats over the Dashboard's own controls
 * (on a phone it covers the menu button), and sits in a place and at a size the shared package
 * decides, not Signage (see Ekklesia issue #130 and the one filed beside this change).
 *
 * What a screen reader does not get from a page that updates in place is any word that it did. This is
 * that word: one polite, visually hidden status region, spoken and never drawn.
 */
type Announce = (message: string) => void;

const AnnounceContext = createContext<Announce>(() => undefined);

/** Says `message` politely to assistive technology. Nothing appears on screen. */
export function useAnnounce(): Announce {
  return useContext(AnnounceContext);
}

export function AnnounceProvider({ children }: { readonly children: ReactNode }): ReactElement {
  const [message, setMessage] = useState("");
  const timers = useRef<{
    speak?: ReturnType<typeof setTimeout>;
    clear?: ReturnType<typeof setTimeout>;
  }>({});

  const announce = useCallback<Announce>((text) => {
    clearTimeout(timers.current.speak);
    clearTimeout(timers.current.clear);
    // Emptied first, so the same sentence said twice is still heard twice.
    setMessage("");
    timers.current.speak = setTimeout(() => setMessage(text), 0);
    timers.current.clear = setTimeout(() => setMessage(""), 8000);
  }, []);

  useEffect(
    () => () => {
      clearTimeout(timers.current.speak);
      clearTimeout(timers.current.clear);
    },
    [],
  );

  return (
    <AnnounceContext.Provider value={announce}>
      {children}
      <div
        aria-atomic="true"
        aria-live="polite"
        className="ek-visually-hidden"
        data-testid="signage-status"
        role="status"
      >
        {message}
      </div>
    </AnnounceContext.Provider>
  );
}
