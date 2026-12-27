// Rule-based delay classification from the order's own timestamps.
import { travelSeconds } from '../geo.js';

export function analyzeDelay(order, now = new Date()) {
  const end = order.delivered_at || order.cancelled_at || now;
  const minutes = (from, to) => (from ? (new Date(to || end) - new Date(from)) / 60_000 : 0);
  const travel = travelSeconds(
    { lat: order.pickup_lat, lng: order.pickup_lng },
    { lat: order.drop_lat, lng: order.drop_lng }) / 60;

  // [reason, stage start, stage end, allowed minutes]
  const stages = [
    ['PAYMENT_PENDING', order.created_at, order.paid_at, 5],
    ['RESTAURANT_SLOW_TO_ACCEPT', order.paid_at, order.accepted_at, 3],
    ['SLOW_PREPARATION', order.accepted_at, order.ready_at, order.prep_minutes + 2],
    ['NO_RIDER_AVAILABLE', order.ready_at, order.assigned_at, 2],
    ['SLOW_PICKUP', order.assigned_at, order.picked_up_at, 10],
    ['SLOW_DELIVERY', order.picked_up_at, order.delivered_at, travel + 5],
  ];
  const reasons = stages
    .map(([code, from, to, allowed]) => ({ code, minutes_over: Math.round(minutes(from, to) - allowed) }))
    .filter((r) => r.minutes_over >= 1)
    .sort((a, b) => b.minutes_over - a.minutes_over);

  const lateBy = Math.max(0, Math.round((new Date(end) - new Date(order.promised_at)) / 60_000));
  const late = order.status !== 'CANCELLED' && lateBy > 0;
  return {
    late,
    late_by_minutes: late ? lateBy : 0,
    primary_reason: reasons[0]?.code ?? (late ? 'SMALL_DELAYS_ADDED_UP' : null),
    reasons,
  };
}
