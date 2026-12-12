/**
 * Server-only Voucher secrets: Ed25519 signing, poster HMAC and short-code
 * derivation. Never import this from src/ (the browser bundle).
 *
 * Each secret comes from env first (VOUCHER_SIGNING_KEY_HEX, POSTER_HMAC_SECRET,
 * SHORTCODE_SECRET). If one is missing it is generated once and kept in the
 * SQLite db, so a restart keeps the same key and old QR codes still verify.
 * Secret values are never logged.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as ed from '@noble/ed25519';
import {
  assembleVoucherToken,
  bytesToHex,
  CROCKFORD_B32,
  encodeVoucherMessage,
  hexToBytes,
  type VoucherTokenFields,
} from '../src/engine/crypto-voucher.js';

/** Keys published in the public git history: refuse them even if set in env */
const LEAKED_SIGNING_KEYS = new Set(['9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60']);
const LEAKED_SECRETS = new Set(['nibiru-2026-poster-hmac-secret-v1']);

export interface SecretStore {
  getSecret(name: string): string | null;
  setSecret(name: string, value: string): void;
}

export interface SignedVoucher {
  voucherId: string;
  qrPayload: string;
  shortCode: string;
  venueIdx: number;
}

export type SignVoucherInput = Omit<VoucherTokenFields, 'voucherIdHex'> & { voucherIdHex?: string };

export interface VoucherCrypto {
  publicKeyHex: string;
  signVoucher(input: SignVoucherInput): SignedVoucher;
  deriveShortCode(voucherIdHex: string): string;
  signPoster(zoneId: string, posterId: string): string;
  verifyPoster(zoneId: string, posterId: string, sig: string): boolean;
}

function loadOrCreate(
  store: SecretStore,
  name: string,
  envValue: string | undefined,
  make: () => string,
  valid: (v: string) => boolean,
): string {
  const fromEnv = envValue?.trim();
  if (fromEnv && valid(fromEnv)) return fromEnv;
  if (fromEnv) console.warn(`[radar] ${name} from env is invalid or published; using the stored one`);
  const stored = store.getSecret(name);
  if (stored && valid(stored)) return stored;
  const fresh = make();
  store.setSecret(name, fresh);
  return fresh;
}

export function createVoucherCrypto(store: SecretStore, env: NodeJS.ProcessEnv = process.env): VoucherCrypto {
  const signingKeyHex = loadOrCreate(
    store,
    'VOUCHER_SIGNING_KEY_HEX',
    env.VOUCHER_SIGNING_KEY_HEX,
    () => randomBytes(32).toString('hex'),
    (v) => /^[0-9a-f]{64}$/i.test(v) && !LEAKED_SIGNING_KEYS.has(v.toLowerCase()),
  );
  const secretOk = (v: string) => v.length >= 16 && !LEAKED_SECRETS.has(v);
  const posterSecret = loadOrCreate(store, 'POSTER_HMAC_SECRET', env.POSTER_HMAC_SECRET, () => randomBytes(32).toString('hex'), secretOk);
  const shortCodeSecret = loadOrCreate(store, 'SHORTCODE_SECRET', env.SHORTCODE_SECRET, () => randomBytes(32).toString('hex'), secretOk);

  const priv = hexToBytes(signingKeyHex);
  const publicKeyHex = bytesToHex(ed.getPublicKey(priv));

  const deriveShortCode = (voucherIdHex: string): string => {
    const digest = createHmac('sha256', shortCodeSecret).update(voucherIdHex.toLowerCase()).digest();
    let chars = '';
    for (let i = 0; i < 4; i++) chars += CROCKFORD_B32[digest[i] & 31];
    return `NIB-${chars}`;
  };

  const signPoster = (zoneId: string, posterId: string): string =>
    createHmac('sha256', posterSecret).update(`${zoneId}|${posterId}`).digest('hex').slice(0, 16);

  return {
    publicKeyHex,
    deriveShortCode,
    signPoster,
    verifyPoster(zoneId, posterId, sig) {
      if (!zoneId || !posterId || !sig || !/^[0-9a-f]{16}$/i.test(sig)) return false;
      const want = Buffer.from(signPoster(zoneId, posterId), 'utf8');
      const got = Buffer.from(sig.toLowerCase(), 'utf8');
      return want.length === got.length && timingSafeEqual(want, got);
    },
    signVoucher(input) {
      const voucherId = (input.voucherIdHex ?? randomBytes(6).toString('hex')).toLowerCase();
      const { msg, venueIdx } = encodeVoucherMessage({ ...input, voucherIdHex: voucherId });
      const sig = ed.sign(msg, priv);
      return { voucherId, qrPayload: assembleVoucherToken(msg, sig), shortCode: deriveShortCode(voucherId), venueIdx };
    },
  };
}

/** Flip one bit inside the signature so the token fails verification (demo only) */
export function tamperToken(qrPayload: string): string {
  const body = qrPayload.slice(3);
  const i = body.length - 10; // inside the 64-byte signature
  const flipped = body[i] === 'A' ? 'B' : 'A';
  return `Q1:${body.slice(0, i)}${flipped}${body.slice(i + 1)}`;
}
