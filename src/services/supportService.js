import { GoogleGenAI } from '@google/genai';
import { config } from '../config/index.js';
import { query } from '../db/index.js';
import { AppError } from '../utils/errors.js';
import { classifyOrderDelay } from './delayClassifier.js';
import { computeOrderEta } from './etaService.js';

const SYSTEM_INSTRUCTION =
  'You are Tomato Delivery Support. Answer ONLY using facts returned by the provided tools. Never invent an order status, ETA, or event.';

const MAX_TOOL_ROUNDS = 3;

const SUPPORT_TOOL_DECLARATIONS = [
  {
    name: 'get_order_state',
    description: 'Fetch the current state of an order joined with restaurant coordinates.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order to look up.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_events',
    description: 'Fetch the ordered audit log events for an order (up to 50 events).',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order whose events should be fetched.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_eta',
    description: 'Compute the live leg-aware ETA for an order using Redis rider telemetry.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order for ETA computation.',
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay',
    description: 'Deterministically classify whether an order is on time or experiencing a delay.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: {
          type: 'STRING',
          description: 'UUID of the order to classify for delay.',
        },
      },
      required: ['order_id'],
    },
  },
];

async function isRestaurantOwner(dbClient, user, restaurantId) {
  if (user.restaurant_id) {
    return user.restaurant_id === restaurantId;
  }
  const result = await dbClient.query(
    'SELECT owner_user_id FROM restaurants WHERE id = $1',
    [restaurantId],
  );
  return result.rowCount > 0 && result.rows[0].owner_user_id === user.id;
}

async function isAssignedRider(dbClient, user, riderId) {
  if (!riderId) return false;
  if (user.rider_id) {
    return user.rider_id === riderId;
  }
  const result = await dbClient.query(
    'SELECT user_id FROM riders WHERE id = $1',
    [riderId],
  );
  return result.rowCount > 0 && result.rows[0].user_id === user.id;
}

async function canAccessOrder(dbClient, user, order) {
  if (!user) return false;
  switch (user.role) {
    case 'admin':
      return true;
    case 'customer':
      return order.customer_id === user.id;
    case 'restaurant':
      return isRestaurantOwner(dbClient, user, order.restaurant_id);
    case 'rider':
      return isAssignedRider(dbClient, user, order.rider_id);
    default:
      return false;
  }
}

