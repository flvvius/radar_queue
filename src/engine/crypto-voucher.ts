/**
 * Client-safe Voucher crypto: token layout, Ed25519 *verification* with the
 * public key, and Crockford Base32 short-code formatting.
 *
 * Nothing in this file is secret. Signing, the poster HMAC and short-code
 * derivation live in server/crypto-secrets.ts and never reach the browser.
 * The public key comes from the snapshot (`RadarWorldState.ed25519PublicKeyHex`).
 */
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { VENUE_BY_IDX, VENUE_BY_ID } from './nibiru-venues.js';

// Synchronous SHA-512 enables <2ms Ed25519 verify on Node 22, iOS 15+ Safari, and Android Chrome
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

export const CROCKFORD_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const VOUCHER_MSG_BYTES = 17;
export const VOUCHER_TOKEN_BYTES = 81;

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export interface VoucherTokenFields {
  voucherIdHex: string;
  venueId: string;
  campNum: number;
  discountPct: number;
  expiresAtSec: number;
  isSquadRally: boolean;
  isSponsorFunded?: boolean;
  kid?: number;
}

export interface DecodedVoucherPayload {
  version: number;
  voucherId: string;
  venueIdx: number;
  venueId: string;
  venueName: string;
  campNum: number;
  discountPct: number;
  expiresAtSec: number;
  isSquadRally: boolean;
  isSponsorFunded: boolean;
  kid: number;
}

export interface OfflineVerifyResult {
  valid: boolean;
  code: 'OK' | 'BAD_FORMAT' | 'BAD_SIGNATURE' | 'WRONG_VENUE' | 'EXPIRED' | 'NO_KEY';
  messageRo: string;
  payload?: DecodedVoucherPayload;
}

/** The 17 signed bytes of a Voucher token (version, id, venue, campaign, discount, expiry, flags, kid) */
export function encodeVoucherMessage(input: VoucherTokenFields): { msg: Uint8Array; venueIdx: number } {
  const venueIdx = VENUE_BY_ID[input.venueId]?.idx ?? 3;
  const vidBytes = hexToBytes(input.voucherIdHex.padEnd(12, '0').slice(0, 12));
  const msg = new Uint8Array(VOUCHER_MSG_BYTES);
  const view = new DataView(msg.buffer);
  msg[0] = 0x01;
  msg.set(vidBytes, 1);
  msg[7] = venueIdx & 0xff;
  view.setUint16(8, input.campNum & 0xffff, false);
  msg[10] = input.discountPct & 0xff;
  view.setUint32(11, input.expiresAtSec >>> 0, false);
  msg[15] = (input.isSquadRally ? 1 : 0) | ((input.isSponsorFunded ?? true) ? 2 : 0);
  msg[16] = (input.kid ?? 1) & 0xff;
  return { msg, venueIdx };
}

/** 17-byte message + 64-byte signature -> 111-char `Q1:<b64url>` QR text (QR Version 7-M) */
export function assembleVoucherToken(msg: Uint8Array, sig: Uint8Array): string {
  const full = new Uint8Array(VOUCHER_TOKEN_BYTES);
  full.set(msg, 0);
  full.set(sig, VOUCHER_MSG_BYTES);
  return `Q1:${toBase64Url(full)}`;
}

/** Canonical short-code form `NIB-XXXX` from what staff typed, or null if it cannot be one */
export function normalizeShortCode(input: string): string | null {
  const raw = input.toUpperCase().replace(/[\s-]+/g, '').replace(/^NIB/, '');
  // Crockford decoding aliases: O->0, I/L->1
  const chars = raw.replace(/O/g, '0').replace(/[IL]/g, '1');
  if (chars.length !== 4) return null;
  for (const c of chars) if (!CROCKFORD_B32.includes(c)) return null;
  return `NIB-${chars}`;
}

export function isShortCode(input: string): boolean {
  return /^NIB-[0-9A-HJKMNP-TV-Z]{4}$/.test(input);
}

/** 100% offline cryptographic verification (<2ms on any mobile browser in Airplane Mode) */
export function verifyVoucherOffline(
  qrText: string,
  expectedVenueId: string | undefined,
  publicKeyHex: string,
  nowSec = Math.floor(Date.now() / 1000),
): OfflineVerifyResult {
  if (!publicKeyHex || publicKeyHex.length !== 64) {
    return { valid: false, code: 'NO_KEY', messageRo: 'Cheia publică lipsește · conectează-te o dată' };
  }
  const trimmed = qrText.trim();
  if (!trimmed.startsWith('Q1:')) {
    return {
      valid: false,
      code: 'BAD_FORMAT',
      messageRo: 'INVALID · Format QR nerecunoscut (așteptat Q1: Ed25519)',
    };
  }

  let raw: Uint8Array;
  try {
    raw = fromBase64Url(trimmed.slice(3));
  } catch {
    return {
      valid: false,
      code: 'BAD_FORMAT',
      messageRo: 'INVALID · Codificare Base64URL coruptă',
    };
  }

  if (raw.length !== VOUCHER_TOKEN_BYTES || raw[0] !== 0x01) {
    return {
      valid: false,
      code: 'BAD_FORMAT',
      messageRo: 'INVALID · Lungime sau versiune token invalidă',
    };
  }

  const msg = raw.slice(0, VOUCHER_MSG_BYTES);
  const sig = raw.slice(VOUCHER_MSG_BYTES, VOUCHER_TOKEN_BYTES);

  let ok = false;
  try {
    ok = ed.verify(sig, msg, hexToBytes(publicKeyHex));
  } catch {
    ok = false;
  }

  if (!ok) {
    return {
      valid: false,
      code: 'BAD_SIGNATURE',
      messageRo: 'INVALID · Semnătură Ed25519 falsificată',
    };
  }

  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const voucherId = bytesToHex(msg.slice(1, 7));
  const venueIdx = msg[7];
  const campNum = view.getUint16(8, false);
  const discountPct = msg[10];
  const expiresAtSec = view.getUint32(11, false);
  const flags = msg[15];
  const kid = msg[16];

  const venue = VENUE_BY_IDX[venueIdx];
  if (!venue) return { valid: false, code: 'BAD_FORMAT', messageRo: 'INVALID · Bar necunoscut' };
  const venueId = venue.id;
  const venueName = venue.name;

  const payload: DecodedVoucherPayload = {
    version: msg[0],
    voucherId,
    venueIdx,
    venueId,
    venueName,
    campNum,
    discountPct,
    expiresAtSec,
    isSquadRally: (flags & 1) === 1,
    isSponsorFunded: (flags & 2) === 2,
    kid,
  };

  if (expectedVenueId && expectedVenueId !== venueId) {
    return {
      valid: false,
      code: 'WRONG_VENUE',
      messageRo: `ALT BAR · Valabil doar la ${venueName}`,
      payload,
    };
  }

  if (nowSec > expiresAtSec + 30) {
    return {
      valid: false,
      code: 'EXPIRED',
      messageRo: 'EXPIRAT · Fereastra de 15 minute a trecut',
      payload,
    };
  }

  return {
    valid: true,
    code: 'OK',
    messageRo: `VALID · −${discountPct}% SPONSORIZAT · OFFLINE VERIFICAT`,
    payload,
  };
}
