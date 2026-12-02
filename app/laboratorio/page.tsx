'use client'

// Laboratorio de sugerencias: prueba los motores de sugerir sobre días ya programados a mano (backtesting)
// y compara contra lo que hizo el ruteador. El modelo aprende solo del historial ANTERIOR a cada día.
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '../supabase'

const SUCURSALES = ['LP520', 'LP139', 'Guernica', 'Cañuelas', 'Pinamar']

type Motor = 'manual' | 'puro' | 'aprendido' | 'aprendido_cli'
const MOTORES: { key: Motor; label: string; desc: string }[] = [
  { key: 'manual', label: 'Ruteador (real)', desc: 'Lo que se programó a mano ese día' },
  { key: 'puro', label: 'Sugerir 2', desc: 'OR-Tools solo con distancias y capacidades' },
  { key: 'aprendido', label: 'Sugerir aprendido', desc: 'Sugerir 2 + lo aprendido del uso: zonas que van juntas y paradas/km por camión' },
  { key: 'aprendido_cli', label: 'Aprendido + camión/cliente', desc: 'Además, preferencia de camión por zona y por cliente recurrente (secundaria)' },
]

interface Pedido {
  id: string; nv: string | null; cliente: string | null; direccion: string | null; latitud: number | null; longitud: number | null
  peso_total_kg: number; volumen_total_m3: number; requiere_volcador: boolean; items: string[]
  vuelta: number; manual_camion: string; manual_orden: number | null; coords_ok: boolean
  pref_sin_clientes: Record<string, number>; pref_con_clientes: Record<string, number>
}
interface Dia { fecha: string; sucursal: string; deposito: { lat: number; lng: number }; camiones: any[]; pedidos: Pedido[]; pares: [string, string, number][]; limites: any; historial: any }
interface Metr { camiones: number; km: number; sin: number; tp: number; fp: number; fn: number; pedidos: number }
type Fila = { fecha: string; pedidos: number; excluidos: number; m: Record<Motor, Metr>; error?: string }