export async function getOrderState({ order_id }) {
  const result = await query(
    `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     LEFT JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [order_id],
  );
  return result.rowCount > 0 ? result.rows[0] : null;
}

export async function getOrderEvents({ order_id }) {
  const result = await query(
    `SELECT id, order_id, event_type, actor_id, actor_role, from_status, to_status, payload, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC
     LIMIT 50`,
    [order_id],
  );
  return result.rows;
}

export async function getRiderEta({ order_id }) {
  const order = await getOrderState({ order_id });
  if (!order) {
    return { eta_seconds: null, rider_location: null, speed_kmh: null };
  }
  return computeOrderEta(order);
}

export async function classifyDelayTool({ order_id }) {
  const order = await getOrderState({ order_id });
  if (!order) {
    return classifyOrderDelay({ order: null });
  }
  const [events, eta] = await Promise.all([
    getOrderEvents({ order_id }),
    computeOrderEta(order),
  ]);
  return classifyOrderDelay({
    order,
    events,
    etaSeconds: eta.eta_seconds,
  });
}

function formatDuration(seconds) {
  if (seconds == null || !Number.isFinite(Number(seconds))) {
    return 'unavailable';
  }
  const total = Math.max(0, Math.round(Number(seconds)));
  if (total < 60) {
    return `${total}s`;
  }
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return secs === 0 ? `${mins}m (${total}s)` : `${mins}m ${secs}s (${total}s)`;
}

export function buildGroundedFallbackAnswer({
  order,
  events = [],
  eta = {},
  classification = {},
  question = '',
}) {
  if (!order) {
    return 'Unable to retrieve order details at this time.';
  }

  const lines = [
    `Order ${order.id} is currently ${order.status} (payment status: ${order.payment_status ?? 'UNKNOWN'}).`,
  ];

  if (order.rider_id) {
    lines.push(`Assigned rider: ${order.rider_id}.`);
  } else {
    lines.push('No rider is currently assigned.');
  }

  if (eta && eta.eta_seconds != null) {
    lines.push(`Estimated ETA: ${formatDuration(eta.eta_seconds)}.`);
  } else {
    lines.push('Estimated ETA: unavailable.');
  }

  const delayReason = classification.delay_reason ?? 'ON_TIME';
  const explanation =
    classification.explanation ?? classification.summary ?? '';
  lines.push(
    explanation
      ? `Delay assessment: ${delayReason} — ${explanation}`
      : `Delay assessment: ${delayReason}.`,
  );

  if (Array.isArray(events) && events.length > 0) {
    const latest = events[events.length - 1];
    const latestLabel = latest.event_type ?? latest.to_status ?? 'EVENT';
    lines.push(
      `Audit log events recorded: ${events.length} (latest: ${latestLabel}).`,
    );
  } else {
    lines.push('Audit log events recorded: 0.');
  }

  if (question && String(question).trim().length > 0) {
    lines.push('This response is generated directly from live order data.');
  }

  return lines.join(' ');
}

function serializeForGemini(value) {
  return JSON.parse(JSON.stringify(value));
}

async function runGeminiSupportLoop({ orderId, question, toolHandlers }) {
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const toolsUsed = new Set();

  const contents = [
    {
      role: 'user',
      parts: [
        {
          text: `Order ID: ${orderId}\nCustomer/User Question: ${question}\nUse the provided tools to verify the current order state, events, ETA, and delay classification before answering.`,
        },
      ],
    },
  ];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await ai.models.generateContent({
      model: config.geminiModel,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations: SUPPORT_TOOL_DECLARATIONS }],
        temperature: 0,
      },
    });

    const functionCalls = response?.functionCalls;
    if (!Array.isArray(functionCalls) || functionCalls.length === 0) {
      const text =
        typeof response?.text === 'string' ? response.text.trim() : '';
      return {
        answer: text,
        toolsUsed: Array.from(toolsUsed),
      };
    }

    const modelContent = response?.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    const responseParts = [];
    for (const call of functionCalls) {
      const toolName = call?.name;
      const handler = toolHandlers[toolName];
      let result;

      if (!handler) {
        result = { error: `Unknown tool: ${toolName}` };
      } else {
        toolsUsed.add(toolName);
        const args =
          call.args && typeof call.args === 'object' ? call.args : {};
        result = await handler({
          ...args,
          order_id: orderId,
        });
      }

      responseParts.push({
        functionResponse: {
          name: toolName,
          response: serializeForGemini({ result }),
        },
      });
    }

    contents.push({
      role: 'user',
      parts: responseParts,
    });
  }

  return {
    answer: '',
    toolsUsed: Array.from(toolsUsed),
  };
}

export async function askSupportAgent({ orderId, question, user }) {
  const order = await getOrderState({ order_id: orderId });
  if (!order) {
    throw AppError.notFound('Order not found');
  }

  const allowed = await canAccessOrder({ query }, user, order);
  if (!allowed) {
    throw AppError.forbidden(
      'You do not have permission to access support for this order',
    );
  }

  const [events, eta] = await Promise.all([
    getOrderEvents({ order_id: orderId }),
    computeOrderEta(order),
  ]);

  const classification = classifyOrderDelay({
    order,
    events,
    etaSeconds: eta.eta_seconds,
  });

  const groundedTools = [
    'get_order_state',
    'get_order_events',
    'get_rider_eta',
    'classify_delay',
  ];

  let answer = '';
  let source = 'deterministic_fallback';
  let toolsUsed = groundedTools;

  if (config.geminiApiKey) {
    const toolHandlers = {
      get_order_state: async () => order,
      get_order_events: async () => events,
      get_rider_eta: async () => eta,
      classify_delay: async () => classification,
    };

    try {
      const result = await runGeminiSupportLoop({
        orderId,
        question,
        toolHandlers,
      });

      if (result.answer) {
        answer = result.answer;
        source = 'gemini';
        toolsUsed =
          result.toolsUsed.length > 0 ? result.toolsUsed : groundedTools;
      }
    } catch (err) {
      console.warn(
        `[support] Gemini call failed for order ${orderId}, using deterministic fallback: ${err.message}`,
      );
    }
  }

  if (!answer) {
    answer = buildGroundedFallbackAnswer({
      order,
      events,
      eta,
      classification,
      question,
    });
    source = 'deterministic_fallback';
    toolsUsed = groundedTools;
  }

  return {
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id ?? null,
    eta_seconds: eta.eta_seconds,
    delay_reason: classification.delay_reason,
    answer,
    source,
    tools_used: toolsUsed,
    events_count: events.length,
  };
}
