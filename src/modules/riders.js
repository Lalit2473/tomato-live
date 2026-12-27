import { query } from '../db.js';
import { fail } from '../errors.js';
import { requireRole, security } from '../auth.js';
import { planRoute } from '../geo.js';
import { recordPing, riderPosition, riderOrders } from './locations.js';
import { acceptOffer } from './dispatch.js';

export default async function riderRoutes(app) {
  const uuid = { type: 'string', format: 'uuid' };
  const params = { type: 'object', properties: { id: uuid, offerId: uuid } };
  const self = async (req) => {
    if (req.user.role !== 'admin' && req.user.id !== req.params.id) fail(403, 'FORBIDDEN', 'Not your rider account');
  };
  const options = (extra = {}) => ({
    onRequest: [requireRole('rider', 'admin'), self],
    schema: { tags: ['riders'], security, params, ...extra },
  });

  app.post('/api/riders/:id/location', options({
    body: {
      type: 'object',
      required: ['lat', 'lng'],
      properties: {
        lat: { type: 'number', minimum: -85, maximum: 85 }, // Redis GEO latitude limit
        lng: { type: 'number', minimum: -180, maximum: 180 },
      },
    },
  }), async (req) => {
    await recordPing(req.params.id, req.body.lat, req.body.lng);
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', options(), async (req) => {
    const { rows } = await query(
      `SELECT id AS offer_id, order_id, expires_at FROM offers
       WHERE rider_id = $1 AND status = 'pending' AND expires_at > clock_timestamp()
       ORDER BY created_at`, [req.params.id]);
    return { offers: rows };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', options(), async (req) =>
    acceptOffer(req.params.id, req.params.offerId));

  app.get('/api/riders/:id/route', options(), async (req) => {
    const position = await riderPosition(req.params.id);
    if (!position) return { online: false, stops: [] };
    return { online: true, stops: planRoute(position, await riderOrders(req.params.id)) };
  });
}
