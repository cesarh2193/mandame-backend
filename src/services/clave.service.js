import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';
import { env } from '../config/env.js';
import { enviarCorreo, plantillaLinkClave } from '../utils/mailer.js';
import { logger } from '../utils/logger.js';

// Estados de contraseña guardados en usuario.password_hash, sin cambiar
// la tabla:
// - 'REQUIERE_RESTABLECER': la cuenta todavía no tiene contraseña (cuenta
//   migrada o usuario nuevo invitado por correo). Solo entra con el link.
// - 'TEMP:<bcrypt>': contraseña temporal puesta por un Administrador. Sirve
//   para entrar una vez y el sistema obliga a cambiarla antes de seguir.
// - '<bcrypt>': contraseña normal elegida por la persona.
export const SIN_CLAVE = 'REQUIERE_RESTABLECER';
const PREFIJO_TEMPORAL = 'TEMP:';

export function esClaveTemporal(hash) {
  return typeof hash === 'string' && hash.startsWith(PREFIJO_TEMPORAL);
}

/** Devuelve el mensaje de error si la contraseña no cumple, o null si está bien. */
export function validarClaveNueva(clave) {
  const texto = String(clave ?? '');
  if (texto.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (Buffer.byteLength(texto) > 72) return 'La contraseña es demasiado larga (máximo 72 caracteres).';
  if (!/[A-Za-zÁÉÍÓÚáéíóúÑñ]/.test(texto) || !/\d/.test(texto)) {
    return 'La contraseña debe tener letras y números.';
  }
  return null;
}

export async function hashDefinitivo(clave) {
  return bcrypt.hash(String(clave), 10);
}

export async function hashTemporal(clave) {
  return PREFIJO_TEMPORAL + (await bcrypt.hash(String(clave), 10));
}

export async function claveCoincide(clave, hash) {
  if (!hash || hash === SIN_CLAVE) return false;
  const real = esClaveTemporal(hash) ? hash.slice(PREFIJO_TEMPORAL.length) : hash;
  return bcrypt.compare(String(clave), real);
}

// Huella del hash actual: va dentro del link. Al cambiar la contraseña
// cambia el hash, la huella deja de coincidir y el link queda inválido.
// Así cada link sirve una sola vez, sin guardar nada en la base.
function huella(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash)).digest('hex').slice(0, 24);
}

const VIGENCIA = { activar: '72h', restablecer: '1h' };

function crearLink(cuenta, tipo) {
  const token = jwt.sign(
    { scope: 'definir_clave', tipo, usuarioId: cuenta.usuarioId, h: huella(cuenta.passwordHash) },
    env.jwt.secret,
    { expiresIn: VIGENCIA[tipo] }
  );
  const base = String(env.frontendUrl).replace(/\/+$/, '');
  return `${base}/definir-clave?token=${encodeURIComponent(token)}`;
}

async function cargarCuenta(usuarioId) {
  const [[cuenta]] = await pool.query(
    `SELECT u.usuario_id AS usuarioId, u.usuario, u.email, u.estado, u.password_hash AS passwordHash,
            CONCAT(p.nombres, ' ', p.apellidos) AS nombre
     FROM usuario u JOIN persona p ON p.persona_id = u.persona_id
     WHERE u.usuario_id = ?`,
    [usuarioId]
  );
  return cuenta || null;
}

/**
 * Valida un link de "definir contraseña" y devuelve la cuenta, o null si
 * venció, ya se usó, es de otra cosa o la cuenta está inactiva.
 */
export async function cuentaDesdeLink(token) {
  let payload;
  try {
    payload = jwt.verify(String(token || ''), env.jwt.secret);
  } catch {
    return null;
  }
  if (payload.scope !== 'definir_clave' || !payload.usuarioId) return null;

  const cuenta = await cargarCuenta(payload.usuarioId);
  if (!cuenta || cuenta.estado === 'I' || cuenta.estado === 'BLOQUEADO') return null;
  if (huella(cuenta.passwordHash) !== payload.h) return null;
  return { ...cuenta, tipo: payload.tipo };
}

/**
 * Manda por correo el link para activar la cuenta (sin contraseña todavía)
 * o restablecerla. Si no hay correo configurado, la cuenta no tiene correo
 * o el envío falla, devuelve el link para que el Administrador lo comparta
 * por otro medio (WhatsApp). Nunca lanza por un problema de correo.
 */
export async function enviarLinkClave(usuarioId, { devolverLinkSiFalla = true } = {}) {
  const cuenta = await cargarCuenta(usuarioId);
  if (!cuenta) return { enviado: false, motivo: 'La cuenta no existe.' };

  const tipo = cuenta.passwordHash === SIN_CLAVE ? 'activar' : 'restablecer';
  const link = crearLink(cuenta, tipo);
  const respuesta = (enviado, motivo) => ({
    enviado,
    tipo,
    correo: cuenta.email || null,
    motivo,
    ...(enviado || !devolverLinkSiFalla ? {} : { link })
  });

  if (!cuenta.email) return respuesta(false, 'La cuenta no tiene correo.');

  try {
    const { enviado } = await enviarCorreo({
      para: cuenta.email,
      ...plantillaLinkClave({ nombre: cuenta.nombre, usuario: cuenta.usuario, link, tipo, vigencia: VIGENCIA[tipo] })
    });
    return respuesta(enviado, enviado ? undefined : 'El correo del sistema no está configurado.');
  } catch (err) {
    logger.error('No se pudo enviar el link de contraseña: ' + err.message, { usuarioId, stack: err.stack });
    return respuesta(false, 'No se pudo enviar el correo.');
  }
}
