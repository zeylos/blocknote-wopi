import { DeleteLinkButton, EditLinkButton, LinkToolbar, useComponentsContext, useDictionary, type LinkToolbarProps } from "@blocknote/react";
import { isOpenableLink, openLink } from "./links";

const OPEN_ICON = (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
    <path d="M10 6v2H5v11h11v-5h2v7H3V6h7Zm11-3v8h-2V6.4l-9.3 9.3-1.4-1.4L17.6 5H13V3h8Z" />
  </svg>
);

/** The open button of the link toolbar. It follows the same rule as a click: only a permitted address opens. */
export function OpenLinkButton({ url }: { url: string }) {
  const Components = useComponentsContext()!;
  const dict = useDictionary();
  const label = dict.link_toolbar.open.tooltip;
  return (
    <Components.LinkToolbar.Button
      className="bn-button"
      mainTooltip={label}
      label={label}
      isSelected={false}
      isDisabled={!isOpenableLink(url)}
      onClick={() => openLink(url)}
      icon={OPEN_ICON}
    />
  );
}

/** The link toolbar of BlockNote, with our open button instead of the one that calls `window.open` with the raw address. */
export function GuardedLinkToolbar(props: LinkToolbarProps) {
  return (
    <LinkToolbar {...props}>
      <EditLinkButton url={props.url} text={props.text} range={props.range} setToolbarOpen={props.setToolbarOpen} setToolbarPositionFrozen={props.setToolbarPositionFrozen} />
      <OpenLinkButton url={props.url} />
      <DeleteLinkButton range={props.range} setToolbarOpen={props.setToolbarOpen} />
    </LinkToolbar>
  );
}
