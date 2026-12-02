import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

// GET /api/laboratorio/backtest?fecha=AAAA-MM-DD&sucursal=LP520
// Arma un día ya programado a mano para probar los botones de sugerir contra lo que hizo el ruteador.
// Además "aprende" del historial ANTERIOR a esa fecha (así se evalúa con pedidos que el modelo no vio):
//  - afinidad entre zonas: qué zonas se mandan juntas en el mismo camión el mismo día y vuelta
//  - preferencia de camión por zona
//  - (secundario y opcional) preferencia de camión por cliente, solo con 3+ entregas y con poco peso
// La base son las características del pedido (ubicación); el nombre del cliente nunca es la base.

export const maxDuration = 60

const DEPOSITOS: Record<string, { lat: number; lng: number }> = {
  'LP520':    { lat: -34.965403, lng: -58.06488 },
  'LP139':    { lat: -34.914872, lng: -58.023912 },
  'Guernica': { lat: -34.91118,  lng: -58.39945 },
  'Cañuelas': { lat: -35.0004012, lng: -58.7474278 },
  'Pinamar':  { lat: -37.207852, lng: -56.972302 },
}

const DIAS_HISTORIAL = 120
const MEDIA_VIDA_DIAS = 45        // lo más reciente pesa más
const CELDA = 0.03                // ~3 km
const MACRO = 0.09                // ~9 km, para zonas con poco historial
const MIN_ENTREGAS_CLIENTE = 3

function getAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } })
}

const MAX_KM_DEPOSITO = 150   // coordenadas más lejos que esto se consideran mal cargadas
const kmEntre = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const r = 6371, p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180, dp = p2 - p1, dl = (b.lng - a.lng) * Math.PI / 180
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  return 2 * r * Math.asin(Math.sqrt(h))
}
const kmDesde = (dep: { lat: number; lng: number }, lat: number, lng: number) => kmEntre(dep, { lat, lng })
const celda = (lat: number, lng: number, t = CELDA) => `${Math.floor(lat / t)}_${Math.floor(lng / t)}`
const normCliente = (s: string | null) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\b(s ?a|s ?r ?l|sas)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
const diasEntre = (a: string, b: string) => Math.round((new Date(`${b}T12:00:00Z`).getTime() - new Date(`${a}T12:00:00Z`).getTime()) / 86400000)
const restarDias = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10) }

