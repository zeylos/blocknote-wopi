import { locales as diagramLocales } from "@blocknote/diagram-block";
import { locales as mathLocales } from "@blocknote/math-block";
import type { CalloutLabels } from "./callout";

export interface CalloutDictionary extends CalloutLabels {
  slash_menu: { title: string; subtext: string; aliases: string[]; group: string };
}

const en: CalloutDictionary = {
  slash_menu: { title: "Callout", subtext: "A highlighted note with an emoji", aliases: ["callout", "note", "info", "warning", "alert"], group: "Basic blocks" },
  emoji: "Change the emoji",
  colour: "Background colour",
  colours: { default: "Default", gray: "Gray", brown: "Brown", red: "Red", orange: "Orange", yellow: "Yellow", green: "Green", blue: "Blue", purple: "Purple", pink: "Pink" },
};

const fr: CalloutDictionary = {
  slash_menu: { title: "Encadré", subtext: "Une note mise en valeur avec un emoji", aliases: ["encadré", "callout", "note", "info", "avertissement", "alerte"], group: "Blocs de base" },
  emoji: "Changer l'emoji",
  colour: "Couleur de fond",
  colours: { default: "Par défaut", gray: "Gris", brown: "Marron", red: "Rouge", orange: "Orange", yellow: "Jaune", green: "Vert", blue: "Bleu", purple: "Violet", pink: "Rose" },
};

const callouts = { en, fr } as const;

export interface ImageDictionary {
  missing: string;
  preview: string;
  previewOpen: string;
  previewClose: string;
}
const images = {
  en: { missing: "Missing image", preview: "Image preview", previewOpen: "Open the image in a larger view", previewClose: "Close" },
  fr: { missing: "Image introuvable", preview: "Aperçu de l'image", previewOpen: "Ouvrir l'image en plus grand", previewClose: "Fermer" },
} as const satisfies Record<"en" | "fr", ImageDictionary>;

export interface MediaDictionary {
  play: string;
  download: string;
  loading: string;
  cannotPlayVideo: string;
  cannotPlayAudio: string;
  cannotShowFile: string;
  video: string;
  audio: string;
  file: string;
}
const medias = {
  en: {
    play: "Play",
    download: "Download",
    loading: "Loading...",
    cannotPlayVideo: "This video cannot be played here.",
    cannotPlayAudio: "This audio cannot be played here.",
    cannotShowFile: "This file cannot be downloaded here.",
    video: "Video",
    audio: "Audio",
    file: "File",
  },
  fr: {
    play: "Lire",
    download: "Télécharger",
    loading: "Chargement...",
    cannotPlayVideo: "Cette vidéo ne peut pas être lue ici.",
    cannotPlayAudio: "Cet audio ne peut pas être lu ici.",
    cannotShowFile: "Ce fichier ne peut pas être téléchargé ici.",
    video: "Vidéo",
    audio: "Audio",
    file: "Fichier",
  },
} as const satisfies Record<"en" | "fr", MediaDictionary>;

