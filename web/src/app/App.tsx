import type { BlockNoteEditor } from "@blocknote/core";
import { Component, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import type { LaunchConfig } from "../config";
import { profileById, type Profile } from "../profiles";
import { CollabEditor } from "./CollabEditor";
import { PageInsetProvider } from "./pageInset";
import { LocalView, RefusedView, SoloView } from "./LocalView";
import { StatusBar } from "./StatusBar";
import { PageTitle } from "./PageTitle";
import { SidePanel } from "./SidePanel";
import { TableOfContents } from "./TableOfContents";
import { readPanel, useNarrow, writePanel, type PanelView } from "./sidePanelState";
import { useTitleOutOfView } from "./barState";
import { pickLocale, translator, type Locale, type Translate } from "./i18n";
import { createSession, type Config, type Session, type ShellSnapshot } from "./session";

import "@mantine/core/styles.css";
import "@blocknote/core/style.css";
import "@blocknote/mantine/style.css";
import "./app.css";
import "./sidePanel.css";

/** Keeps an error of the editor from blanking the page, so that the status bar and its notices stay. */
class BodyBoundary extends Component<{ message: string; reloadLabel: string; resetKey: unknown; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("editor error:", error, info.componentStack);
  }
  override componentDidUpdate(previous: { resetKey: unknown }) {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }
  override render() {
    return this.state.failed ? (
      <p className="message" role="alert" data-testid="crashed">
        {this.props.message}{" "}
        <button type="button" className="bw-button bw-button-primary" onClick={() => location.reload()} data-testid="reload-button">
          {this.props.reloadLabel}
        </button>
      </p>
    ) : (
      this.props.children
    );
  }
}

