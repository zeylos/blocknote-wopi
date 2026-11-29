import { createContext, useContext, useLayoutEffect } from "react";

const InsetContext = createContext<(shown: boolean) => void>(() => undefined);

export const PageInsetProvider = InsetContext.Provider;

/** The view that calls this hook shows an editor. The title of the page takes the inset of the editor text. */
export function useEditorInset(): void {
  const set = useContext(InsetContext);
  useLayoutEffect(() => {
    set(true);
    return () => set(false);
  }, [set]);
}
