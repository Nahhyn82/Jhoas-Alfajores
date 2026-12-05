import { json, readJson, clean } from "../lib/http.mjs";
import { getDb } from "../lib/store.mjs";
import { passwordOk, adminConfigured, failedCount, recordFail } from "../lib/auth.mjs";
import { PRODUCTS } from "../lib/catalog.mjs";
import { validateContent } from "../lib/content.mjs";
import { createHash } from "node:crypto";
import { handle as extra, syncOrderPayment } from "../lib/admin_extra.mjs";
import { release } from "../lib/discount.mjs";
import * as cash from "../lib/cash.mjs";

const STATUSES = ["nuevo", "confirmado", "entregado", "cancelado"];

async function allOrders() {
  const db = await getDb("orders");
  const { blobs } = await db.list();
  const out = [];
  for (const b of blobs.slice(0, 3000)) { const o = await db.get(b.key); if (o) out.push(o); }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}
// Evita que Excel ejecute fórmulas escondidas en textos que escribió un cliente.
const csvCell = (v) => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

export default async (req) => {
  if (!adminConfigured()) return json({ error: "admin_no_configurado" }, 503);
  if ((await failedCount(req)) >= 30) return json({ error: "demasiados_intentos" }, 429);
  if (!passwordOk(req.headers.get("x-admin-password"))) { await recordFail(req); return json({ error: "no_autorizado" }, 401); }

  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  try {
    if (path.endsWith("/login")) return json({ ok: true });

    if (path.endsWith("/orders") && req.method === "GET") return json({ orders: await allOrders() });

    // Reinicio total: borra TODOS los pedidos (para empezar de cero tras las pruebas).
    if (path.endsWith("/orders") && req.method === "DELETE") {
      const b = await readJson(req);
      if (b.confirm !== "BORRAR") return json({ error: "falta_confirmacion" }, 400);
      const db = await getDb("orders");
      const orders = await allOrders();
      let removed = 0;
      for (const o of orders) {
        if (o.discount > 0) await release(o.discountKeys);
        await db.delete(o.code);
        await cash.removeMovement("ord-" + o.code).catch(() => {});
        removed++;
      }
      return json({ ok: true, removed });
    }

    if (path.endsWith("/orders") && req.method === "PATCH") {
      const b = await readJson(req);
      if (b.status != null && !STATUSES.includes(b.status)) return json({ error: "estado_invalido" }, 400);
      const db = await getDb("orders");
      const o = await db.get(clean(b.code, 12));
      if (!o) return json({ error: "no_existe" }, 404);
      if (b.status != null) o.status = b.status;
      if (b.status === "cancelado" && o.discount > 0) await release(o.discountKeys);
      const payChanged = typeof b.paid === "boolean" && b.paid !== !!o.paid;
      if (typeof b.paid === "boolean") { o.paid = b.paid; o.paidAt = b.paid ? new Date().toISOString() : null; }
      o.updatedAt = new Date().toISOString();
      await db.setJSON(o.code, o);
      if (payChanged) await syncOrderPayment(o);
      return json({ ok: true, order: o });
    }

    if (path.endsWith("/stats")) {
      const orders = (await allOrders()).filter((o) => o.status !== "cancelado");
      const byFlavor = {}, byDay = {};
      let revenue = 0, sales = 0, sold = 0;
      for (const o of orders) {
        revenue += o.total;
        if (o.paid) { sales++; sold += o.total; }
        const d = o.createdAt.slice(0, 10); byDay[d] = (byDay[d] || 0) + o.total;
        for (const i of o.items) { const p = PRODUCTS[i.key]; const f = p ? p.name : i.name; byFlavor[f] = (byFlavor[f] || 0) + i.qty; }
      }
      return json({ orders: orders.length, revenue, sales, sold, pending: revenue - sold, byFlavor, byDay });
    }

    if (path.endsWith("/content")) {
      const db = await getDb("config");
      if (req.method === "GET") return json({ content: (await db.get("content")) || {} });
      let clean_;
      try { clean_ = validateContent(await readJson(req, 100000)); } catch (e) { return json({ error: e.status ? e.message : e.message || "invalido" }, e.status || 400); }
      await db.setJSON("content", clean_);
      return json({ ok: true, content: clean_ });
    }

    if (path.endsWith("/image") && req.method === "POST") {
      const b = await readJson(req, 1200000);
      const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ""));
      if (!m || m[2].length > 900000) return json({ error: "imagen_invalida_o_muy_grande" }, 400);
      const key = "u-" + createHash("sha256").update(m[2]).digest("hex").slice(0, 16);
      await (await getDb("images")).setJSON(key, { type: m[1], b64: m[2] });
      return json({ ok: true, key });
    }

    if (path.endsWith("/soldout")) {
      const db = await getDb("config");
      if (req.method === "GET") return json({ ids: ((await db.get("soldout")) || {}).ids || [] });
      const b = await readJson(req);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter((id) => Object.values(PRODUCTS).some((p) => p.flavor === id));
      await db.setJSON("soldout", { ids: [...new Set(ids)] });
      return json({ ok: true, ids });
    }

    if (path.endsWith("/export.csv")) {
      const rows = [["Código", "Fecha", "Estado", "Cliente", "Modo", "Ciudad", "Zona", "Dirección", "Productos", "Subtotal", "Envío", "Total"]];
      for (const o of await allOrders())
        rows.push([o.code, o.createdAt, o.status, o.name, o.mode, o.city, o.zone, o.address, o.items.map((i) => i.qty + "x " + i.name + " (" + i.label + ")").join("; "), o.subtotal, o.shipping, o.total]);
      return new Response("﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n"), {
        headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="pedidos-jhoas.csv"', "cache-control": "no-store" }
      });
    }
    const x = await extra(req, path);
    if (x) return x;
    return json({ error: "no_encontrado" }, 404);
  } catch (e) {
    return json({ error: e.status ? e.message : "error" }, e.status || 500);
  }
};
export const config = { path: ["/api/admin/*"] };
