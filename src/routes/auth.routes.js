import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';
import { env } from '../config/env.js';
import { authenticate } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { cargarRolesYSucursales, olvidarSesion } from '../services/sesion.service.js';
import {
  SIN_CLAVE, esClaveTemporal, claveCoincide, validarClaveNueva, hashDefinitivo, cuentaDesdeLink, enviarLinkClave
} from '../services/clave.service.js';
import { crearLimitador, limitarPorIp, textoEspera } from '../utils/limitador.js';
import { logger } from '../utils/logger.js';
import { minutosInactividad, cerrarSesion, minutosSinActividad } from '../services/inactividad.service.js';

const router = Router();

// Fuerza bruta: 5 intentos fallidos por usuario desde la misma IP, o 20
// desde una misma IP en total, y se frena 15 minutos.
const QUINCE_MIN = 15 * 60 * 1000;
const fallosPorUsuario = crearLimitador({ ventanaMs: QUINCE_MIN, max: 5 });
const fallosPorIp = crearLimitador({ ventanaMs: QUINCE_MIN, max: 20 });
const fallosCambioClave = crearLimitador({ ventanaMs: QUINCE_MIN, max: 5 });

// Rutas públicas de contraseña: pocas por IP para que no se usen para
// mandar correos en masa ni para probar links.
const limiteRutasPublicas = limitarPorIp({
  ventanaMs: QUINCE_MIN, max: 10,
  mensaje: 'Demasiados intentos. Espera unos minutos y vuelve a probar.'
});

function firmarToken({ usuarioId, usuario, nombre, roles, sucursales, motoristaId }) {
  return jwt.sign(
    { usuarioId, usuario, nombre, roles, sucursalIds: sucursales.map((s) => s.id), motoristaId },
    env.jwt.secret,
    { expiresIn: env.jwt.expiresIn }
  );
}

function datosUsuario({ nombre, roles, sucursales, motoristaId, debeCambiarClave }) {
  return {
    nombre, roles, rolActivo: roles[0] || null, sucursales, motoristaId, debeCambiarClave: !!debeCambiarClave,
    minutosInactividad: minutosInactividad(roles)
  };
}

// POST /api/auth/login
router.post('/login', asyncHandler(async (req, res) => {
  const { usuario, password } = req.body || {};
  if (!usuario || !password) {
    return res.status(400).json({ error: 'Usuario y contraseña son requeridos.' });
  }

  const claveUsuario = `${req.ip}|${String(usuario).trim().toLowerCase()}`;
  const espera = fallosPorUsuario.segundosBloqueado(claveUsuario) || fallosPorIp.segundosBloqueado(req.ip);
  if (espera) {
    return res.status(429).json({ error: `Demasiados intentos fallidos. Espera ${textoEspera(espera)} y vuelve a intentar.` });
  }

  const [rows] = await pool.query(
    `SELECT u.usuario_id, u.usuario, u.password_hash, u.estado,
            CONCAT(p.nombres, ' ', p.apellidos) AS nombre
     FROM usuario u JOIN persona p ON p.persona_id = u.persona_id
     WHERE u.usuario = ?`,
    [usuario]
  );
  const cuenta = rows[0];

  function fallo() {
    fallosPorUsuario.registrar(claveUsuario);
    fallosPorIp.registrar(req.ip);
    logger.warn('Login fallido', { usuario: String(usuario).slice(0, 50), ip: req.ip });
    // Mismo mensaje si no existe el usuario o si la contraseña no
    // coincide: no hay que darle pistas a quien adivina usuarios.
    return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
  }

  if (!cuenta) return fallo();

  if (cuenta.password_hash === SIN_CLAVE) {
    return res.status(403).json({
      error: 'Tu cuenta todavía no tiene contraseña. Usa el link que te llegó por correo, o toca "¿Olvidaste tu contraseña?" para recibir uno nuevo.',
      code: 'PASSWORD_RESET_REQUIRED'
    });
  }

  if (cuenta.estado === 'BLOQUEADO' || cuenta.estado === 'I') {
    return res.status(403).json({ error: 'Esta cuenta está inactiva. Contacta a un administrador.' });
  }

  if (!(await claveCoincide(password, cuenta.password_hash))) return fallo();

  fallosPorUsuario.limpiar(claveUsuario);
  const { roles, sucursales, motoristaId } = await cargarRolesYSucursales(cuenta.usuario_id);
  const token = firmarToken({ usuarioId: cuenta.usuario_id, usuario: cuenta.usuario, nombre: cuenta.nombre, roles, sucursales, motoristaId });

  await pool.query(`UPDATE usuario SET ultimo_acceso = NOW() WHERE usuario_id = ?`, [cuenta.usuario_id]);

  res.json({
    token,
    usuario: datosUsuario({
      nombre: cuenta.nombre, roles, sucursales, motoristaId,
      debeCambiarClave: esClaveTemporal(cuenta.password_hash)
    })
  });
}));

// POST /api/auth/restablecer — reemplazado. Dejaba poner contraseña a
// cualquier cuenta migrada sabiendo solo el usuario. Ahora se hace con
// el link por correo (/olvide-clave y /definir-clave).
router.post('/restablecer', (req, res) => {
  res.status(410).json({ error: 'Esta opción ya no existe. Usa "¿Olvidaste tu contraseña?" para recibir un link en tu correo.' });
});

