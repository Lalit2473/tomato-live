const ROAD_FACTOR = 1.3; // streets are longer than the straight line
const SPEED_KMH = 20; // city two-wheeler average

export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export const travelSeconds = (a, b) =>
  Math.round(((distanceKm(a, b) * ROAD_FACTOR) / SPEED_KMH) * 3600);

/**
 * Orders a rider's remaining stops: always go to the nearest stop that is allowed next
 * (an order's drop only after its pickup). With capacity 2 this is at most 4 stops.
 * orders: [{ id, pickup, drop, picked }]
 */
export function planRoute(start, orders) {
  const open = orders.map((o) =>
    o.picked
      ? { order_id: o.id, type: 'drop', ...o.drop }
      : { order_id: o.id, type: 'pickup', ...o.pickup, then: o.drop });
  const route = [];
  let here = start;
  let seconds = 0;
  while (open.length) {
    open.sort((a, b) => distanceKm(here, a) - distanceKm(here, b));
    const { then, ...stop } = open.shift();
    seconds += travelSeconds(here, stop);
    route.push({ ...stop, eta_seconds: seconds });
    if (then) open.push({ order_id: stop.order_id, type: 'drop', ...then });
    here = stop;
  }
  return route;
}
