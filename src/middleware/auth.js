import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { cargarSesionVigente } from '../services/sesion.service.js';
import { logger } from '../utils/logger.js';
import { revisarActividad } from '../services/inactividad.service.js';

/** Error con código HTTP: errorHandler lo responde tal cual (sin 500). */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Verifica el JWT del header Authorization: Bearer <token> y deja
 * la info del usuario en req.user = { usuarioId, usuario, nombre, roles }.
 * roles es un array (ej. ['Supervisor', 'Motorista']) — un usuario
 * puede tener más de uno, como ya se definió en el diseño.
 */
export async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'No autenticado. Falta el token.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, env.jwt.secret);
  } catch (err) {
    return res.status(401).json({ error: 'Token inválido o vencido.' });
  }

  // Los links públicos de boleta se firman con la misma clave, pero no
  // son una sesión: no tienen usuario ni roles. Sin este chequeo, el
  // token de un link compartido por WhatsApp servía para llamar
  // cualquier ruta que solo pida "estar logueado" (ej. descargar DPI).
  if (payload.scope || !payload.usuarioId) {
    return res.status(401).json({ error: 'Token inválido o vencido.' });
  }

  // Roles, CAD y estado se leen de la base (no del token): así un cambio
  // de permisos o una cuenta desactivada aplica sin esperar las 12h.
  let vigente;
  try {
    vigente = await cargarSesionVigente(payload.usuarioId);
  } catch (err) {
    return next(err);
  }
  if (!vigente) {
    return res.status(401).json({ error: 'Tu cuenta ya no tiene acceso. Contacta a un administrador.' });
  }

  // Sesión abandonada (sin actividad de la persona) o cerrada con "Salir".
  // Cada rechazo queda en la bitácora (scripts/ver-cierres-sesion.js).
  const rechazo = revisarActividad(payload, vigente.roles, req.headers['x-actividad']);
  if (rechazo) {
    const quien = {
      usuarioId: payload.usuarioId, usuario: payload.usuario, roles: vigente.roles,
      ip: req.ip, ruta: `${req.method} ${req.originalUrl.split('?')[0]}`
    };
    if (rechazo.motivo === 'inactiva') {
      logger.audit('sesión cerrada por inactividad', { ...quien, origen: 'servidor', minutosSinActividad: rechazo.minutosSinActividad, limiteMinutos: rechazo.limiteMinutos });
      return res.status(401).json({ error: 'Su sesión se cerró por inactividad. Vuelva a iniciar sesión.', code: 'SESSION_IDLE' });
    }
    logger.audit('uso de sesión ya cerrada', { ...quien, cerradaPor: rechazo.cerradaPor, minutosDesdeCierre: rechazo.minutosDesdeCierre });
    return res.status(401).json({ error: 'Esta sesión ya fue cerrada. Vuelva a iniciar sesión.' });
  }

  req.user = { ...payload, ...vigente };

  // Entró con una contraseña temporal: hasta que la cambie solo puede
  // usar las rutas de /api/auth (ver su usuario y cambiar la contraseña).
  if (vigente.debeCambiarClave && !req.originalUrl.startsWith('/api/auth/')) {
    return res.status(403).json({ error: 'Debes cambiar tu contraseña temporal antes de continuar.', code: 'PASSWORD_CHANGE_REQUIRED' });
  }
  next();
}

/**
 * true si el usuario solo tiene el rol Motorista (ningún rol elevado
 * combinado): a ese perfil se le restringe todo a lo suyo.
 */
export function esMotoristaPuro(req) {
  const roles = req.user?.roles ?? [];
  return roles.length > 0 && roles.every((r) => r === 'Motorista');
}

/** true si el usuario ve todo el personal sin importar la sucursal */
export function veTodoElPersonal(req) {
  const roles = req.user?.roles ?? [];
  return roles.includes('Admin') || roles.includes('Gerente');
}

/** true si el usuario autenticado tiene el rol Administrador */
export function esAdministrador(req) {
  return req.user?.roles?.includes('Admin');
}

/**
 * Bloquea la ruta si el usuario no tiene ninguno de los roles dados.
 * El Administrador siempre pasa, sin importar qué roles pida la ruta.
 */
export function requireRole(...rolesPermitidos) {
  return (req, res, next) => {
    if (esAdministrador(req)) return next();
    const tieneAlguno = req.user?.roles?.some((r) => rolesPermitidos.includes(r));
    if (!tieneAlguno) {
      return res.status(403).json({ error: 'No tienes permiso para esta acción.' });
    }
    next();
  };
}

/**
 * true si el usuario autenticado puede operar sobre esa sucursal:
 * Administrador siempre puede; el resto solo si la sucursal está
 * en su lista de usuario_sucursal (req.user.sucursalIds).
 */
export function tieneAccesoSucursal(req, sucursalId) {
  // Gerente = supervisor general: opera en todos los CAD.
  if (esAdministrador(req) || req.user?.roles?.includes('Gerente')) return true;
  const id = Number(sucursalId);
  return (req.user?.sucursalIds || []).includes(id);
}

/** Middleware listo para usar cuando la sucursal viene en query/body/params */
export function requireAccesoSucursal(getSucursalId) {
  return (req, res, next) => {
    // Sin CAD se deja pasar a propósito: las pantallas consultan antes de
    // que el usuario elija uno, y la consulta con CAD vacío no devuelve filas.
    const sucursalId = getSucursalId(req);
    if (sucursalId && !tieneAccesoSucursal(req, sucursalId)) {
      return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
    }
    next();
  };
}

/**
 * Verifica el token de un link público para subir boleta (?token=... en
 * la URL, o el mismo campo en el body de la subida). A propósito NO pasa
 * por `authenticate`: este JWT no tiene usuarioId ni roles, solo
 * { scope: 'upload_boleta', sucursalId, fecha } — un motorista sin cuenta
 * lo usa desde un link que le comparte su supervisor. Deja el resultado
 * en req.boletaToken para que la ruta nunca confíe en sucursalId/fecha
 * que le mande el cliente por otro lado.
 */
export function verificarTokenBoleta(req, res, next) {
  const token = req.query?.token || req.body?.token;
  if (!token) {
    return res.status(401).json({ error: 'Falta el token del link.' });
  }
  try {
    const payload = jwt.verify(token, env.jwt.secret);
    if (payload.scope !== 'upload_boleta') throw new Error('scope inválido');
    req.boletaToken = { sucursalId: payload.sucursalId, fecha: payload.fecha };
    next();
  } catch {
    return res.status(401).json({ error: 'Este link ya no es válido o venció. Pedile a tu supervisor que te comparta uno nuevo.' });
  }
}
