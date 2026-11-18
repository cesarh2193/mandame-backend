// Cierre de sesión por inactividad, controlado por el servidor (no solo
// por la pantalla): si una sesión pasa más de su límite sin actividad de
// la persona, el servidor la rechaza aunque el token siga vigente.
//
// "Actividad" = la persona tocó, escribió o movió el mouse. El navegador
// la informa en el header X-Actividad (segundos desde la última vez).
// Las pantallas que se actualizan solas no mandan ese header, así que no
// mantienen viva una sesión abandonada.
//
// Se guarda en memoria: el backend corre en un solo proceso (pm2 fork).
// Si el backend se reinicia, las sesiones abiertas cuentan desde cero.

export const MINUTOS_ADMIN = 10;
export const MINUTOS_GENERAL = 15;
const GRACIA_MS = 2 * 60 * 1000; // el navegador avisa cada ~30 s; margen para no cortar de más
const LIMPIEZA_MS = 10 * 60 * 1000;

const ultimaActividad = new Map(); // clave de sesión -> ms
const cerradas = new Map();        // clave de sesión -> ms en que vence el token

export function minutosInactividad(roles = []) {
  return roles.includes('Admin') ? MINUTOS_ADMIN : MINUTOS_GENERAL;
}

export function claveSesion(payload) {
  return `${payload.usuarioId}:${payload.iat}`;
}

/**
 * Revisa y actualiza la actividad de una sesión. Devuelve null si sigue
 * vigente, o el motivo por el que se rechaza: 'inactiva' o 'cerrada'.
 */
export function revisarActividad(payload, roles, headerActividad) {
  const clave = claveSesion(payload);
  if (cerradas.has(clave)) return 'cerrada';

  const ahora = Date.now();
  const anterior = ultimaActividad.get(clave) ?? ahora; // sesión nueva o backend reiniciado
  const limiteMs = minutosInactividad(roles) * 60 * 1000;

  if (ahora - anterior > limiteMs + GRACIA_MS) {
    cerrarSesion(payload);
    return 'inactiva';
  }

  let ultima = anterior;
  const segundos = Number(headerActividad);
  if (headerActividad !== undefined && Number.isFinite(segundos) && segundos >= 0) {
    ultima = Math.max(anterior, ahora - segundos * 1000);
  }
  ultimaActividad.set(clave, Math.min(ultima, ahora));
  return null;
}

/** Cierra la sesión en el servidor: ese token ya no sirve aunque no haya vencido. */
export function cerrarSesion(payload) {
  const clave = claveSesion(payload);
  ultimaActividad.delete(clave);
  cerradas.set(clave, (payload.exp ?? 0) * 1000);
}

// Limpieza: sesiones cerradas cuyo token ya venció, y actividad vieja.
setInterval(() => {
  const ahora = Date.now();
  for (const [clave, vence] of cerradas) if (vence < ahora) cerradas.delete(clave);
  for (const [clave, ms] of ultimaActividad) if (ahora - ms > 13 * 3600 * 1000) ultimaActividad.delete(clave);
}, LIMPIEZA_MS).unref();