async function todo<T>(q: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
  let out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from, from + 999)
    if (error) throw new Error(error.message)
    out = out.concat(data ?? [])
    if (!data || data.length < 1000) break
  }
  return out
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const fecha = searchParams.get('fecha') ?? ''
  const sucursal = searchParams.get('sucursal') ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !DEPOSITOS[sucursal]) return NextResponse.json({ error: 'Falta fecha o sucursal válida' }, { status: 400 })
  const admin = getAdmin()

  try {
    // ── 1. El día tal como lo programó el ruteador ──
    const pedidos = await todo<any>((a, b) => admin.from('pedidos')
      .select('id, nv, cliente, direccion, latitud, longitud, peso_total_kg, volumen_total_m3, requiere_volcador, camion_id, vuelta, orden_entrega, estado, tipo, created_at')
      .eq('fecha_entrega', fecha).eq('sucursal', sucursal).not('camion_id', 'is', null).order('id').range(a, b))
    const delDia = pedidos.filter(p => p.tipo !== 'retiro' && !['cancelado'].includes(p.estado))
    if (!delDia.length) return NextResponse.json({ error: 'Ese día no tiene pedidos programados en esa sucursal' }, { status: 404 })

    const items: Record<string, string[]> = {}
    const ids = delDia.map(p => p.id)
    for (let i = 0; i < ids.length; i += 300) {
      const { data } = await admin.from('pedido_items').select('pedido_id, nombre').in('pedido_id', ids.slice(i, i + 300))
      for (const it of data ?? []) (items[it.pedido_id] ??= []).push(it.nombre)
    }

    // Camiones: los que usó el ruteador + los activos de la flota de ese día en la sucursal
    const { data: flotaDia } = await admin.from('flota_dia').select('camion_codigo, activo, sucursal').eq('fecha', fecha)
    const codigos = new Set<string>([...delDia.map(p => p.camion_id), ...(flotaDia ?? []).filter(f => f.activo && f.sucursal === sucursal).map(f => f.camion_codigo)])
    const { data: flota } = await admin.from('camiones_flota').select('codigo, tonelaje_max_kg, posiciones_total, volcador, grua_hidraulica').in('codigo', [...codigos])
    const camiones = (flota ?? []).map(c => ({ codigo: c.codigo, tonelaje_max_kg: Number(c.tonelaje_max_kg) || 99999, posiciones_total: Number(c.posiciones_total) || null, volcador: !!c.volcador, grua_hidraulica: !!c.grua_hidraulica }))
    const codigosCam = camiones.map(c => c.codigo)

    // ── 2. Historial anterior a la fecha (lo que el modelo puede "saber") ──
    const desde = restarDias(fecha, DIAS_HISTORIAL)
    const hist = await todo<any>((a, b) => admin.from('pedidos')
      .select('fecha_entrega, vuelta, camion_id, latitud, longitud, cliente, tipo, estado, orden_entrega, peso_total_kg, volumen_total_m3, requiere_volcador')
      .eq('sucursal', sucursal).gte('fecha_entrega', desde).lt('fecha_entrega', fecha)
      .not('camion_id', 'is', null).not('latitud', 'is', null).order('fecha_entrega').range(a, b))
    const dep = DEPOSITOS[sucursal]
    const histOk = hist.filter(h => h.tipo !== 'retiro' && h.estado !== 'cancelado' && kmDesde(dep, Number(h.latitud), Number(h.longitud)) <= MAX_KM_DEPOSITO)
    const H = histOk.map(h => ({
      grupo: `${h.fecha_entrega}|${h.vuelta}`, w: Math.pow(0.5, diasEntre(h.fecha_entrega, fecha) / MEDIA_VIDA_DIAS),
      c: celda(Number(h.latitud), Number(h.longitud)), m: celda(Number(h.latitud), Number(h.longitud), MACRO),
      cam: String(h.camion_id), cli: normCliente(h.cliente),
    }))

    // 0) Limites que usa el ruteador de verdad: cuantas paradas y cuantos km hace un camion por vuelta (percentil 90)
    const rutasHist = new Map<string, { lat: number; lng: number; o: number }[]>()
    for (const h of histOk) {
      const k = `${h.fecha_entrega}|${h.vuelta}|${h.camion_id}`
      const r = rutasHist.get(k) ?? []
      r.push({ lat: Number(h.latitud), lng: Number(h.longitud), o: h.orden_entrega ?? 9999 })
      rutasHist.set(k, r)
    }
    const paradasV: number[] = [], kmV: number[] = []
    for (const r of rutasHist.values()) {
      r.sort((a, b) => a.o - b.o)
      const lugares = new Set(r.map(x => `${x.lat.toFixed(3)}_${x.lng.toFixed(3)}`))
      paradasV.push(lugares.size)
      let km = 0, prev = dep
      for (const x of r) { km += kmEntre(prev, x); prev = x }
      km += kmEntre(prev, dep)
      kmV.push(km * 1.35)
    }
    const pct = (v: number[], q: number) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))] }
    const promedio = (v: number[]) => v.length ? v.reduce((x, y) => x + y, 0) / v.length : null
    const limites = {
      max_paradas: pct(paradasV, 0.9), max_km: pct(kmV, 0.9) ? Math.round(pct(kmV, 0.9)!) : null,          // lo que el ruteador hace como mucho
      paradas_tipicas: promedio(paradasV) ? Math.round(promedio(paradasV)! * 10) / 10 : null,               // lo que hace normalmente
      km_tipicos: pct(kmV, 0.5) ? Math.round(pct(kmV, 0.5)!) : null,
      rutas: paradasV.length,
    }

    // a) Afinidad entre zonas: de los pares de pedidos que salieron el mismo día y vuelta, cuántos fueron en el mismo camión
    const pares = new Map<string, { tog: number; pres: number }>()
    const sumar = (k: string, w: number, juntos: boolean) => { const e = pares.get(k) ?? { tog: 0, pres: 0 }; e.pres += w; if (juntos) e.tog += w; pares.set(k, e) }
    const porGrupo = new Map<string, typeof H>()
    for (const h of H) { const g = porGrupo.get(h.grupo) ?? []; g.push(h); porGrupo.set(h.grupo, g) }
    let totTog = 0, totPres = 0
    for (const g of porGrupo.values()) {
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const a = g[i], b = g[j], w = (a.w + b.w) / 2, juntos = a.cam === b.cam
        sumar(`c:${[a.c, b.c].sort().join('|')}`, w, juntos)
        sumar(`m:${[a.m, b.m].sort().join('|')}`, w, juntos)
        totPres += w; if (juntos) totTog += w
      }
    }
    const base = totPres ? totTog / totPres : 0.2

    // b) Preferencia de camión por zona (y por cliente, secundaria)
    const porCelda = new Map<string, Map<string, number>>(), porMacro = new Map<string, Map<string, number>>(), porCli = new Map<string, Map<string, number>>()
    const cuentaCli = new Map<string, number>()
    const acum = (m: Map<string, Map<string, number>>, k: string, cam: string, w: number) => { const x = m.get(k) ?? new Map(); x.set(cam, (x.get(cam) ?? 0) + w); m.set(k, x) }
    for (const h of H) {
      acum(porCelda, h.c, h.cam, h.w); acum(porMacro, h.m, h.cam, h.w)
      if (h.cli) { acum(porCli, h.cli, h.cam, h.w); cuentaCli.set(h.cli, (cuentaCli.get(h.cli) ?? 0) + 1) }
    }
    // De un mapa camión->peso, devuelve 0..1 para los camiones de hoy (1 = el más habitual). Vacío si hay poca evidencia.
    const normalizar = (m: Map<string, number> | undefined, minW: number): Record<string, number> | null => {
      if (!m) return null
      const tot = [...m.values()].reduce((s, x) => s + x, 0)
      if (tot < minW) return null
      const hoy = codigosCam.map(c => [c, m.get(c) ?? 0] as const)
      const max = Math.max(...hoy.map(x => x[1]))
      if (max <= 0) return null
      return Object.fromEntries(hoy.map(([c, v]) => [c, Math.round((v / max) * 100) / 100]))
    }

    const salida = delDia.map(p => {
      const tieneXY = p.latitud != null && p.longitud != null
      const coordsOk = tieneXY && kmDesde(DEPOSITOS[sucursal], Number(p.latitud), Number(p.longitud)) <= MAX_KM_DEPOSITO
      const c = tieneXY ? celda(Number(p.latitud), Number(p.longitud)) : null
      const m = tieneXY ? celda(Number(p.latitud), Number(p.longitud), MACRO) : null
      const zona = (c && normalizar(porCelda.get(c), 2)) || (m && normalizar(porMacro.get(m), 3)) || null
      const cli = normCliente(p.cliente)
      const prefCli = cli && (cuentaCli.get(cli) ?? 0) >= MIN_ENTREGAS_CLIENTE ? normalizar(porCli.get(cli), 1) : null
      // Combinación: la zona es la base; el cliente solo corrige un poco (25%). Sin zona, el cliente pesa la mitad.
      let conClientes: Record<string, number> | null = zona
      if (prefCli) {
        conClientes = Object.fromEntries(codigosCam.map(k => [k, zona ? 0.75 * (zona[k] ?? 0) + 0.25 * (prefCli[k] ?? 0) : 0.5 + 0.5 * (prefCli[k] ?? 0)]))
      }
      return {
        id: p.id, nv: p.nv, cliente: p.cliente, direccion: p.direccion, latitud: p.latitud, longitud: p.longitud,
        peso_total_kg: Number(p.peso_total_kg) || 0, volumen_total_m3: Number(p.volumen_total_m3) || 0,
        requiere_volcador: !!p.requiere_volcador, items: items[p.id] ?? [],
        vuelta: p.vuelta ?? 0, manual_camion: p.camion_id, manual_orden: p.orden_entrega,
        celda: c, macro: m, cliente_recurrente: !!prefCli, coords_ok: coordsOk,
        pref_sin_clientes: zona ?? {}, pref_con_clientes: conClientes ?? {},
      }
    })

    // Afinidad aprendida por DISTANCIA (no por cliente ni por zona conocida): de dos pedidos de la misma vuelta que
    // podían ir juntos (los dos entraban y tenían la misma necesidad de volcador), qué proporción mandó juntos el ruteador
    const { data: capsTodas } = await admin.from('camiones_flota').select('codigo, tonelaje_max_kg, posiciones_total')
    const capDe = new Map((capsTodas ?? []).map((c: any) => [String(c.codigo), { kg: Number(c.tonelaje_max_kg) || 99999, pos: Number(c.posiciones_total) || 0 }]))
    const cargaHist = new Map<string, { kg: number; pos: number }>()
    for (const h of histOk) {
      const k = `${h.fecha_entrega}|${h.vuelta}|${h.camion_id}`
      const c = cargaHist.get(k) ?? { kg: 0, pos: 0 }
      c.kg += Number(h.peso_total_kg) || 0; c.pos += Number(h.volumen_total_m3) || 0
      cargaHist.set(k, c)
    }
    const TRAMOS = [0.3, 1, 2, 3, 5, 10, Infinity]
    const tramoDe = (d: number) => TRAMOS.findIndex(t => d < t)
    const tablaDist = TRAMOS.map(() => ({ tog: 0, pos: 0 }))
    const histPorGrupo = new Map<string, any[]>()
    for (const h of histOk) { const k = `${h.fecha_entrega}|${h.vuelta}`; const g = histPorGrupo.get(k) ?? []; g.push(h); histPorGrupo.set(k, g) }
    const entra = (grupo: string, cam: string, extra: any) => {
      const c = cargaHist.get(`${grupo}|${cam}`), cap = capDe.get(cam)
      if (!c || !cap) return true
      return c.kg + (Number(extra.peso_total_kg) || 0) <= cap.kg && (!cap.pos || c.pos + (Number(extra.volumen_total_m3) || 0) <= cap.pos)
    }
    for (const [grupo, g] of histPorGrupo) {
      const w = Math.pow(0.5, diasEntre(grupo.split('|')[0], fecha) / MEDIA_VIDA_DIAS)
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const a = g[i], b = g[j]
        const juntos = a.camion_id === b.camion_id
        const posible = juntos || (!!a.requiere_volcador === !!b.requiere_volcador && (entra(grupo, a.camion_id, b) || entra(grupo, b.camion_id, a)))
        if (!posible) continue
        const t = tablaDist[tramoDe(kmEntre({ lat: Number(a.latitud), lng: Number(a.longitud) }, { lat: Number(b.latitud), lng: Number(b.longitud) }))]
        t.pos += w; if (juntos) t.tog += w
      }
    }
    const probTramo = tablaDist.map(t => t.pos >= 3 ? t.tog / t.pos : 0)

    const paresHoy: [string, string, number][] = []
    for (let i = 0; i < salida.length; i++) for (let j = i + 1; j < salida.length; j++) {
      const a = salida[i], b = salida[j]
      if (a.vuelta !== b.vuelta || !a.coords_ok || !b.coords_ok) continue
      if (a.requiere_volcador !== b.requiere_volcador) continue
      const pr = probTramo[tramoDe(kmEntre({ lat: Number(a.latitud), lng: Number(a.longitud) }, { lat: Number(b.latitud), lng: Number(b.longitud) }))]
      if (pr >= 0.1) paresHoy.push([a.id, b.id, Math.round(pr * 100) / 100])
    }
    void pares; void base // la afinidad por zonas queda calculada como referencia, pero ya no se usa

    return NextResponse.json({
      fecha, sucursal, deposito: DEPOSITOS[sucursal], camiones, pedidos: salida, pares: paresHoy, limites,
      tabla_distancia: TRAMOS.map((t, i) => ({ hasta_km: Number.isFinite(t) ? t : null, prob: Math.round(probTramo[i] * 100) / 100, casos: Math.round(tablaDist[i].pos) })),
      historial: { desde, hasta: restarDias(fecha, 1), pedidos: H.length, dias: new Set(H.map(h => h.grupo.split('|')[0])).size, base: Math.round(base * 100) / 100 },
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 })
  }
}
