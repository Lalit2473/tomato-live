// AI support. The model never sees the database: it can only call the tools below,
// which are scoped to the caller. Its answer is checked, with a template fallback.
import { config } from '../config.js';
import { query } from '../db.js';
import { requireRole, security } from '../auth.js';
import { findOrder } from './orders.js';
import { analyzeDelay } from './delays.js';
import { etaSeconds } from './view.js';

export async function orderFacts(orderId, user) {
  const order = await findOrder(orderId, user);
  const eta = await etaSeconds(order);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_assigned: Boolean(order.rider_id),
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    delay: analyzeDelay(order),
  };
}

const STATUS_TEXT = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'is being prepared by the restaurant',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};
const REASON_TEXT = {
  PAYMENT_PENDING: 'payment took a while to be confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant was slow to accept it',
  SLOW_PREPARATION: 'the food is taking longer than usual to prepare',
  NO_RIDER_AVAILABLE: 'it took longer than usual to find a free rider',
  SLOW_PICKUP: 'the rider took longer than usual to pick it up',
  SLOW_DELIVERY: 'the trip to you is taking longer than expected',
  SMALL_DELAYS_ADDED_UP: 'several small delays added up',
};

export function templateAnswer(f) {
  let text = `Your order ${STATUS_TEXT[f.status]}.`;
  if (f.status === 'PLACED' && f.payment_status === 'pending') text = 'Your order is placed, but payment has not been confirmed yet.';
  if (f.status === 'READY') text += f.rider_assigned ? ' A rider has been assigned.' : ' We are still finding a rider.';
  if (f.eta_minutes) text += ` Estimated arrival in about ${f.eta_minutes} minutes.`;
  if (f.delay.late) text += ` It is ${f.delay.late_by_minutes} minutes late because ${REASON_TEXT[f.delay.primary_reason]}.`;
  else if (f.status !== 'CANCELLED') text += ' It is not past the promised time.';
  return text;
}

/** Reject model text that states a number or a stage the tool results do not support. */
export function isGrounded(answer, f) {
  if (!answer) return false;
  const text = answer.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '');
  const allowed = new Set(JSON.stringify(f).replace(f.order_id, '').match(/\d+/g) || []);
  if ((text.match(/\d+/g) || []).some((n) => !allowed.has(n))) return false;
  const claims = [
    [/\b(has been|was|is) delivered\b/i, ['DELIVERED']],
    [/\bpicked up\b|\bon (the|its) way\b|\bout for delivery\b/i, ['PICKED_UP', 'DELIVERED']],
    [/\bcancell?ed\b/i, ['CANCELLED']],
    [/\bbeing (prepared|cooked)\b/i, ['ACCEPTED']],
  ];
  return claims.every(([pattern, statuses]) => !pattern.test(text) || statuses.includes(f.status));
}

const tools = [{
  type: 'function',
  function: {
    name: 'get_order',
    description: 'Get the live status, ETA and delay analysis of the customer’s order.',
    parameters: { type: 'object', properties: {} },
  },
}];

async function askModel(question, facts) {
  const messages = [
    {
      role: 'system',
      content: 'You are Tomato customer support. Call get_order first. Answer in at most 3 short sentences ' +
        'using only the tool result. Never guess a status, time or reason. Use digits for numbers.',
    },
    { role: 'user', content: question },
  ];
  const call = async (toolChoice) => {
    const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
      body: JSON.stringify({ model: config.llm.model, messages, tools, tool_choice: toolChoice, temperature: 0 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).choices[0].message;
  };

  const first = await call('required');
  if (!first.tool_calls?.length) return null;
  messages.push({ role: 'assistant', content: first.content || '', tool_calls: first.tool_calls });
  for (const toolCall of first.tool_calls) {
    messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(facts) });
  }
  return (await call('none')).content;
}

export default async function supportRoutes(app) {
  app.post('/api/support/ask', {
    onRequest: requireRole('customer', 'admin'),
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['support'],
      security,
      body: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 500 },
          order_id: { type: 'string', format: 'uuid', description: 'Defaults to your latest order' },
        },
      },
    },
  }, async (req) => {
    let orderId = req.body.order_id;
    if (!orderId) {
      const { rows } = await query(
        'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [req.user.id]);
      if (!rows.length) return { answer: 'You have no orders yet.', source: 'template', facts: null };
      orderId = rows[0].id;
    }
    const facts = await orderFacts(orderId, req.user);
    let answer = null;
    if (config.llm.apiKey) {
      answer = await askModel(req.body.question, facts).catch((err) => {
        console.error(err.message);
        return null;
      });
    }
    const grounded = isGrounded(answer, facts);
    return {
      answer: grounded ? answer : templateAnswer(facts),
      source: grounded ? 'llm' : 'template',
      order_id: orderId,
      status: facts.status,
      delay_reason: facts.delay.primary_reason,
      facts,
    };
  });

  // Delay classification for operations.
  app.get('/api/admin/delays', {
    onRequest: requireRole('admin'),
    schema: { tags: ['ops'], security },
  }, async () => {
    const { rows } = await query(
      `SELECT * FROM orders WHERE status <> 'CANCELLED' AND coalesce(delivered_at, now()) > promised_at
       ORDER BY created_at DESC LIMIT 200`);
    const orders = rows.map((o) => ({ order_id: o.id, status: o.status, ...analyzeDelay(o) }));
    const by_reason = {};
    for (const o of orders) by_reason[o.primary_reason] = (by_reason[o.primary_reason] || 0) + 1;
    return { late_orders: orders.length, by_reason, orders };
  });
}