// POST /api/auth/olvide-clave  { usuario }  (usuario o correo)
// Siempre responde lo mismo, exista o no la cuenta, para no revelar qué
// usuarios o correos están registrados. El link solo viaja por correo.
router.post('/olvide-clave', limiteRutasPublicas, asyncHandler(async (req, res) => {
  const dato = String(req.body?.usuario || '').trim();
  const respuesta = { ok: true, mensaje: 'Si el usuario existe y tiene correo registrado, te enviamos un link para cambiar la contraseña.' };
  if (!dato) return res.json(respuesta);

  const [[cuenta]] = await pool.query(
    `SELECT usuario_id AS usuarioId FROM usuario
     WHERE (usuario = ? OR email = ?) AND estado NOT IN ('I', 'BLOQUEADO') AND email IS NOT NULL AND email <> ''
     LIMIT 1`,
    [dato, dato]
  );
  if (cuenta) {
    const resultado = await enviarLinkClave(cuenta.usuarioId, { devolverLinkSiFalla: false });
    logger.audit('olvide-clave', { usuarioId: cuenta.usuarioId, enviado: resultado.enviado, ip: req.ip });
  }
  res.json(respuesta);
}));

// GET /api/auth/definir-clave?token=  — datos para mostrar en la pantalla del link
router.get('/definir-clave', limiteRutasPublicas, asyncHandler(async (req, res) => {
  const cuenta = await cuentaDesdeLink(req.query.token);
  if (!cuenta) {
    return res.status(400).json({ error: 'Este link ya se usó o venció. Pide uno nuevo con "¿Olvidaste tu contraseña?" o a tu administrador.' });
  }
  res.json({ usuario: cuenta.usuario, nombre: cuenta.nombre, tipo: cuenta.tipo });
}));

// POST /api/auth/definir-clave  { token, nueva }
// Activa una cuenta nueva/migrada o restablece la contraseña con el link.
router.post('/definir-clave', limiteRutasPublicas, asyncHandler(async (req, res) => {
  const { token, nueva } = req.body || {};
  const cuenta = await cuentaDesdeLink(token);
  if (!cuenta) {
    return res.status(400).json({ error: 'Este link ya se usó o venció. Pide uno nuevo con "¿Olvidaste tu contraseña?" o a tu administrador.' });
  }
  const error = validarClaveNueva(nueva);
  if (error) return res.status(400).json({ error });

  await pool.query('UPDATE usuario SET password_hash = ? WHERE usuario_id = ?', [await hashDefinitivo(nueva), cuenta.usuarioId]);
  olvidarSesion(cuenta.usuarioId);
  logger.audit('clave definida por link', { usuarioId: cuenta.usuarioId, tipo: cuenta.tipo, ip: req.ip });
  res.json({ ok: true, usuario: cuenta.usuario });
}));

// POST /api/auth/cambiar-clave  { actual, nueva }  — desde la sesión.
// También es el paso obligatorio cuando entró con una contraseña temporal.
router.post('/cambiar-clave', authenticate, asyncHandler(async (req, res) => {
  const { actual, nueva } = req.body || {};
  const clave = `cambio|${req.user.usuarioId}`;
  const espera = fallosCambioClave.segundosBloqueado(clave);
  if (espera) {
    return res.status(429).json({ error: `Demasiados intentos. Espera ${textoEspera(espera)} y vuelve a intentar.` });
  }

  const [[cuenta]] = await pool.query('SELECT password_hash AS passwordHash FROM usuario WHERE usuario_id = ?', [req.user.usuarioId]);
  if (!cuenta || !(await claveCoincide(actual, cuenta.passwordHash))) {
    fallosCambioClave.registrar(clave);
    return res.status(400).json({ error: 'La contraseña actual no es correcta.' });
  }
  const error = validarClaveNueva(nueva);
  if (error) return res.status(400).json({ error });
  if (String(nueva) === String(actual)) {
    return res.status(400).json({ error: 'La contraseña nueva tiene que ser distinta a la actual.' });
  }

  fallosCambioClave.limpiar(clave);
  await pool.query('UPDATE usuario SET password_hash = ? WHERE usuario_id = ?', [await hashDefinitivo(nueva), req.user.usuarioId]);
  olvidarSesion(req.user.usuarioId);
  logger.audit('clave cambiada en sesión', { usuarioId: req.user.usuarioId, ip: req.ip });
  res.json({ ok: true });
}));

// GET /api/auth/me
router.get('/me', authenticate, asyncHandler(async (req, res) => {
  const { roles, sucursales, motoristaId } = await cargarRolesYSucursales(req.user.usuarioId);
  res.json(datosUsuario({ nombre: req.user.nombre, roles, sucursales, motoristaId, debeCambiarClave: req.user.debeCambiarClave }));
}));

// POST /api/auth/actividad — el navegador avisa que la persona sigue
// usando el sistema (authenticate ya registra el header X-Actividad).
router.post('/actividad', authenticate, (req, res) => res.status(204).end());

// POST /api/auth/logout  { motivo? } — "Cerrar sesión" o cierre por
// inactividad desde la pantalla (motivo: 'inactividad'): el token deja de
// servir en el servidor, no solo en el navegador. Queda en la bitácora.
router.post('/logout', authenticate, (req, res) => {
  const porInactividad = req.body?.motivo === 'inactividad';
  const quien = {
    usuarioId: req.user.usuarioId, usuario: req.user.usuario, roles: req.user.roles, ip: req.ip
  };
  if (porInactividad) {
    logger.audit('sesión cerrada por inactividad', {
      ...quien, origen: 'pantalla', minutosSinActividad: minutosSinActividad(req.user), limiteMinutos: minutosInactividad(req.user.roles)
    });
  } else {
    logger.audit('cierre de sesión', quien);
  }
  cerrarSesion(req.user, porInactividad ? 'inactividad' : 'salir');
  res.status(204).end();
});

export default router;
