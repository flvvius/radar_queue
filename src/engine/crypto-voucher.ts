import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { sha256 } from '@noble/hashes/sha256';
import { VENUE_BY_IDX, VENUE_BY_ID } from './nibiru-venues.js';

// Synchronous SHA-512 enables <2ms Ed25519 sign/verify on Node 22, iOS 15+ Safari, and Android Chrome
ed.etc.sha512Sync = (...m) => sha512(ed.etc.concatBytes(...m));

const DEMO_PRIVKEY_HEX =
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const DEMO_POSTER_HMAC_SECRET = 'nibiru-2026-poster-hmac-secret-v1';
const CROCKFORD_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

const DEMO_PRIV_BYTES = hexToBytes(DEMO_PRIVKEY_HEX);
const DEMO_PUB_BYTES = ed.getPublicKey(DEMO_PRIV_BYTES);

export const DEMO_ED25519_PUBLIC_KEY_HEX = bytesToHex(DEMO_PUB_BYTES);

export interface SignVoucherInput {
  voucherIdHex?: string;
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
  code: 'OK' | 'BAD_FORMAT' | 'BAD_SIGNATURE' | 'WRONG_VENUE' | 'EXPIRED';
  messageRo: string;
  payload?: DecodedVoucherPayload;
}

export function generateVoucherIdHex(): string {
  const buf = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < 6; i++) buf[i] = Math.floor(Math.random() * 256);
  }
  return bytesToHex(buf);
}

/** Crockford Base32 4-char fallback (32^4 = 1,048,576 combos -> ~0.02% hit rate across 220 live vouchers) */
export function deriveCrockfordShortCode(voucherIdHex: string): string {
  const input = new TextEncoder().encode(`${DEMO_POSTER_HMAC_SECRET}:${voucherIdHex}`);
  const digest = sha256(input);
  let chars = '';
  for (let i = 0; i < 4; i++) {
    chars += CROCKFORD_B32[digest[i] & 31];
  }
  return `NIB-${chars}`;
}

/** Exact 81-byte raw -> 111-char Q1:<b64url> Ed25519 signed QR voucher token (QR Version 7-M) */
export function signVoucherPayload(input: SignVoucherInput): {
  voucherId: string;
  qrPayload: string;
  shortCode: string;
  venueIdx: number;
} {
  const venue = VENUE_BY_ID[input.venueId];
  const venueIdx = venue?.idx ?? 3;
  const voucherId = input.voucherIdHex ?? generateVoucherIdHex();
  const vidBytes = hexToBytes(voucherId.padEnd(12, '0').slice(0, 12));

  const msg = new Uint8Array(17);
  const view = new DataView(msg.buffer);
  msg[0] = 0x01;
  msg.set(vidBytes, 1);
  msg[7] = venueIdx & 0xff;
  view.setUint16(8, input.campNum & 0xffff, false);
  msg[10] = input.discountPct & 0xff;
  view.setUint32(11, input.expiresAtSec >>> 0, false);
  const flags = (input.isSquadRally ? 1 : 0) | ((input.isSponsorFunded ?? true) ? 2 : 0);
  msg[15] = flags;
  msg[16] = (input.kid ?? 1) & 0xff;

  const sig = ed.sign(msg, DEMO_PRIV_BYTES);
  const full = new Uint8Array(81);
  full.set(msg, 0);
  full.set(sig, 17);

  return {
    voucherId,
    qrPayload: `Q1:${toBase64Url(full)}`,
    shortCode: deriveCrockfordShortCode(voucherId),
    venueIdx,
  };
}

/** 100% offline cryptographic verification (<2ms on any mobile browser in Airplane Mode) */
export function verifyVoucherOffline(
  qrText: string,
  expectedVenueId?: string,
  publicKeyHex = DEMO_ED25519_PUBLIC_KEY_HEX,
  nowSec = Math.floor(Date.now() / 1000),
): OfflineVerifyResult {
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

  if (raw.length !== 81 || raw[0] !== 0x01) {
    return {
      valid: false,
      code: 'BAD_FORMAT',
      messageRo: 'INVALID · Lungime sau versiune token invalidă',
    };
  }

  const msg = raw.slice(0, 17);
  const sig = raw.slice(17, 81);
  const pubBytes = hexToBytes(publicKeyHex);

  let ok = false;
  try {
    ok = ed.verify(sig, msg, pubBytes);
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
  const venueId = venue?.id ?? 'sunset-bar';
  const venueName = venue?.name ?? `Bar #${venueIdx}`;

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

export function signPosterSig(zoneId: string, posterId: string): string {
  const bytes = new TextEncoder().encode(`${DEMO_POSTER_HMAC_SECRET}|${zoneId}|${posterId}`);
  return bytesToHex(sha256(bytes)).slice(0, 16);
}

export function verifyPosterSig(zoneId: string, posterId: string, sig: string): boolean {
  if (!zoneId || !posterId || !sig) return false;
  return signPosterSig(zoneId, posterId) === sig;
}
