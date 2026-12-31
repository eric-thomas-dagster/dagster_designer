import IRREGULAR from './componentIds.json' with { type: 'json' };

// A component_type string is the fully-qualified Python class path
// (e.g. "stellantis_financial_services.components.ocr_extractor.component.OcrExtractorComponent"),
// not the short manifest id ("ocr_extractor") -- confirmed live: that's
// what install-via-cli returns (parsed straight from the written
// defs.yaml's `type:` field) for both a template_only install and a
// real saved instance, and it's what ends up on a saved
// ComponentInstance.component_type too. Family-membership checks
// (AGENTIC_PIPELINE_FAMILY, DOCUMENT_EXTRACTOR_FAMILY, ...) are all
// keyed by the short id, so they need this extracted first --
// comparing a short id against the raw component_type directly never
// matches anything real.
//
// Steps installed "as a package" (the default) have no id in their type at all: `dagster_community_components.
// OcrExtractorComponent`. Those used to pass through unchanged, so no guided screen ever recognised one.
const PACKAGE = 'dagster_community_components.';
const classOf = (componentType: string) => componentType.slice(componentType.lastIndexOf('.') + 1);

/** The id a class name's own words give: `OcrExtractorComponent` -> `ocr_extractor`. Right for most of the library. */
export const idFromWords = (cls: string): string =>
  cls.replace(/Component$/, '').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

// The rest, by class name. Starts as the list Designer ships with (scripts/componentIds.mjs writes it), then follows the library.
const ids = new Map<string, string>(Object.entries(IRREGULAR));

/** Takes the ids from the library's own list, so a part that is newer than Designer has the right one too. */
export function learnComponentIds(components?: { id?: string; component_type?: string | null }[]): void {
  for (const c of components ?? []) if (c.id && c.component_type?.startsWith(PACKAGE)) ids.set(classOf(c.component_type), c.id);
}

export function extractComponentId(componentType: string): string {
  const parts = componentType.split('.');
  const idx = parts.indexOf('components');
  if (idx >= 0 && idx + 1 < parts.length) return parts[idx + 1];
  if (componentType.startsWith(PACKAGE)) {
    const cls = classOf(componentType);
    return ids.get(cls) ?? idFromWords(cls);
  }
  // Already a short id, or a shape we don't recognize -- pass through
  // rather than guess further.
  return componentType;
}
