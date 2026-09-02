// Server-side geographic helpers (mirror of src/geo/distance.ts in the app).

export function haversine(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function distanceToPolyline(
  point: { lat: number; lng: number },
  polyline: Array<[number, number]>,
): number {
  let min = Infinity;
  for (let i = 1; i < polyline.length; i++) {
    const a = { lat: polyline[i - 1][0], lng: polyline[i - 1][1] };
    const b = { lat: polyline[i][0], lng: polyline[i][1] };
    const ax = 0, ay = 0;
    const bx = (b.lng - a.lng) *
      Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180) * 111320;
    const by = (b.lat - a.lat) * 110540;
    const px = (point.lng - a.lng) *
      Math.cos(((a.lat + point.lat) / 2) * Math.PI / 180) * 111320;
    const py = (point.lat - a.lat) * 110540;
    const lenSq = bx * bx + by * by;
    if (lenSq === 0) {
      const d = Math.hypot(px - ax, py - ay);
      if (d < min) min = d;
      continue;
    }
    let t = (px * bx + py * by) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * bx;
    const cy = ay + t * by;
    const d = Math.hypot(px - cx, py - cy);
    if (d < min) min = d;
  }
  return min;
}

export function polylineLength(polyline: Array<[number, number]>): number {
  let total = 0;
  for (let i = 1; i < polyline.length; i++) {
    total += haversine(
      { lat: polyline[i - 1][0], lng: polyline[i - 1][1] },
      { lat: polyline[i][0], lng: polyline[i][1] },
    );
  }
  return total;
}
