import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import { useEffect, useState } from "react";
import type { Profile } from "../profiles";
import { profileDictionary, profileViewEditorOptions, profileViewProps } from "./editorOptions";
import type { Locale, Translate } from "./i18n";
import { refusalKey } from "./i18n";
import { LinkGuard } from "./LinkGuard";
import { useEditorInset } from "./pageInset";
import type { AssetClient } from "./assets";
import { fetchFileBytes, fileRefusalCode, parseFile, parseTimeoutOf, type Config, type ParseFile } from "./session";

type Loaded =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "text"; text: string; code: string }
  | { kind: "refusal"; code: string }
  | { kind: "blocks"; blocks: unknown[] };

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);

function useFileText(config: Config): Loaded {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  useEffect(() => {
    const ctrl = new AbortController();
    fetchFileBytes(config, ctrl.signal).then(
      (bytes) => setState({ kind: "text", text: decode(bytes), code: "" }),
      (error: unknown) => {
        const code = fileRefusalCode(error);
        if (!ctrl.signal.aborted) setState(code === null ? { kind: "failed" } : { kind: "refusal", code });
      },
    );
    return () => ctrl.abort();
  }, [config]);
  return state;
}

function useParsedFile(config: Config, profile: Profile, parse: ParseFile): Loaded {
  const [state, setState] = useState<Loaded>({ kind: "loading" });
  useEffect(() => {
    const ctrl = new AbortController();
    fetchFileBytes(config, ctrl.signal)
      .then(async (bytes) => {
        const result = await parse(profile, bytes, { timeoutMs: parseTimeoutOf(config), signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        setState(result.ok ? { kind: "blocks", blocks: result.blocks } : { kind: "text", text: decode(bytes), code: result.error.code });
      })
      .catch((error: unknown) => {
        const code = fileRefusalCode(error);
        if (!ctrl.signal.aborted) setState(code === null ? { kind: "failed" } : { kind: "refusal", code });
      });
    return () => ctrl.abort();
  }, [config, profile, parse]);
  return state;
}

function BlocksView({ profile, blocks, locale, assets }: { profile: Profile; blocks: unknown[]; locale: Locale; assets?: AssetClient }) {
  useEditorInset();
  const editor = useCreateBlockNote({ ...profileViewEditorOptions(profile, { help: false, assets }), initialContent: (blocks.length > 0 ? blocks : undefined) as never, dictionary: profileDictionary(profile, locale) } as never, []);
  return (
    <LinkGuard>
      <div className="drop-scope" data-profile={profile.id}>
        <BlockNoteView editor={editor as never} editable={false} theme="light" formattingToolbar={false} slashMenu={false} sideMenu={false} linkToolbar={false} {...profileViewProps(profile.features)} />
      </div>
    </LinkGuard>
  );
}

interface Props {
  config: Config;
  profile: Profile;
  locale: Locale;
  t: Translate;
}

function RefusedBody({ file, code, t, disconnected = false }: { file: Loaded; code: string; t: Translate; disconnected?: boolean }) {
  const noText = file.kind === "refusal";
  return (
    <LinkGuard>
      <section className="refused" data-testid="refused">
        <p className="refused-message" role="status" data-testid="refused-message">
          <strong>{t(noText ? "notOpenedTitle" : "refusedTitle")}</strong> {t(refusalKey(code))} {t("refusedKept")}
        </p>
        {disconnected && (
          <p className="refused-message" data-testid="local-notice">
            {t("localNotConnected")}
          </p>
        )}
        {noText ? null : file.kind === "text" ? (
          <pre className="refused-text" data-testid="refused-text">
            {file.text}
          </pre>
        ) : (
          <p>{file.kind === "failed" ? t("refusedLoadFailed") : t("loading")}</p>
        )}
      </section>
    </LinkGuard>
  );
}

/** The file text for a file that the profile refuses. No parse, no editor, no write. */
export function RefusedView({ config, t, code }: Props & { code: string }) {
  return <RefusedBody file={useFileText(config)} code={code} t={t} />;
}

/** The file text for a page that cannot convert the file. The page has left the room, so the text is the file as it was at the load. */
export function LocalView({ t, code, text }: { t: Translate; code: string; text: string | null }) {
  return <RefusedBody file={text === null ? { kind: "refusal", code } : { kind: "text", text, code }} code={code} t={t} disconnected={text !== null} />;
}

/** The file for a reader while no writer has opened the room. The reader sees the file as it is on the host. */
export function SoloView({ config, profile, locale, t, parse = parseFile, assets }: Props & { parse?: ParseFile; assets?: AssetClient }) {
  const file = useParsedFile(config, profile, parse);
  if (file.kind === "blocks") return <BlocksView profile={profile} blocks={file.blocks} locale={locale} assets={assets} />;
  return <RefusedBody file={file} code={file.kind === "text" || file.kind === "refusal" ? file.code : ""} t={t} />;
}
