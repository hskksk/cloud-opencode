export const MESSAGE_MEDIA_TYPES = ['application/json', 'text/event-stream'] as const;
export const EVENT_MEDIA_TYPES = ['text/event-stream'] as const;

export type SupportedMediaType = 'application/json' | 'text/event-stream';

export interface MediaRange {
  readonly type: string;
  readonly subtype: string;
  readonly q: number;
  readonly specificity: number;
  readonly position: number;
}

export type AcceptNegotiationResult<T extends SupportedMediaType> =
  | { readonly ok: true; readonly mediaType: T }
  | { readonly ok: false; readonly code: 'NOT_ACCEPTABLE' };

function parseQuality(params: readonly string[]): number {
  for (const param of params) {
    const [rawKey, rawValue] = param.split('=', 2);
    if (rawKey === undefined || rawValue === undefined) continue;
    if (rawKey.trim().toLowerCase() !== 'q') continue;
    const value = Number(rawValue.trim().replace(/^"|"$/g, ''));
    if (!Number.isFinite(value) || value < 0 || value > 1) return 0;
    return value;
  }
  return 1;
}

export function parseAcceptHeader(header: string | null | undefined): MediaRange[] {
  if (header === null || header === undefined || header.trim().length === 0) {
    return [];
  }
  const ranges: MediaRange[] = [];
  const entries = header.split(',');
  for (let index = 0; index < entries.length; index += 1) {
    const rawEntry = entries[index];
    if (rawEntry === undefined) continue;
    const parts = rawEntry.split(';').map((part) => part.trim());
    const media = parts[0];
    if (!media) continue;
    const slash = media.indexOf('/');
    if (slash <= 0 || slash === media.length - 1) continue;
    const type = media.slice(0, slash).trim().toLowerCase();
    const subtype = media
      .slice(slash + 1)
      .trim()
      .toLowerCase();
    if (!type || !subtype) continue;
    const q = parseQuality(parts.slice(1));
    let specificity = 0;
    if (type === '*' && subtype === '*') specificity = 1;
    else if (type !== '*' && subtype === '*') specificity = 2;
    else if (type !== '*' && subtype !== '*') specificity = 3;
    ranges.push({ type, subtype, q, specificity, position: index });
  }
  return ranges;
}

function rangeMatches(range: MediaRange, mediaType: SupportedMediaType): boolean {
  const slash = mediaType.indexOf('/');
  const type = mediaType.slice(0, slash);
  const subtype = mediaType.slice(slash + 1);
  if (range.type === '*' && range.subtype === '*') return true;
  if (range.type !== type) return false;
  return range.subtype === '*' || range.subtype === subtype;
}

/**
 * Negotiate Accept against an ordered list of supported representations.
 * The highest quality wins; ties use the supported order (callers put JSON
 * first for POST /messages, SSE first for event streams). A more specific
 * media range overrides a wildcard for the same representation.
 */
export function negotiateAccept<T extends SupportedMediaType>(
  header: string | null | undefined,
  supported: readonly T[],
  options: { defaultMediaType?: T } = {},
): AcceptNegotiationResult<T> {
  if (header === null || header === undefined || header.trim().length === 0) {
    const fallback = options.defaultMediaType ?? supported[0];
    if (fallback === undefined) return { ok: false, code: 'NOT_ACCEPTABLE' };
    return { ok: true, mediaType: fallback };
  }
  const ranges = parseAcceptHeader(header);
  if (ranges.length === 0) {
    return { ok: false, code: 'NOT_ACCEPTABLE' };
  }

  let best: { mediaType: T; q: number; matchedPosition: number } | null = null;
  for (let supportedIndex = 0; supportedIndex < supported.length; supportedIndex += 1) {
    const mediaType = supported[supportedIndex];
    if (mediaType === undefined) continue;
    let selected: MediaRange | null = null;
    for (const range of ranges) {
      if (!rangeMatches(range, mediaType)) continue;
      if (selected === null) {
        selected = range;
        continue;
      }
      if (range.specificity > selected.specificity) {
        selected = range;
      } else if (range.specificity === selected.specificity) {
        if (range.q > selected.q) {
          selected = range;
        } else if (range.q === selected.q && range.position < selected.position) {
          selected = range;
        }
      }
    }
    if (selected === null || selected.q <= 0) continue;
    if (
      best === null ||
      selected.q > best.q ||
      (selected.q === best.q && supportedIndex < supported.indexOf(best.mediaType))
    ) {
      best = { mediaType, q: selected.q, matchedPosition: selected.position };
    }
  }
  if (best === null) {
    return { ok: false, code: 'NOT_ACCEPTABLE' };
  }
  return { ok: true, mediaType: best.mediaType };
}

export function negotiateMessageAccept(
  header: string | null | undefined,
): AcceptNegotiationResult<SupportedMediaType> {
  return negotiateAccept(header, MESSAGE_MEDIA_TYPES, { defaultMediaType: 'application/json' });
}

export function negotiateEventAccept(
  header: string | null | undefined,
): AcceptNegotiationResult<'text/event-stream'> {
  const result = negotiateAccept(header, EVENT_MEDIA_TYPES, {
    defaultMediaType: 'text/event-stream',
  });
  if (!result.ok) return result;
  return { ok: true, mediaType: 'text/event-stream' };
}
