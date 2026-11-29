export type Props = Record<string, unknown>;
export type Styles = Record<string, boolean | string>;

export interface TextRun {
  type: "text";
  text: string;
  styles: Styles;
}

export interface LinkItem {
  type: "link";
  href: string;
  content: TextRun[];
}

export interface LinkReferenceItem {
  type: "linkReference";
  props: Props;
  content: TextRun[];
}

export interface AtomItem {
  type: string;
  props: Props;
}

export type InlineItem = TextRun | LinkItem | LinkReferenceItem | AtomItem;

export interface TableCell {
  type: "tableCell";
  props: Props;
  content: InlineItem[];
}

export interface TableContent {
  type: "tableContent";
  headerRows: number;
  rows: { cells: TableCell[] }[];
}

export interface MdBlock {
  type: string;
  props?: Props;
  content?: InlineItem[] | TableContent;
  children?: MdBlock[];
  id?: string;
}

export const isText = (item: InlineItem | string): item is TextRun => typeof item !== "string" && item.type === "text";
export const isLink = (item: InlineItem): item is LinkItem => item.type === "link" && "href" in item;
export const isLinkReference = (item: InlineItem): item is LinkReferenceItem =>
  item.type === "linkReference" && "content" in item;
