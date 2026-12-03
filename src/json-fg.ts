/**
 * Converts OneMap search results to a JSON-FG FeatureCollection
 * (OGC 21-045r1, JSON-FG 1.0.0), using the "JSON-FG plus" pattern:
 * - `place` holds OneMap's native SVY21 point (EPSG:3414)
 * - `geometry` holds the WGS 84 equivalent, for readers that only know GeoJSON
 */

export const JSONFG_CORE = 'http://www.opengis.net/spec/json-fg-1/1.0/conf/core'
export const JSONFG_PLUS_PROFILE = 'http://www.opengis.net/def/profile/OGC/0/jsonfg-plus'
export const SVY21_CRS = 'http://www.opengis.net/def/crs/EPSG/0/3414'

export interface Point {
  type: 'Point'
  coordinates: [number, number]
}

export interface JsonFgFeature {
  type: 'Feature'
  /** WGS 84, as [longitude, latitude]. */
  geometry: Point | null
  /** SVY21 (EPSG:3414), in that CRS's axis order: [northing, easting]. */
  place: Point | null
  /** The OneMap result, unchanged. */
  properties: Record<string, unknown>
}

export interface Link {
  rel: string
  href: string
  type?: string
}

export interface JsonFgFeatureCollection {
  type: 'FeatureCollection'
  conformsTo: string[]
  coordRefSys: string
  numberMatched: number
  numberReturned: number
  links: Link[]
  features: JsonFgFeature[]
}

/** Builds the URL of a given page of the same search. */
export type PageLink = (pageNum: number) => string

/** OneMap returns coordinates as strings, and "NIL" for missing values. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function point(first: unknown, second: unknown): Point | null {
  const a = toNumber(first)
  const b = toNumber(second)
  return a === undefined || b === undefined ? null : { type: 'Point', coordinates: [a, b] }
}

function toFeature(result: Record<string, unknown>): JsonFgFeature {
  return {
    type: 'Feature',
    // Older OneMap responses spell it LONGTITUDE.
    geometry: point(result.LONGITUDE ?? result.LONGTITUDE, result.LATITUDE),
    // EPSG:3414 is defined northing first: Y is northing, X is easting.
    place: point(result.Y, result.X),
    properties: result,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Converts a OneMap search payload to a JSON-FG FeatureCollection.
 * An undefined payload (no usable result) becomes an empty collection.
 * Throws if the payload is not a recognisable OneMap search result.
 */
export function toJsonFg(
  payload: string | undefined,
  pageLink: PageLink,
  requestedPage = 1,
): JsonFgFeatureCollection {
  let results: Record<string, unknown>[] = []
  let found = 0
  let pageNum = requestedPage
  let totalNumPages = 0

  if (payload !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      throw new Error('Unexpected OneMap response: not JSON')
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
      throw new Error('Unexpected OneMap response: no results array')
    }
    results = parsed.results.filter(isRecord)
    found = toNumber(parsed.found) ?? results.length
    pageNum = toNumber(parsed.pageNum) ?? requestedPage
    totalNumPages = toNumber(parsed.totalNumPages) ?? 0
  }

  const links: Link[] = [
    { rel: 'profile', href: JSONFG_PLUS_PROFILE },
    { rel: 'self', href: pageLink(pageNum), type: 'application/geo+json' },
  ]
  if (pageNum > 1) {
    links.push({ rel: 'prev', href: pageLink(pageNum - 1), type: 'application/geo+json' })
  }
  if (pageNum < totalNumPages) {
    links.push({ rel: 'next', href: pageLink(pageNum + 1), type: 'application/geo+json' })
  }

  return {
    type: 'FeatureCollection',
    conformsTo: [JSONFG_CORE],
    coordRefSys: SVY21_CRS,
    numberMatched: found,
    numberReturned: results.length,
    links,
    features: results.map(toFeature),
  }
}
