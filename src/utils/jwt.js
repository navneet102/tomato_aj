import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';

const DEFAULT_EXPIRES_IN = '24h';

export function signToken(payload, options = {}) {
  return jwt.sign(payload, config.jwtSecret, {
    expiresIn: DEFAULT_EXPIRES_IN,
    ...options,
  });
}

export function verifyToken(token) {
  return jwt.verify(token, config.jwtSecret);
}
