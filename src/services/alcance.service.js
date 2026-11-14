import { pool } from '../config/db.js';
import { HttpError, tieneAccesoSucursal, esMotoristaPuro, veTodoElPersonal } from '../middleware/auth.js';

// Reglas de alcance por CAD para las operaciones. El frontend ya muestra
// a cada quien solo lo suyo, pero eso se salta llamando la API directo:
// estas validaciones son las que de verdad cuentan.

function idValido(valor) {
  const id = Number(valor);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Trae la asignación y exige que el usuario pueda operarla:
 * - Motorista (solo ese rol): únicamente si la asignación es suya.
 * - Resto: la asignación tiene que ser de uno de sus CAD.
 */
export async function exigirAsignacion(req, asignacionId) {
  const id = idValido(asignacionId);
  if (!id) throw new HttpError(400, 'Asignación inválida.');

  const [[asignacion]] = await pool.query(
    'SELECT asignacion_id AS asignacionId, sucursal_id AS sucursalId, motorista_id AS motoristaId FROM asignacion WHERE asignacion_id = ?',
    [id]
  );
  if (!asignacion) throw new HttpError(404, 'La asignación no existe.');

  if (esMotoristaPuro(req)) {
    if (Number(asignacion.motoristaId) !== Number(req.user.motoristaId)) {
      throw new HttpError(403, 'Solo puedes operar sobre tu propio turno.');
    }
    return asignacion;
  }
  if (!tieneAccesoSucursal(req, asignacion.sucursalId)) {
    throw new HttpError(403, 'No tienes acceso al CAD de esta asignación.');
  }
  return asignacion;
}

/** Exige que todos los cierres (repartos) existan y sean de CAD del usuario. */
export async function exigirRepartos(req, repartoIds) {
  const ids = [...new Set((repartoIds || []).map(idValido))];
  if (ids.length === 0 || ids.includes(null)) throw new HttpError(400, 'Hay cierres inválidos en la selección.');

  const [filas] = await pool.query(
    `SELECT r.reparto_id AS repartoId, a.sucursal_id AS sucursalId
     FROM reparto r JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     WHERE r.reparto_id IN (?)`,
    [ids]
  );
  if (filas.length !== ids.length) throw new HttpError(404, 'Alguno de los cierres seleccionados no existe.');

  const ajeno = filas.find((f) => !tieneAccesoSucursal(req, f.sucursalId));
  if (ajeno) throw new HttpError(403, 'Hay cierres de un CAD al que no tienes acceso.');
  return ids;
}

/** Exige acceso a un CAD que viene del cliente (query/body). */
export function exigirSucursal(req, sucursalId) {
  const id = idValido(sucursalId);
  if (!id) throw new HttpError(400, 'El CAD es requerido.');
  if (!tieneAccesoSucursal(req, id)) throw new HttpError(403, 'No tienes acceso a este CAD.');
  return id;
}

/**
 * Persona que el usuario puede CONSULTAR (ficha, foto, documentos,
 * informe de asistencia), con las mismas reglas que el listado de Personal:
 * Admin y Gerente cualquiera; Motorista solo a sí mismo; el resto, personal
 * cuya sucursal base sea uno de sus CAD.
 */
export async function personaConsultable(req, personaId, columnas) {
  const id = idValido(personaId);
  if (!id) return { persona: null, permitido: false };

  const [[persona]] = await pool.query(
    `SELECT persona_id AS personaId, sucursal_base_id AS sucursalBaseId${columnas ? ', ' + columnas : ''}
     FROM persona WHERE persona_id = ?`,
    [id]
  );
  if (!persona) return { persona: null, permitido: false };

  if (veTodoElPersonal(req)) return { persona, permitido: true };
  if (esMotoristaPuro(req)) return { persona, permitido: Number(req.user.motoristaId) === id };
  return { persona, permitido: tieneAccesoSucursal(req, persona.sucursalBaseId) };
}

/** Persona que el usuario puede MODIFICAR: tiene que ser de uno de sus CAD. */
export async function exigirPersonaEditable(req, personaId) {
  const id = idValido(personaId);
  if (!id) throw new HttpError(400, 'Personal inválido.');

  const [[persona]] = await pool.query(
    'SELECT persona_id AS personaId, sucursal_base_id AS sucursalBaseId FROM persona WHERE persona_id = ?',
    [id]
  );
  if (!persona) throw new HttpError(404, 'Personal no encontrado.');
  if (!tieneAccesoSucursal(req, persona.sucursalBaseId)) {
    throw new HttpError(403, 'Esta persona pertenece a un CAD al que no tienes acceso.');
  }
  return persona;
}

// Datos personales sensibles de la ficha: solo los ven Admin, Gerente y
// Supervisor. El Digitador (y cualquier otro rol) recibe la ficha con
// estos campos vacíos.
const CAMPOS_SENSIBLES = [
  'contactoEmergenciaNombre', 'contactoEmergenciaTelefono', 'contactoEmergenciaRelacion',
  'numeroCuenta', 'banco', 'tipoCuenta', 'igss', 'estadoCivil', 'nombreConyuge',
  'nombrePadre', 'nombreMadre', 'seguroVida'
];

export function puedeVerDatosSensibles(req) {
  const roles = req.user?.roles ?? [];
  return roles.some((r) => ['Admin', 'Gerente', 'Supervisor'].includes(r));
}

export function ocultarSensibles(persona) {
  const copia = { ...persona };
  for (const campo of CAMPOS_SENSIBLES) copia[campo] = null;
  return copia;
}
