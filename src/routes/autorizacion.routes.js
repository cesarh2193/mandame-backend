import { Router } from 'express';
import { pool, callProcedure } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { autorizarYNotificar } from '../services/autorizacion.service.js';
import { exigirRepartos, exigirSucursal } from '../services/alcance.service.js';

const router = Router();
router.use(authenticate);

// GET /api/autorizacion/pendientes?sucursalId=
// Solo el día de hoy — un cierre de un día anterior ya no aparece
// aquí, aparece en /autorizados en modo consulta.
router.get('/pendientes', asyncHandler(async (req, res) => {
  if (!req.query.sucursalId) return res.json([]);
  const sucursalId = exigirSucursal(req, req.query.sucursalId);
  const [rows] = await pool.query(
    `SELECT r.reparto_id AS repartoId, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            r.cantidad_entregas AS entregas, (r.estado = 'PENDIENTE') AS cerrado
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     WHERE a.sucursal_id = ? AND r.fecha = CURDATE() AND r.estado = 'PENDIENTE'
     ORDER BY p.nombres`,
    [sucursalId]
  );
  res.json(rows.map((r) => ({ ...r, cerrado: !!r.cerrado })));
}));

// GET /api/autorizacion/autorizados?sucursalId=&fecha=  (modo consulta)
router.get('/autorizados', asyncHandler(async (req, res) => {
  const { fecha } = req.query;
  if (!req.query.sucursalId) return res.json([]);
  const sucursalId = exigirSucursal(req, req.query.sucursalId);
  const [rows] = await pool.query(
    `SELECT r.reparto_id AS repartoId, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            r.cantidad_entregas AS entregas,
            (SELECT TIME_FORMAT(am.fecha_hora, '%H:%i') FROM asistencia_marca am
              WHERE am.asignacion_id = r.asignacion_id
                AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
              ORDER BY am.fecha_hora DESC LIMIT 1) AS horaIngreso,
            (SELECT TIME_FORMAT(am.fecha_hora, '%H:%i') FROM asistencia_marca am
              WHERE am.asignacion_id = r.asignacion_id
                AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
              ORDER BY am.fecha_hora DESC LIMIT 1) AS horaSalida
     FROM reparto r
     JOIN asignacion a ON a.asignacion_id = r.asignacion_id
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     WHERE a.sucursal_id = ? AND r.fecha = ? AND r.estado = 'AUTORIZADO'
     ORDER BY r.fecha_autoriza DESC`,
    [sucursalId, fecha]
  );
  res.json(rows);
}));

// POST /api/autorizacion/autorizar  { repartoIds: [] }
// Llama sp_autorizar_repartos, que además de marcar los repartos
// devuelve los correos de los Gerentes con acceso a esa(s)
// sucursal(es) — este endpoint es el único responsable de mandar
// el correo de verdad; el procedimiento solo entrega la lista.
router.post('/autorizar', requireRole('Supervisor', 'Gerente'), asyncHandler(async (req, res) => {
  const { repartoIds } = req.body;
  if (!Array.isArray(repartoIds) || repartoIds.length === 0) {
    return res.status(400).json({ error: 'Selecciona al menos un cierre para autorizar.' });
  }

  // Todo el lote tiene que ser de CAD del usuario; si uno no lo es, no se autoriza ninguno.
  const ids = await exigirRepartos(req, repartoIds);
  const { autorizados, correosEnviados } = await autorizarYNotificar(ids, req.user.usuarioId);
  res.json({ ok: true, autorizados, correosEnviados });
}));

// POST /api/autorizacion/:repartoId/revertir — Administrador o Supervisor.
// Deshace un cierre de turno ya autorizado que se hizo por error:
// borra la marca de SALIDA de ese día (el motorista vuelve a
// aparecer "en turno" en Cierre de turno, listo para cerrarse bien)
// y marca el reparto como ANULADO (no se borra, queda trazabilidad
// en auditoria). También recalcula el resumen del CAD (cierre_dia).
router.post('/:repartoId/revertir', requireRole('Supervisor'), asyncHandler(async (req, res) => {
  const repartoId = Number(req.params.repartoId);
  if (!repartoId) {
    return res.status(400).json({ error: 'Reparto inválido.' });
  }
  await exigirRepartos(req, [repartoId]);

  try {
    const [resultado] = await callProcedure('sp_revertir_cierre', [repartoId, req.user.usuarioId]);
    res.json({ ok: true, asignacionId: resultado?.asignacionId, sucursalId: resultado?.sucursalId });
  } catch (err) {
    if (err.sqlState === '45000') {
      return res.status(400).json({ error: err.sqlMessage });
    }
    throw err;
  }
}));

export default router;
