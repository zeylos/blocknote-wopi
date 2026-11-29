import type { ProfileFeatures } from "../types";

// Only what the codec writes and reads back. Underline, colours, alignment, and merged cells are dropped at save.
export const markdownFeatures: ProfileFeatures = {
  blockTypes: ["paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "quote", "codeBlock", "table", "divider"],
  headingLevels: [1, 2, 3, 4, 5, 6],
  styles: ["bold", "italic", "strike", "code"],
  links: true,
  tables: true,
  images: false,
  textColor: false,
  backgroundColor: false,
  textAlignment: false,
  childrenAllowedUnder: ["bulletListItem", "numberedListItem", "checkListItem", "quote", "footnoteDefinition"],
  menus: true,
};
