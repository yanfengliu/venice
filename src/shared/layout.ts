// Canonical layout types for historic Venice: real geometry derived from OpenStreetMap.
// Pure data interfaces with no Three.js or DOM imports.

export type SestiereId =
  | 'san-marco'
  | 'san-polo'
  | 'santa-croce'
  | 'dorsoduro'
  | 'cannaregio'
  | 'castello'
  | 'giudecca'
  | 'san-giorgio'
  | 'tronchetto';

export interface PolygonData {
  /** Flat [x0, y0, x1, y1, ...] counter-clockwise outer ring in local metres. */
  outer: number[];
  /** Optional clockwise hole rings. */
  holes?: number[][];
}

export interface IslandData {
  id: number;
  name?: string;
  sestiere: SestiereId;
  /** Ground elevation above Venetian tide datum (ZMPS), in metres. */
  elevation: number;
  poly: PolygonData;
}

export type SurfaceKind = 'campo' | 'park' | 'garden' | 'wood' | 'grass' | 'marina' | 'rail' | 'road' | 'industrial';

export interface Surface {
  kind: SurfaceKind;
  name?: string;
  elevation: number;
  poly: PolygonData;
}

export interface Land {
  /** [west, south, east, north] in local metres. */
  bounds: [number, number, number, number];
  islands: IslandData[];
  /** Closed water polygons (Grand Canal, internal rii, Arsenale basins) stencilled out of islands. */
  canalCutouts: PolygonData[];
  surfaces: Surface[];
  piers: number[][];
  /** Raised wooden walkways (passerelle) deployed in Acqua Alta. */
  passerelle: number[][];
}

export type CanalKind = 'lagoon' | 'giudecca' | 'grand' | 'main' | 'rio';

export interface CanalNode {
  id: number;
  x: number;
  y: number;
  kind: 'junction' | 'pier' | 'stazio' | 'wharf' | 'portal';
  name?: string;
}

export interface CanalEdge {
  id: number;
  a: number;
  b: number;
  /** Flat [x0, y0, ...] polyline from node a to node b. */
  pts: number[];
  length: number;
  width: number;
  depth: number;
  /** Vertical clearance under the lowest bridge along this edge, metres above ZMPS (99 = open sky). */
  clearance: number;
  /** Municipal speed limit in m/s. */
  speedLimit: number;
  kind: CanalKind;
  name?: string;
}

export interface Pier {
  id: string;
  name: string;
  x: number;
  y: number;
  canalNode: number;
  streetNode: number;
  sestiere: SestiereId;
  lines: string[];
  berths: number;
}

export interface Stazio {
  id: string;
  name: string;
  x: number;
  y: number;
  canalNode: number;
  streetNode: number;
  kind: 'gondola' | 'traghetto';
  pairCanalNode?: number;
  sestiere: SestiereId;
  capacity: number;
}

export interface Wharf {
  id: string;
  name: string;
  x: number;
  y: number;
  canalNode: number;
  streetNode: number;
  kind: 'hub' | 'market' | 'wharf' | 'waste';
  sestiere: SestiereId;
  berths: number;
}

export interface Canals {
  nodes: CanalNode[];
  edges: CanalEdge[];
  piers: Pier[];
  stazi: Stazio[];
  wharves: Wharf[];
  /** Flat [x, y, ...] coordinates of lagoon oak channel pilings (bricole). */
  bricole: number[];
  /** Flat [x, y, ...] coordinates of painted mooring poles (pali da casada) along Grand Canal. */
  mooringPoles: number[];
}

export type StreetKind = 'campo' | 'fondamenta' | 'calle' | 'bridge' | 'steps' | 'road';

export interface StreetEdge {
  a: number;
  b: number;
  length: number;
  width: number;
  kind: StreetKind;
  /** Minimum ground elevation along this edge, metres above ZMPS. */
  elevation: number;
  /** Whether elevated wooden passerelle keep this link passable during Acqua Alta. */
  passerella?: boolean;
}

export type BridgeStyle = 'rialto' | 'accademia' | 'scalzi' | 'costituzione' | 'stone' | 'iron' | 'wood';