const vacio = (): Metr => ({ camiones: 0, km: 0, sin: 0, tp: 0, fp: 0, fn: 0, pedidos: 0 })
const hoyMenos = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }
const dias = (desde: string, hasta: string) => {
  const out: string[] = []
  for (let d = new Date(`${desde}T12:00:00Z`); d <= new Date(`${hasta}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0) out.push(d.toISOString().slice(0, 10))
  }
  return out
}
const km = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const r = 6371, p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180, dp = p2 - p1, dl = (b.lng - a.lng) * Math.PI / 180
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  return 2 * r * Math.asin(Math.sqrt(h)) * 1.35
}
function paresJuntos(asig: Record<string, string | null>) {
  const ids = Object.keys(asig).filter(k => asig[k]).sort()
  const s = new Set<string>()
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) if (asig[ids[i]] === asig[ids[j]]) s.add(`${ids[i]}|${ids[j]}`)
  return s
}
const f1 = (m: Metr) => (2 * m.tp) / Math.max(1, 2 * m.tp + m.fp + m.fn)
const fmt = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 0 })

export default function Laboratorio() {
  const router = useRouter()
  const [ok, setOk] = useState(false)
  const [sucursal, setSucursal] = useState('LP520')
  const [desde, setDesde] = useState(hoyMenos(14))
  const [hasta, setHasta] = useState(hoyMenos(1))
  const [imitar, setImitar] = useState(75)
  const [filas, setFilas] = useState<Fila[]>([])
  const [aprendio, setAprendio] = useState<{ tabla: { hasta_km: number | null; prob: number; casos: number }[]; limites: any; fecha: string } | null>(null)
  const [corriendo, setCorriendo] = useState(false)
  const [progreso, setProgreso] = useState('')
  const parar = useRef(false)

  useEffect(() => {
    (async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) { router.push('/'); return }
      const { data } = await supabase.from('usuarios').select('rol').eq('id', user.id).single()
      if (data?.rol !== 'gerencia') { router.push('/dashboard'); return }
      setOk(true)
    })()
  }, [])

  async function motor(d: Dia, ps: Pedido[], tipo: Motor) {
    const ids = new Set(ps.map(p => p.id))
    const body: any = {
      sucursal: d.sucursal, deposito: d.deposito, camiones: d.camiones, segundos: 4, distancias: 'recta',
      pedidos: ps.map(p => ({ ...p, pref_camion: tipo === 'aprendido_cli' ? p.pref_con_clientes : {} })),
    }
    if (tipo !== 'puro') {
      body.aprendido = { pares: d.pares.filter(x => ids.has(x[0]) && ids.has(x[1])), peso_afinidad_m: 8000, imitar: imitar / 100 }
      body.limites = d.limites
    }
    const res = await fetch('/api/sugerir_ortools', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const j = await res.json()
    if (!res.ok || j.error) throw new Error(j.error ?? `HTTP ${res.status}`)
    return j as { asignacion: Record<string, string | null>; sinAsignar: Record<string, string>; camionesUsados: number; kmTotal: number }
  }

  async function correr() {
    parar.current = false
    setCorriendo(true); setFilas([])
    const lista = dias(desde, hasta)
    for (let i = 0; i < lista.length; i++) {
      if (parar.current) break
      const fecha = lista[i]
      setProgreso(`Día ${i + 1} de ${lista.length}: ${fecha.split('-').reverse().join('/')}…`)
      const fila: Fila = { fecha, pedidos: 0, excluidos: 0, m: { manual: vacio(), puro: vacio(), aprendido: vacio(), aprendido_cli: vacio() } }
      try {
        const res = await fetch(`/api/laboratorio/backtest?fecha=${fecha}&sucursal=${encodeURIComponent(sucursal)}`)
        const d = await res.json()
        if (!res.ok) { if (res.status === 404) continue; throw new Error(d.error ?? 'error') }
        const dia = d as Dia
        setAprendio({ tabla: (d as any).tabla_distancia ?? [], limites: dia.limites, fecha })
        fila.pedidos = dia.pedidos.length
        fila.excluidos = dia.pedidos.filter(p => !p.coords_ok).length
        for (const v of [...new Set(dia.pedidos.map(p => p.vuelta))].sort()) {
          if (parar.current) break
          const ps = dia.pedidos.filter(p => p.vuelta === v && p.coords_ok)
          if (!ps.length) continue
          // Ruteador
          const man: Record<string, string> = Object.fromEntries(ps.map(p => [p.id, p.manual_camion]))
          const rutas: Record<string, Pedido[]> = {}
          for (const p of [...ps].sort((a, b) => (a.manual_orden ?? 9999) - (b.manual_orden ?? 9999))) (rutas[p.manual_camion] ??= []).push(p)
          const mm = fila.m.manual
          mm.camiones += Object.keys(rutas).length; mm.pedidos += ps.length
          for (const r of Object.values(rutas)) {
            let prev = dia.deposito
            for (const p of r) { const x = { lat: Number(p.latitud), lng: Number(p.longitud) }; mm.km += km(prev, x); prev = x }
            mm.km += km(prev, dia.deposito)
          }
          const pm = paresJuntos(man)
          // Un par que el ruteador separó solo cuenta si podían ir juntos: misma necesidad de volcador y el pedido
          // entraba en el camión del otro con la carga que ese camión llevaba
          const porId = Object.fromEntries(ps.map(p => [p.id, p]))
          const carga: Record<string, { kg: number; pos: number }> = {}
          for (const p of ps) { const c = (carga[p.manual_camion] ??= { kg: 0, pos: 0 }); c.kg += p.peso_total_kg; c.pos += p.volumen_total_m3 }
          const cap = Object.fromEntries(dia.camiones.map((c: any) => [c.codigo, c]))
          const entra = (cam: string, p: Pedido) => { const c = carga[cam], k = cap[cam]; return !k || (c.kg + p.peso_total_kg <= k.tonelaje_max_kg && (!k.posiciones_total || c.pos + p.volumen_total_m3 <= k.posiciones_total)) }
          const podian = (par: string) => {
            const [x, y] = par.split('|'); const a = porId[x], b = porId[y]
            return a.requiere_volcador === b.requiere_volcador && (entra(a.manual_camion, b) || entra(b.manual_camion, a))
          }
          // Motores
          for (const t of ['puro', 'aprendido', 'aprendido_cli'] as Motor[]) {
            const r = await motor(dia, ps, t)
            const m = fila.m[t]
            m.camiones += r.camionesUsados; m.km += r.kmTotal; m.sin += Object.keys(r.sinAsignar ?? {}).length; m.pedidos += ps.length
            const pe = paresJuntos(r.asignacion)
            for (const x of pe) { if (pm.has(x)) m.tp++; else if (podian(x)) m.fp++ }
            for (const x of pm) if (!pe.has(x)) m.fn++
          }
        }
      } catch (e: any) {
        fila.error = e?.message ?? String(e)
      }
      setFilas(prev => [...prev, fila])
    }
    setProgreso(parar.current ? 'Detenido' : 'Listo')
    setCorriendo(false)
  }

  const total: Record<Motor, Metr> = { manual: vacio(), puro: vacio(), aprendido: vacio(), aprendido_cli: vacio() }
  for (const f of filas) for (const k of Object.keys(total) as Motor[]) for (const c of Object.keys(total[k]) as (keyof Metr)[]) total[k][c] += f.m[k][c]

  if (!ok) return null
  const th: React.CSSProperties = { padding: '8px 10px', textAlign: 'left', fontWeight: 700, color: '#254A96', whiteSpace: 'nowrap' }
  const td: React.CSSProperties = { padding: '7px 10px', borderTop: '1px solid #f0f0f0', whiteSpace: 'nowrap' }

  const celda = (m: Metr, k: Motor) => k === 'manual'
    ? <>{m.camiones} cam · {fmt(m.km)} km</>
    : <>{m.camiones} cam · {fmt(m.km)} km{m.sin ? <span style={{ color: '#b45309' }}> · {m.sin} sin asignar</span> : null}<br /><span style={{ color: '#666', fontSize: 12 }}>coincide con ruteador: {Math.round(f1(m) * 100)}%</span></>

  return (
    <div style={{ minHeight: '100dvh', background: '#f4f4f3', fontFamily: 'Barlow, system-ui, sans-serif' }}>
      <div style={{ background: '#254A96', padding: '14px 16px' }}>
        <div style={{ maxWidth: 1200, margin: '0 auto', display: 'flex', gap: 10, alignItems: 'center' }}>
          <button onClick={() => router.push('/dashboard')} style={{ background: 'rgba(255,255,255,.15)', border: 'none', color: '#fff', borderRadius: 10, padding: '6px 12px', fontWeight: 600, cursor: 'pointer' }}>← Dashboard</button>
          <h1 style={{ color: '#fff', fontSize: 20, margin: 0 }}>🧪 Laboratorio de sugerencias</h1>
        </div>
      </div>
      <div style={{ maxWidth: 1200, margin: '0 auto', padding: 16 }}>
        <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e0e0e0', padding: 16, marginBottom: 14 }}>
          <p style={{ margin: '0 0 12px', fontSize: 14, color: '#555', lineHeight: 1.5 }}>
            Corre los motores de sugerir sobre días que ya se programaron a mano y los compara con lo que hizo el ruteador.
            Para cada día, el modelo aprende <b>solo de los 120 días anteriores</b>, así se evalúa como si fueran pedidos nuevos.
            Lo aprendido no depende del nombre del cliente: zonas que se mandan juntas y cuántas paradas y km hace un camión por vuelta. Con la barra elegís cuánto se parece al ruteador (rutas cortas y simples, como las arma él) y cuánto busca ahorrar camiones y km.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={{ fontSize: 12, color: '#666' }}>Sucursal<br />
              <select value={sucursal} onChange={e => setSucursal(e.target.value)} style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #ccc' }}>{SUCURSALES.map(s => <option key={s}>{s}</option>)}</select>
            </label>
            <label style={{ fontSize: 12, color: '#666' }}>Desde<br /><input type="date" value={desde} onChange={e => setDesde(e.target.value)} style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid #ccc' }} /></label>
            <label style={{ fontSize: 12, color: '#666' }}>Hasta<br /><input type="date" value={hasta} onChange={e => setHasta(e.target.value)} style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid #ccc' }} /></label>
            <label style={{ fontSize: 12, color: '#666', minWidth: 220 }}>Parecido al ruteador: <b>{imitar}%</b> · ahorro: <b>{100 - imitar}%</b><br />
              <input type="range" min={0} max={100} step={5} value={imitar} disabled={corriendo} onChange={e => setImitar(Number(e.target.value))} style={{ width: '100%' }} />
            </label>
            {!corriendo
              ? <button onClick={correr} style={{ padding: '10px 18px', borderRadius: 10, border: 'none', background: '#254A96', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>▶ Correr backtest</button>
              : <button onClick={() => { parar.current = true }} style={{ padding: '10px 18px', borderRadius: 10, border: 'none', background: '#991b1b', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>■ Detener</button>}
            <span style={{ fontSize: 13, color: '#666' }}>{progreso}</span>
          </div>
          <div style={{ fontSize: 12, color: '#999', marginTop: 10 }}>Tarda ~1 minuto por día. Km en línea recta × 1,35 para todos (incluido el ruteador), así la comparación es pareja. La coincidencia solo cuenta los pedidos que podían ir juntos (entraban en el camión y tenían la misma necesidad de volcador). Los pedidos con coordenadas a más de 150 km del depósito se excluyen.</div>
        </div>

        {aprendio && (
          <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e0e0e0', padding: 16, marginBottom: 14 }}>
            <div style={{ fontWeight: 700, color: '#254A96', marginBottom: 8, fontSize: 14 }}>Lo que aprendió del ruteador ({sucursal}, con los 120 días anteriores al {aprendio.fecha.split('-').reverse().join('/')})</div>
            <div style={{ fontSize: 13, color: '#555', marginBottom: 8 }}>Dos pedidos de la misma vuelta que podían ir juntos, ¿cuántas veces los mandó en el mismo camión según la distancia entre las obras?</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {aprendio.tabla.map((t, i) => {
                const desde = i === 0 ? 0 : (aprendio.tabla[i - 1].hasta_km ?? 0)
                const txt = t.hasta_km == null ? `más de ${desde} km` : i === 0 ? `menos de ${t.hasta_km * 1000} m` : `${desde < 1 ? `${desde * 1000} m` : `${desde} km`} a ${t.hasta_km} km`
                return <div key={i} style={{ padding: '8px 12px', borderRadius: 10, background: '#f4f6fb', fontSize: 13 }}><b>{Math.round(t.prob * 100)}%</b> <span style={{ color: '#666' }}>{txt}</span></div>
              })}
            </div>
            {aprendio.limites?.paradas_tipicas && <div style={{ fontSize: 13, color: '#555', marginTop: 10 }}>Un camión hace normalmente <b>{aprendio.limites.paradas_tipicas}</b> paradas y <b>{aprendio.limites.km_tipicos} km</b> por vuelta (como mucho {aprendio.limites.max_paradas} paradas y {aprendio.limites.max_km} km).</div>}
          </div>
        )}

        {filas.length > 0 && (
          <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e0e0e0', overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: '#f9fafb' }}>
                  <th style={th}>Día</th><th style={th}>Pedidos</th>
                  {MOTORES.map(m => <th key={m.key} style={th} title={m.desc}>{m.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {filas.map(f => (
                  <tr key={f.fecha}>
                    <td style={td}>{f.fecha.split('-').reverse().join('/')}</td>
                    <td style={td}>{f.pedidos}{f.excluidos ? <span style={{ color: '#999' }}> ({f.excluidos} excl.)</span> : null}</td>
                    {f.error ? <td style={{ ...td, color: '#991b1b' }} colSpan={4}>Error: {f.error}</td> : MOTORES.map(m => <td key={m.key} style={td}>{celda(f.m[m.key], m.key)}</td>)}
                  </tr>
                ))}
                <tr style={{ background: '#eef2fb', fontWeight: 700 }}>
                  <td style={td}>TOTAL</td><td style={td}>{filas.reduce((s, f) => s + f.pedidos, 0)}</td>
                  {MOTORES.map(m => <td key={m.key} style={td}>{celda(total[m.key], m.key)}</td>)}
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
