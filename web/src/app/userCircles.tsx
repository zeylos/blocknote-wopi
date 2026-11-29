import type { ShellUser } from "./session";
import type { Translate } from "./i18n";

const MAX_CIRCLES = 4;
const DARK_TEXT = "#1f2328";

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function firstCharacter(word: string): string {
  if (segmenter) return segmenter.segment(word)[Symbol.iterator]().next().value?.segment ?? "";
  return Array.from(word)[0] ?? "";
}

/** One or two capital letters: the first letter of the first word and of the last word. */
export function initials(name: string): string {
  const words = name.normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = firstCharacter(words[0]!);
  const last = words.length > 1 ? firstCharacter(words[words.length - 1]!) : "";
  return (first + last).toLocaleUpperCase();
}

function channel(value: number): number {
  const v = value / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** White text on a dark colour and dark text on a light colour. A colour that is not a hex code gets white. */
export function textOn(colour: string): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(colour.trim())?.[1];
  if (!hex) return "#ffffff";
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => channel(parseInt(full.slice(i, i + 2), 16)));
  const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  // The ratio with white is 1.05 / (L + 0.05). It must be 4.5 or more.
  return 1.05 / (luminance + 0.05) >= 4.5 ? "#ffffff" : DARK_TEXT;
}

export function UserCircles({ users, t }: { users: readonly ShellUser[]; t: Translate }) {
  const shown = users.slice(0, MAX_CIRCLES);
  const rest = users.slice(shown.length);
  const restNames = rest.map((user) => user.name).join(", ");
  return (
    <ul className="users" data-testid="users" aria-label={t("usersLabel")}>
      {users.length === 0 && <li className="visually-hidden" data-testid="users-none">{t("onlyYou")}</li>}
      {shown.map((user) => (
        <li key={user.id} className="user" data-testid="user" title={user.name}>
          <span className="user-circle" aria-hidden="true" data-initials={initials(user.name)} style={{ backgroundColor: user.colour, color: textOn(user.colour) }} />
          <span className="visually-hidden">{user.name}</span>
        </li>
      ))}
      {rest.length > 0 && (
        <li className="user" data-testid="users-more" title={restNames}>
          <span className="user-circle user-circle-more" aria-hidden="true" data-initials={`+${rest.length}`} />
          <span className="visually-hidden">{rest.length === 1 ? t("usersMoreOne", { names: restNames }) : t("usersMore", { count: String(rest.length), names: restNames })}</span>
        </li>
      )}
    </ul>
  );
}
