import { createHash, timingSafeEqual } from "node:crypto";
import { getDb } from "./store.mjs";
const h = (s) => createHash("sha256").update(String(s)).digest();

// Devuelve true si la contraseña enviada coincide con ADMIN_PASSWORD. Sin variable configurada, el panel queda cerrado.
export function passwordOk(given) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real || real.length < 8) return false;
  const raw = String(given || "");
  let dec = raw;
  try { dec = decodeURIComponent(raw); } catch { /* no venia codificada */ }
  // Acepta la contraseña tal cual, o con espacios sobrantes al inicio/final (muy comun al escribir en celular).
  const cands = [...new Set([raw, dec, raw.trim(), dec.trim()])];
  let ok = false;
  for (const c of cands) if (timingSafeEqual(h(c), h(real))) ok = true;
  return ok;
}
export function adminConfigured() {
  return !!process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 8;
}
function slotKey(req, bucket, windowSec) {
  const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  const id = createHash("sha256").update((process.env.RATE_SALT || "jhoas") + ip).digest("hex").slice(0, 24);
  return `${bucket}-${id}-${Math.floor(Date.now() / (windowSec * 1000))}`;
}
// Cuenta solo los intentos FALLIDOS de contraseña; con 15 fallos en 10 min se bloquea esa persona.
export async function failedCount(req) { const c = await (await getDb("ratelimit")).get(slotKey(req, "adminfail", 600)); return c ? c.n : 0; }
export async function recordFail(req) { const db = await getDb("ratelimit"), k = slotKey(req, "adminfail", 600); const c = (await db.get(k)) || { n: 0 }; c.n++; await db.setJSON(k, c); }
// Limita intentos: guarda un contador por hash de IP (nunca la IP real) por ventana de tiempo.
export async function hit(req, bucket, limit, windowSec) {
  const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  const day = process.env.RATE_SALT || "jhoas";
  const id = createHash("sha256").update(day + ip).digest("hex").slice(0, 24);
  const slot = Math.floor(Date.now() / (windowSec * 1000));
  const key = `${bucket}-${id}-${slot}`;
  const db = await getDb("ratelimit");
  const cur = (await db.get(key)) || { n: 0 };
  cur.n++;
  await db.setJSON(key, cur);
  return cur.n <= limit;
}