function currentLocale(): Locale {
  return pickLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

interface BodyArgs {
  config: Config;
  profile: Profile;
  session: Session;
  locale: Locale;
  t: Translate;
  snap: ShellSnapshot;
  editable: boolean;
  setEditor: (editor: BlockNoteEditor | null) => void;
}

function connectedBody({ config, profile, session, locale, t, snap, editable, setEditor }: BodyArgs): React.ReactNode {
  if (snap.localRefusal !== null) return <LocalView t={t} code={snap.localRefusal.code} text={snap.localRefusal.text} />;
  if (snap.status.state === "solo") return <SoloView config={config} profile={profile} locale={locale} t={t} assets={session.assets} />;
  if (snap.ready && snap.refusal !== null) return <RefusedView config={config} profile={profile} locale={locale} t={t} code={snap.refusal} />;
  if (snap.ready)
    return (
      <CollabEditor
        key={snap.docId}
        profile={profile}
        doc={snap.doc}
        awareness={session.client.awareness}
        user={{ id: config.userId, name: config.userName }}
        locale={locale}
        editable={editable}
        onMediaDropped={session.reportMediaDropped}
        onPasteNotice={session.reportPasteNotice}
        onImageNotice={session.reportImageNotice}
        assets={session.assets}
        exposeEditor={config.testHooks === true}
        onEditor={setEditor}
      />
    );
  return <p className="loading">{t("loading")}</p>;
}

function Connected({ config, profile, session, locale, t }: { config: Config; profile: Profile; session: Session; locale: Locale; t: Translate }) {
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { status } = snap;
  const [editor, setEditor] = useState<BlockNoteEditor | null>(null);
  const [reading, setReading] = useState(false);
  const [inset, setInset] = useState(false);
  const [wide, setWide] = useState<PanelView | null>(readPanel);
  const [narrowView, setNarrowView] = useState<PanelView | null>(null);
  // On a narrow window the panel starts closed at each load. Its state there is not stored.
  const narrow = useNarrow();
  const panel = narrow ? narrowView : wide;
  const setPanel = useCallback(
    (view: PanelView | null) => {
      if (narrow) setNarrowView(view);
      else {
        setWide(view);
        writePanel(view);
      }
    },
    [narrow],
  );
  const closePanel = useCallback(() => setPanel(null), [setPanel]);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleOut = useTitleOutOfView(titleRef);
  // The reading view is local to this page. The session keeps its write access.
  const canEdit = status.editable && !snap.check.locked;
  // Reset during the render, so that the user edits again when the ability returns.
  if (!canEdit && reading) setReading(false);
  const editable = canEdit && !reading;
  const hasEditor = editor !== null && snap.ready && snap.refusal === null;
  const panelAllowed = hasEditor && profile.id !== "txt";
  const body = connectedBody({ config, profile, session, locale, t, snap, editable, setEditor });
  return (
    <div className="shell">
      <StatusBar
        config={config}
        session={session}
        snap={snap}
        t={t}
        file={hasEditor ? { profile, editor, editable, assets: session.assets, locale, fileName: config.fileName } : null}
        titleShown={titleOut}
        reading={hasEditor && canEdit ? { value: reading, onChange: setReading } : undefined}
        toc={panelAllowed ? { open: panel === "toc", onChange: (open) => setPanel(open ? "toc" : null) } : undefined}
      />
      <div className="shell-content">
        <main className="shell-body" data-testid="body">
          <div className={inset ? "page page-inset" : "page"}>
            <PageTitle fileName={config.fileName} titleRef={titleRef} />
            <PageInsetProvider value={setInset}>
              <BodyBoundary message={t("crashed")} reloadLabel={t("reloadButton")} resetKey={`${snap.docId}:${status.state}`}>
                {body}
              </BodyBoundary>
            </PageInsetProvider>
          </div>
        </main>
        {panelAllowed && panel === "toc" ? (
          <SidePanel title={t("tocTitle")} closeLabel={t("sidePanelClose")} onClose={closePanel} overlay={narrow}>
            <TableOfContents editor={editor} t={t} onNavigate={narrow ? closePanel : undefined} />
          </SidePanel>
        ) : null}
      </div>
    </div>
  );
}

export function App({ config }: { config: Partial<LaunchConfig> }) {
  const locale = currentLocale();
  const t = translator(locale);
  const profile = config.editor === undefined ? undefined : profileById(config.editor);
  const [session, setSession] = useState<Session | null>(null);
  const [loaded, setLoaded] = useState<{ profile: Profile; failed: boolean } | null>(null);
  const loadedHere = profile !== undefined && (profile.load === undefined || loaded?.profile === profile);
  const ready = config.fileId && config.sessionToken && profile && loadedHere && !loaded?.failed;
  useEffect(() => {
    if (!profile?.load) return;
    let live = true;
    profile.load().then(
      () => live && setLoaded({ profile, failed: false }),
      (error: unknown) => {
        console.error("profile load:", error);
        if (live) setLoaded({ profile, failed: true });
      },
    );
    return () => {
      live = false;
    };
  }, [profile]);
  useEffect(() => {
    document.documentElement.lang = locale;
    if (config.fileName) document.title = config.fileName;
  }, [locale, config.fileName]);
  useEffect(() => {
    if (!ready) return;
    const created = createSession(config as Config, profile);
    setSession(created);
    return () => {
      setSession(null);
      created.destroy();
    };
  }, [config, profile, ready]);

  if (!config.fileId || !config.sessionToken) return <p className="message" data-testid="no-session">{t("noSession")}</p>;
  if (!profile) return <p className="message" data-testid="unknown-editor">{t("unknownEditor", { editor: String(config.editor ?? "") })}</p>;
  if (loaded?.failed && loaded.profile === profile)
    return (
      <p className="message" role="alert" data-testid="crashed">
        {t("crashed")}{" "}
        <button type="button" className="bw-button bw-button-primary" onClick={() => location.reload()} data-testid="reload-button">
          {t("reloadButton")}
        </button>
      </p>
    );
  if (!session) return <p className="loading">{t("loading")}</p>;
  return <Connected config={config as Config} profile={profile} session={session} locale={locale} t={t} />;
}
