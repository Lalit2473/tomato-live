// The public JSON shape of an order, including its ETA.
import { planRoute, travelSeconds } from '../geo.js';
import { riderPosition, riderOrders } from './locations.js';

const ASSIGN_BUFFER_S = 300;

export async function etaSeconds(order) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;
  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };

  if (order.rider_id) {
    const position = await riderPosition(order.rider_id);
    if (position) {
      const orders = await riderOrders(order.rider_id);
      const stop = planRoute(position, orders)
        .find((s) => s.order_id === order.id && s.type === 'drop');
      if (stop) return stop.eta_seconds;
    }
    return travelSeconds(pickup, drop);
  }
  const elapsed = (Date.now() - new Date(order.accepted_at || order.created_at)) / 1000;
  const prepLeft = order.status === 'READY' ? 0 : Math.max(0, order.prep_minutes * 60 - elapsed);
  return Math.round(prepLeft + ASSIGN_BUFFER_S + travelSeconds(pickup, drop));
}

export async function orderView(order) {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: order.items,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    delivery: { lat: order.drop_lat, lng: order.drop_lng },
    eta_seconds: await etaSeconds(order),
    promised_at: order.promised_at,
    created_at: order.created_at,
  };
}
