// Initial seed routes (mirrors mocks/data/seed.ts in the app).
// Loaded only if KV is empty.

import type { Route } from './types.ts';

export const seedRoutes: Route[] = [
  {
    id: 'r-madrid-5',
    name: 'Línea 5 — Centro ↔ Aeropuerto',
    stops: [
      { id: 's1', name: 'Plaza de Cibeles', lat: 40.4194, lng: -3.6931 },
      { id: 's2', name: 'Atocha', lat: 40.4067, lng: -3.6907 },
      { id: 's3', name: 'Méndez Álvaro', lat: 40.3947, lng: -3.6767 },
      { id: 's4', name: 'Aeropuerto T1', lat: 40.4935, lng: -3.5668 },
      { id: 's5', name: 'Aeropuerto T4', lat: 40.4983, lng: -3.5948 },
    ],
    polyline: [
      [40.4194, -3.6931], [40.4170, -3.6930], [40.4130, -3.6920], [40.4067, -3.6907],
      [40.4020, -3.6850], [40.3947, -3.6767], [40.4100, -3.6200], [40.4500, -3.5800],
      [40.4935, -3.5668], [40.4983, -3.5948],
    ],
    createdBy: 'seed',
    version: 3,
    active: true,
    createdAt: Date.now() - 30 * 86400_000,
    vehicleKind: 'bus',
  },
  {
    id: 'r-bcn-r4',
    name: 'Rodalies R4 — Sant Vicenç ↔ Manresa',
    stops: [
      { id: 's1', name: 'Plaça Catalunya', lat: 41.3874, lng: 2.1686 },
      { id: 's2', name: 'Arc de Triomf', lat: 41.3954, lng: 2.1802 },
      { id: 's3', name: 'Sant Andreu Comtal', lat: 41.4359, lng: 2.1867 },
      { id: 's4', name: 'Montcada Bifurcació', lat: 41.4836, lng: 2.1878 },
      { id: 's5', name: 'Manresa', lat: 41.7200, lng: 1.8200 },
    ],
    polyline: [
      [41.3874, 2.1686], [41.3910, 2.1750], [41.3954, 2.1802], [41.4100, 2.1830],
      [41.4359, 2.1867], [41.4600, 2.1870], [41.4836, 2.1878], [41.5400, 2.0500],
      [41.6500, 1.9000], [41.7200, 1.8200],
    ],
    createdBy: 'seed',
    version: 1,
    active: true,
    createdAt: Date.now() - 60 * 86400_000,
    vehicleKind: 'train',
  },
  {
    id: 'r-madrid-1',
    name: 'Metro L1 — Pinar de Chamartín ↔ Valdecarros',
    stops: [
      { id: 's1', name: 'Pinar de Chamartín', lat: 40.4797, lng: -3.6689 },
      { id: 's2', name: 'Plaza de Castilla', lat: 40.4669, lng: -3.6755 },
      { id: 's3', name: 'Gran Vía', lat: 40.4205, lng: -3.7025 },
      { id: 's4', name: 'Sol', lat: 40.4170, lng: -3.7035 },
      { id: 's5', name: 'Atocha', lat: 40.4067, lng: -3.6907 },
      { id: 's6', name: 'Valdecarros', lat: 40.3826, lng: -3.6510 },
    ],
    polyline: [
      [40.4797, -3.6689], [40.4750, -3.6720], [40.4669, -3.6755], [40.4500, -3.6900],
      [40.4300, -3.7000], [40.4205, -3.7025], [40.4170, -3.7035], [40.4100, -3.6980],
      [40.4067, -3.6907], [40.3950, -3.6700], [40.3826, -3.6510],
    ],
    createdBy: 'seed',
    version: 7,
    active: true,
    createdAt: Date.now() - 90 * 86400_000,
    vehicleKind: 'metro',
  },
  {
    id: 'r-bcn-bus-24',
    name: 'Bus 24 — El Carmel ↔ Plaça Catalunya',
    stops: [
      { id: 's1', name: 'El Carmel', lat: 41.4175, lng: 2.1551 },
      { id: 's2', name: 'Horta', lat: 41.4284, lng: 2.1567 },
      { id: 's3', name: 'Guinardó', lat: 41.4189, lng: 2.1625 },
      { id: 's4', name: 'Sagrada Família', lat: 41.4036, lng: 2.1744 },
      { id: 's5', name: 'Passeig de Gràcia', lat: 41.3954, lng: 2.1619 },
      { id: 's6', name: 'Plaça Catalunya', lat: 41.3874, lng: 2.1686 },
    ],
    polyline: [
      [41.4175, 2.1551], [41.4230, 2.1560], [41.4284, 2.1567], [41.4250, 2.1595],
      [41.4189, 2.1625], [41.4100, 2.1700], [41.4036, 2.1744], [41.3990, 2.1700],
      [41.3954, 2.1619], [41.3910, 2.1650], [41.3874, 2.1686],
    ],
    createdBy: 'seed',
    version: 2,
    active: true,
    createdAt: Date.now() - 14 * 86400_000,
    vehicleKind: 'bus',
  },
];