import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSONFG_CORE, JSONFG_PLUS_PROFILE, SVY21_CRS, toJsonFg } from '../json-fg.ts'

const SANDS_EXPO = {
  SEARCHVAL: 'SANDS EXPO AND CONVENTION CENTRE',
  X: '30791.95647611376',
  Y: '29426.49351353012',
  LATITUDE: '1.282397137717063',
  LONGITUDE: '103.8584053916593',
}

const pageLink = (page: number) => `https://pcp.test/search?searchVal=x&f=jsonfg&pageNum=${page}`

function payload(body: Record<string, unknown>): string {
  return JSON.stringify({ found: 1, totalNumPages: 1, pageNum: 1, ...body })
}

test('wraps results in a JSON-FG FeatureCollection declaring Core and SVY21', () => {
  const fc = toJsonFg(payload({ results: [SANDS_EXPO] }), pageLink)

  assert.equal(fc.type, 'FeatureCollection')
  assert.deepEqual(fc.conformsTo, [JSONFG_CORE])
  assert.equal(fc.coordRefSys, SVY21_CRS)
  assert.equal(fc.numberMatched, 1)
  assert.equal(fc.numberReturned, 1)
  assert.equal(fc.features.length, 1)
})

test('geometry is WGS 84 as [longitude, latitude], parsed from strings', () => {
  const [feature] = toJsonFg(payload({ results: [SANDS_EXPO] }), pageLink).features

  assert.deepEqual(feature.geometry, {
    type: 'Point',
    coordinates: [103.8584053916593, 1.282397137717063],
  })
})

test('place is SVY21 in EPSG:3414 axis order: [northing (Y), easting (X)]', () => {
  const [feature] = toJsonFg(payload({ results: [SANDS_EXPO] }), pageLink).features

  assert.deepEqual(feature.place, {
    type: 'Point',
    coordinates: [29426.49351353012, 30791.95647611376],
  })
})

test('properties carry the OneMap result unchanged', () => {
  const [feature] = toJsonFg(payload({ results: [SANDS_EXPO] }), pageLink).features
  assert.deepEqual(feature.properties, SANDS_EXPO)
})

test('falls back to the legacy LONGTITUDE spelling', () => {
  const { LONGITUDE, ...rest } = SANDS_EXPO
  const [feature] = toJsonFg(
    payload({ results: [{ ...rest, LONGTITUDE: LONGITUDE }] }),
    pageLink,
  ).features

  assert.deepEqual(feature.geometry?.coordinates, [103.8584053916593, 1.282397137717063])
})

test('accepts numeric coordinates as well as strings', () => {
  const [feature] = toJsonFg(
    payload({ results: [{ X: 1, Y: 2, LATITUDE: 1.3, LONGITUDE: 103.8 }] }),
    pageLink,
  ).features

  assert.deepEqual(feature.geometry?.coordinates, [103.8, 1.3])
  assert.deepEqual(feature.place?.coordinates, [2, 1])
})

test('missing, NIL, empty or non-numeric coordinates give a null geometry or place', () => {
  const results = [
    { SEARCHVAL: 'no coordinates' },
    { X: 'NIL', Y: 'NIL', LATITUDE: 'NIL', LONGITUDE: 'NIL' },
    { X: ' ', Y: '', LATITUDE: '1.3', LONGITUDE: '' },
    { X: true, Y: null, LATITUDE: {}, LONGITUDE: [] },
  ]
  const fc = toJsonFg(payload({ found: results.length, results }), pageLink)

  for (const feature of fc.features) {
    assert.equal(feature.geometry, null, JSON.stringify(feature.properties))
    assert.equal(feature.place, null, JSON.stringify(feature.properties))
  }
})

test('numbers that overflow to Infinity when parsed give a null geometry or place', () => {
  // JSON.parse turns out-of-range literals like 1e999 into Infinity.
  const raw = '{"found":1,"results":[{"X":1e999,"Y":1,"LATITUDE":-1e999,"LONGITUDE":103.8}]}'
  const [feature] = toJsonFg(raw, pageLink).features

  assert.equal(feature.geometry, null)
  assert.equal(feature.place, null)
})

test('geometry and place are independent: either can be present without the other', () => {
  const fc = toJsonFg(
    payload({
      found: 2,
      results: [
        { X: '1', Y: '2', LATITUDE: 'NIL', LONGITUDE: 'NIL' },
        { X: 'NIL', Y: 'NIL', LATITUDE: '1.3', LONGITUDE: '103.8' },
      ],
    }),
    pageLink,
  )

  assert.equal(fc.features[0].geometry, null)
  assert.deepEqual(fc.features[0].place?.coordinates, [2, 1])
  assert.deepEqual(fc.features[1].geometry?.coordinates, [103.8, 1.3])
  assert.equal(fc.features[1].place, null)
})

test('an undefined payload becomes an empty collection', () => {
  const fc = toJsonFg(undefined, pageLink, 2)

  assert.equal(fc.numberMatched, 0)
  assert.equal(fc.numberReturned, 0)
  assert.deepEqual(fc.features, [])
  assert.deepEqual(fc.conformsTo, [JSONFG_CORE])
  assert.deepEqual(
    fc.links.map((l) => l.rel),
    ['profile', 'self', 'prev'],
  )
})

test('links declare the JSON-FG plus profile and page through results', () => {
  const linksFor = (pageNum: number) =>
    toJsonFg(payload({ found: 25, totalNumPages: 3, pageNum, results: [SANDS_EXPO] }), pageLink)
      .links

  assert.deepEqual(linksFor(1), [
    { rel: 'profile', href: JSONFG_PLUS_PROFILE },
    { rel: 'self', href: pageLink(1), type: 'application/geo+json' },
    { rel: 'next', href: pageLink(2), type: 'application/geo+json' },
  ])
  assert.deepEqual(
    linksFor(2).map((l) => `${l.rel}:${l.href.at(-1)}`),
    ['profile:s', 'self:2', 'prev:1', 'next:3'],
  )
  assert.deepEqual(
    linksFor(3).map((l) => l.rel),
    ['profile', 'self', 'prev'],
  )
})

test('numberMatched is OneMap’s total, numberReturned is this page’s count', () => {
  const fc = toJsonFg(
    payload({ found: 25, totalNumPages: 3, results: [SANDS_EXPO, SANDS_EXPO] }),
    pageLink,
  )

  assert.equal(fc.numberMatched, 25)
  assert.equal(fc.numberReturned, 2)
})

test('falls back sensibly when found, pageNum or totalNumPages are missing', () => {
  const fc = toJsonFg(JSON.stringify({ results: [SANDS_EXPO, SANDS_EXPO] }), pageLink, 4)

  assert.equal(fc.numberMatched, 2)
  assert.deepEqual(
    fc.links.map((l) => l.rel),
    ['profile', 'self', 'prev'],
  )
  assert.equal(fc.links[1].href, pageLink(4))
})

test('non-object entries in results are skipped', () => {
  const fc = toJsonFg(payload({ found: 3, results: [SANDS_EXPO, null, 'oops'] }), pageLink)
  assert.equal(fc.numberReturned, 1)
})

test('throws on a payload that is not a OneMap search result', () => {
  assert.throws(() => toJsonFg('not json', pageLink), /not JSON/)
  for (const bad of ['null', '[]', '{}', '{"results":{}}']) {
    assert.throws(() => toJsonFg(bad, pageLink), /no results array/, bad)
  }
})