export interface GuardDictionary {
  formulaLarge: string;
  formulaMacro: string;
  formulaBroken: string;
  formulaSlow: string;
  formulaBudget: string;
  formulaUnavailable: string;
  diagramLarge: string;
  diagramImage: string;
  diagramConfig: string;
  diagramHeavy: string;
  diagramType: string;
  diagramBroken: string;
  diagramNodeData: string;
  diagramTrip: string;
  diagramNoStore: string;
  diagramSlow: string;
  diagramDraw: string;
  diagramDrawAll: string;
}
const guards = {
  en: {
    formulaLarge: "This formula is too large to show",
    formulaMacro: "This formula defines a macro. The page does not draw it.",
    formulaBroken: "This formula cannot be shown",
    formulaSlow: "This formula takes too long to draw. The page shows it as text.",
    formulaBudget: "The page shows too many formulas. This one is shown as text.",
    formulaUnavailable: "This browser cannot draw formulas. This one is shown as text.",
    diagramLarge: "This diagram is too large to show",
    diagramImage: "This diagram asks for an image or a file. The page does not draw it",
    diagramConfig: "This diagram has a configuration block with a key or a value that the page does not accept. The page does not draw it",
    diagramHeavy: "This diagram has more links, nodes, blocks, sets, bits, tasks, days, or levels than the page draws. The page does not draw it",
    diagramType: "The page does not draw this type of diagram",
    diagramBroken: "This diagram cannot be shown",
    diagramNodeData: "This diagram has node data that the page does not accept. The page does not draw it",
    diagramTrip: "The diagrams of this document are slow, and a draw can freeze the page. The page does not draw them by itself. A draw that you ask for can freeze the page again.",
    diagramNoStore: "This browser cannot store a safety mark, and a draw can freeze the page. The page does not draw diagrams by itself.",
    diagramSlow: "This diagram takes too long to draw. The page stopped to wait for it.",
    diagramDraw: "Draw this diagram",
    diagramDrawAll: "Draw the diagrams of this document again",
  },
  fr: {
    formulaLarge: "Cette formule est trop grande pour être affichée",
    formulaMacro: "Cette formule définit une macro. La page ne la dessine pas.",
    formulaBroken: "Cette formule ne peut pas être affichée",
    formulaSlow: "Cette formule est trop longue à dessiner. La page l'affiche comme texte.",
    formulaBudget: "La page affiche trop de formules. Celle-ci est affichée comme texte.",
    formulaUnavailable: "Ce navigateur ne peut pas dessiner les formules. Celle-ci est affichée comme texte.",
    diagramLarge: "Ce diagramme est trop grand pour être affiché",
    diagramImage: "Ce diagramme demande une image ou un fichier. La page ne le dessine pas",
    diagramConfig: "Ce diagramme a un bloc de configuration avec une clé ou une valeur que la page n'accepte pas. La page ne le dessine pas",
    diagramHeavy: "Ce diagramme a plus de liens, de nœuds, de blocs, d'ensembles, de bits, de tâches, de jours ou de niveaux que la page n'en dessine. La page ne le dessine pas",
    diagramType: "La page ne dessine pas ce type de diagramme",
    diagramBroken: "Ce diagramme ne peut pas être affiché",
    diagramNodeData: "Ce diagramme a des données de nœud que la page n'accepte pas. La page ne le dessine pas",
    diagramTrip: "Les diagrammes de ce document sont lents, et un dessin peut figer la page. La page ne les dessine pas d'elle-même. Un dessin que vous demandez peut de nouveau figer la page.",
    diagramNoStore: "Ce navigateur ne peut pas enregistrer de repère de sécurité, et un dessin peut figer la page. La page ne dessine pas les diagrammes d'elle-même.",
    diagramSlow: "Ce diagramme est trop long à dessiner. La page a cessé de l'attendre.",
    diagramDraw: "Dessiner ce diagramme",
    diagramDrawAll: "Dessiner de nouveau les diagrammes de ce document",
  },
} as const satisfies Record<"en" | "fr", GuardDictionary>;

/** The sections that the editor dictionary needs for the callout, the images, the math blocks, the diagram block, and the guards. */
export function docsDictionary(locale: "en" | "fr") {
  return { callout: callouts[locale], image: images[locale], media: medias[locale], math: mathLocales[locale], diagram: diagramLocales[locale], guard: guards[locale] };
}

export const guardLabelsOf = (editor: { dictionary: unknown }): GuardDictionary => (editor.dictionary as { guard?: GuardDictionary }).guard ?? guards.en;

export const calloutLabelsOf = (editor: { dictionary: unknown }): CalloutLabels => (editor.dictionary as { callout?: CalloutDictionary }).callout ?? en;
export const calloutDictionaryOf = calloutLabelsOf as (editor: { dictionary: unknown }) => CalloutDictionary;

export const imageLabelsOf = (editor: { dictionary: unknown }): ImageDictionary => (editor.dictionary as { image?: ImageDictionary }).image ?? images.en;

export const mediaLabelsOf = (editor: { dictionary: unknown }): MediaDictionary => (editor.dictionary as { media?: MediaDictionary }).media ?? medias.en;
