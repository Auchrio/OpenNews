const FORMAT = "opennews-aes-gcm-v1";
const ITERATIONS = 250000;

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const derivedKeyCache = new Map();
const MAX_DERIVED_KEYS = 64;

async function deriveKey(password, salt) {
  const cacheKey = `${password}\u0000${bytesToBase64(salt)}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  if (derivedKeyCache.size >= MAX_DERIVED_KEYS) {
    derivedKeyCache.delete(derivedKeyCache.keys().next().value);
  }
  derivedKeyCache.set(cacheKey, key);
  return key;
}

export async function encryptText(password, plaintext) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return {
    format: FORMAT,
    algorithm: "AES-GCM",
    kdf: "PBKDF2",
    iterations: ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext))
  };
}

export async function encryptResource(password, bytes, mediaType = "application/octet-stream") {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    bytes
  );
  return {
    format: FORMAT,
    algorithm: "AES-GCM",
    kdf: "PBKDF2",
    iterations: ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    mediaType
  };
}

export async function decryptEnvelope(password, envelope) {
  if (!envelope || envelope.format !== FORMAT || envelope.algorithm !== "AES-GCM" || envelope.kdf !== "PBKDF2") {
    throw new Error("Unsupported encrypted content format.");
  }
  if (envelope.iterations !== ITERATIONS) throw new Error("Unsupported key derivation settings.");
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const key = await deriveKey(password, salt);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    base64ToBytes(envelope.ciphertext)
  );
  return new TextDecoder().decode(plaintext);
}

export async function decryptResource(password, envelope) {
  if (!envelope || envelope.format !== FORMAT || envelope.algorithm !== "AES-GCM" || envelope.kdf !== "PBKDF2") {
    throw new Error("Unsupported encrypted content format.");
  }
  if (envelope.iterations !== ITERATIONS) throw new Error("Unsupported key derivation settings.");
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const key = await deriveKey(password, salt);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    base64ToBytes(envelope.ciphertext)
  );
  return new Uint8Array(plaintext);
}
