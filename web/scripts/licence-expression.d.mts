export const PERMITTED: readonly string[];
export const PERMITTED_EXCEPTIONS: readonly string[];
export function acceptable(expression: string, extra?: readonly string[]): boolean;
export function normalisedLicenceText(text: string): string;
export function digestOf(text: string): string;
export const LICENCE_FILE_ENTRIES: readonly { name: string; versionPattern: RegExp; licence: string; file: string; sha256: string }[];
export function licenceFromFile(name: string, version: string, fileText: string | null): string | null;
export const LICENCE_CORRECTIONS: readonly {
  name: string;
  versionPattern: RegExp;
  declared: string;
  licence: string;
  permits: readonly string[];
  files: readonly { file: string; lines?: readonly [number, number]; sha256: string }[];
}[];
export function correctedLicence(name: string, version: string, declared: string, readFile: (file: string) => string | null): string | null;
