import crypto from 'node:crypto';

const DEFAULT_TOLERANCE_SECONDS = 300;
const HEX_DIGEST_REGEX = /^[0-9a-fA-F]+$/;

export function parseSignatureHeader(header) {
  if (typeof header !== 'string') {
    return null;
  }

  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }

  let timestampRaw = null;
  let signatureRaw = null;

  for (const part of trimmed.split(',')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (!key || !value) {
      continue;
    }
    if (key === 't') {
      timestampRaw = value;
    } else if (key === 'v1') {
      signatureRaw = value;
    }
  }

  if (timestampRaw === null || signatureRaw === null) {
    return null;
  }

  if (!/^\d+$/.test(timestampRaw)) {
    return null;
  }

  const timestamp = Number.parseInt(timestampRaw, 10);
  if (!Number.isSafeInteger(timestamp)) {
    return null;
  }

  if (!HEX_DIGEST_REGEX.test(signatureRaw)) {
    return null;
  }

  return {
    timestamp,
    signature: signatureRaw.toLowerCase(),
  };
}

export function computeSignature(secret, timestamp, rawBodyBuffer) {
  const bodyBuf = Buffer.isBuffer(rawBodyBuffer)
    ? rawBodyBuffer
    : Buffer.from(rawBodyBuffer ?? '', 'utf8');
  const payload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    bodyBuf,
  ]);

  return crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex')
    .toLowerCase();
}

export function verifyWebhookSignature({
  header,
  rawBody,
  secret,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE_HEADER',
      message: 'Missing or malformed X-Signature header',
    };
  }

  if (
    !Number.isFinite(parsed.timestamp) ||
    !Number.isFinite(nowSeconds) ||
    Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds
  ) {
    return {
      ok: false,
      code: 'STALE_WEBHOOK_TIMESTAMP',
      message: 'Webhook timestamp is outside the allowed tolerance window',
    };
  }

  const expected = computeSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(parsed.signature, 'utf8');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'Webhook signature verification failed',
    };
  }

  return {
    ok: true,
    timestamp: parsed.timestamp,
  };
}
