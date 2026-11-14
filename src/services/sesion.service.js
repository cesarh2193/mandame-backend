import { pool } from '../config/db.js';
import { esClaveTemporal } from './clave.service.js';

/**
 * Roles, CAD y motoristaId de un usuario, leídos de la base.
 *
 * Admin y Gerente reciben TODOS los CAD activos: el Gerente es un
 * supervisor general, así que opera en cualquier CAD aunque no tenga
 * ninguno asignado en usuario_sucursal. (Los correos de resumen de
 * cierre sí siguen yendo solo a los Gerentes asignados a ese CAD —
 * eso lo decide sp_autorizar_repartos.)
 */
export async function cargarRolesYSucursales(usuarioId) {
  const [roles] = await pool.query(
    `SELECT r.nombre FROM usuario_rol ur JOIN rol r ON r.rol_id = ur.rol_id WHERE ur.usuario_id = ?`,
    [usuarioId]
  );
  const nombresRoles = roles.map((r) => r.nombre);
  const veTodos = nombresRoles.includes('Admin') || nombresRoles.includes('Gerente');

  let sucursales;
  if (veTodos) {
    const [todas] = await pool.query(`SELECT sucursal_id AS id, nombre FROM sucursal WHERE estado = 'A' AND visible_operativa = 1`);
    sucursales = todas;
  } else {
    const [propias] = await pool.query(
      `SELECT s.sucursal_id AS id, s.nombre
       FROM usuario_sucursal us JOIN sucursal s ON s.sucursal_id = us.sucursal_id
       WHERE us.usuario_id = ? AND s.estado = 'A' AND s.visible_operativa = 1`,
      [usuarioId]
    );
    sucursales = propias;
  }

  // Si la persona detrás de este usuario también es motorista (mismo
  // persona_id en la tabla motorista), guardamos su motoristaId para que
  // el rol Motorista pueda operar únicamente sobre lo suyo sin depender
  // de que el frontend le mande el id correcto.
  const [[motorista]] = await pool.query(
    `SELECT m.persona_id AS motoristaId
     FROM usuario u JOIN motorista m ON m.persona_id = u.persona_id
     WHERE u.usuario_id = ?`,
    [usuarioId]
  );

  return { roles: nombresRoles, sucursales, motoristaId: motorista?.motoristaId ?? null };
}

// El token de sesión dura 12h, pero los roles/CAD/estado se vuelven a
// leer de la base en cada request (con un caché corto) para que quitarle
// un CAD a alguien, cambiarle el rol o desactivarlo aplique enseguida,
// sin esperar a que vuelva a iniciar sesión.
const CACHE_MS = 30 * 1000;
const cache = new Map();

/** Datos vigentes de la sesión, o null si el usuario ya no puede entrar. */
export async function cargarSesionVigente(usuarioId) {
  const id = Number(usuarioId);
  const guardado = cache.get(id);
  if (guardado && guardado.expira > Date.now()) return guardado.datos;

  const [[cuenta]] = await pool.query(
    'SELECT estado, password_hash AS passwordHash FROM usuario WHERE usuario_id = ?',
    [id]
  );

  let datos = null;
  const puedeEntrar = cuenta
    && cuenta.estado !== 'I'
    && cuenta.estado !== 'BLOQUEADO'
    && cuenta.passwordHash !== 'REQUIERE_RESTABLECER';
  if (puedeEntrar) {
    const { roles, sucursales, motoristaId } = await cargarRolesYSucursales(id);
    datos = { roles, sucursalIds: sucursales.map((s) => s.id), motoristaId, debeCambiarClave: esClaveTemporal(cuenta.passwordHash) };
  }

  cache.set(id, { datos, expira: Date.now() + CACHE_MS });
  return datos;
}

/** Fuerza a releer la sesión de ese usuario en su próximo request. */
export function olvidarSesion(usuarioId) {
  cache.delete(Number(usuarioId));
}