export interface BridgeData {
  id: number;
  name?: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  arch: number;
  style: BridgeStyle;
}

export interface Portal {
  id: string;
  name: string;
  kind: 'rail' | 'bus' | 'garage' | 'ferry';
  x: number;
  y: number;
  streetNode: number;
  canalNode?: number;
  sestiere: SestiereId;
}

export interface Streets {
  /** Flat [x0, y0, elev0, x1, y1, elev1, ...] vertex table. */
  nodes: number[];
  edges: StreetEdge[];
  bridges: BridgeData[];
  portals: Portal[];
  /** Railway tracks approaching Santa Lucia and People Mover. */
  rails: number[][];
}

export type BuildingKind = 'palazzo' | 'house' | 'church' | 'campanile' | 'civic' | 'warehouse' | 'commercial';
export type RoofKind = 'pitched' | 'hip' | 'dome' | 'flat' | 'spire';
export type LandmarkId =
  | 'campanile-san-marco'
  | 'basilica-san-marco'
  | 'palazzo-ducale'
  | 'salute'
  | 'san-giorgio'
  | 'redentore'
  | 'frari'
  | 'san-giovanni-paolo'
  | 'santa-lucia'
  | 'fenice'
  | 'arsenale'
  /** A free-standing monumental column (San Marco's and San Todaro's on the Molo); the footprint is its stepped base and `h` the top of its capital. */
  | 'colonna';

export interface BuildingData {
  /** Flat [x0, y0, ...] counter-clockwise outer ring. */
  poly: number[];
  /** Optional flat clockwise inner courtyard hole rings. */
  holes?: number[][];
  /** Eave height in metres. */
  h: number;
  roof: RoofKind;
  /**
   * The cupolas the map marks on a domed church, flat [x, y, radius, ...] in metres: each is drawn where it
   * stands. A domed building without this list carries one dome over its middle.
   */
  domes?: number[];
  /** Palette tone index 0..15. */
  tone: number;
  kind: BuildingKind;
  sestiere: SestiereId;
  name?: string;
  landmark?: LandmarkId;
}

export interface BuildingsSection {
  buildings: BuildingData[];
}

export type BusinessKind = 'hotel' | 'restaurant' | 'bacaro' | 'cafe' | 'market' | 'artisan' | 'grocery' | 'museum' | 'hospital';

export interface BusinessSite {
  id: string;
  name: string;
  kind: BusinessKind;
  x: number;
  y: number;
  sestiere: SestiereId;
  /** Seated, room, or visitor capacity. */
  capacity: number;
  /** 1 = budget/local, 2 = standard, 3 = upscale/luxury. */
  priceTier: 1 | 2 | 3;
  wharfId: string;
  streetNode: number;
}

export interface CampoPlace {
  id: string;
  name: string;
  x: number;
  y: number;
  radius: number;
  elevation: number;
  sestiere: SestiereId;
  streetNode: number;
}

export interface Places {
  businesses: BusinessSite[];
  campi: CampoPlace[];
  /** Flat [x, y, ...] coordinates of Venetian harbour and campo lanterns. */
  lamps: number[];
  /** Flat [x, y, ...] coordinates of trees in parks and gardens. */
  trees: number[];
}

export interface Provenance {
  source: string;
  license: string;
  attribution: string;
  osmBase: string;
  bbox: [number, number, number, number];
  origin: { lat: number; lon: number };
  themes: Record<
    string,
    {
      query: string;
      elements: number;
      bytes: number;
      sha256: string;
      fetchedAt: string;
      endpoint: string;
    }
  >;
  generatedBy: string;
}

export const LAYOUT_FILES = ['land', 'canals', 'streets', 'buildings-w', 'buildings-e', 'places'] as const;
export type LayoutSection = (typeof LAYOUT_FILES)[number];

export interface RawLayout {
  land: Land;
  canals: Canals;
  streets: Streets;
  'buildings-w': BuildingsSection;
  'buildings-e': BuildingsSection;
  places: Places;
}

export interface Layout {
  land: Land;
  canals: Canals;
  streets: Streets;
  buildings: BuildingData[];
  places: Places;
}
