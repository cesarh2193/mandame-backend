import { Router } from 'express';
import { pool, callProcedure } from '../config/db.js';
import { authenticate, requireRole, requireAccesoSucursal } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { autorizarYNotificar } from '../services/autorizacion.service.js';
import { exigirAsignacion } from '../services/alcance.service.js';

const router = Router();
router.use(authenticate);

async function existePlanificacion(sucursalId, fecha) {
  const [[{ existe }]] = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM planificacion WHERE sucursal_id = ? AND fecha = ?) AS existe`,
    [sucursalId, fecha]
  );
  return !!existe;
}

// GET /api/asignaciones/disponibles?sucursalId=&fecha=
// Trae motoristas de la sucursal (por sucursal_base_id) y también
// candidatos de otras sucursales que estén libres ese día — eso es
// lo que alimenta la sección "traer motorista de otro CAD".
//
// Antes de nada valida que ya exista planificación para ese CAD y
// esa fecha: sin eso no tiene sentido mostrar motoristas para asignar
// (y así el control de planificación no queda como paso opcional).
router.get('/disponibles', requireAccesoSucursal((req) => req.query.sucursalId), asyncHandler(async (req, res) => {
  const { sucursalId, fecha } = req.query;
  // Los de tipo TURNO normalmente solo se ofrecen sáb/dom (su horario
  // habitual). ?esFeriado=true lo salta para un día entre semana que sea
  // feriado, donde también tienen que entrar — lo decide quien asigna,
  // no queda calculado solo, porque no llevamos un calendario de feriados.
  const esFeriado = req.query.esFeriado === 'true';

  if (!(await existePlanificacion(sucursalId, fecha))) {
    return res.json({ sinPlanificacion: true, motoristas: [] });
  }

  const condicionTurno = esFeriado ? '1=1' : '(m.tipo_motorista = \'FIJO\' OR DAYOFWEEK(?) IN (1,7))';
  const paramsTurno = esFeriado ? [] : [fecha];

  const [rows] = await pool.query(
    `SELECT m.persona_id AS motoristaId, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            m.tipo_motorista AS tipoMotorista,
            NOT EXISTS (
              SELECT 1 FROM asignacion a
              WHERE a.motorista_id = m.persona_id AND a.estado = 'A'
                AND ? BETWEEN a.fecha_inicio AND a.fecha_fin
            ) AND NOT EXISTS (
              SELECT 1 FROM asistencia_marca am
              JOIN asignacion a2 ON a2.asignacion_id = am.asignacion_id
              WHERE a2.motorista_id = m.persona_id AND DATE(am.fecha_hora) = ?
            ) AS disponible
     FROM motorista m
     JOIN persona p ON p.persona_id = m.persona_id
     WHERE p.sucursal_base_id = ? AND m.estado = 'A' AND p.estado = 'A'
       AND ${condicionTurno}
     ORDER BY (m.tipo_motorista = 'FIJO') DESC, p.nombres`,
    [fecha, fecha, sucursalId, ...paramsTurno]
  );

  res.json({ sinPlanificacion: false, motoristas: rows.map((r) => ({ ...r, disponible: !!r.disponible })) });
}));

// GET /api/asignaciones/buscar-otro-cad?sucursalId=&fecha=&q=
// Motoristas de OTRAS sucursales, para cubrir emergencia (tipo APOYO)
// en el CAD que se está viendo. Se muestran TODOS los que coincidan
// con la búsqueda (activos), no solo los libres — así el supervisor ve
// también por qué alguien no se puede agregar. Solo bloquea tener un
// turno ABIERTO en otro CAD (ingreso marcado hoy sin salida todavía);
// si ya cerró turno en su CAD de origen, puede cubrir en este sin
// problema el mismo día.
router.get('/buscar-otro-cad', requireAccesoSucursal((req) => req.query.sucursalId), asyncHandler(async (req, res) => {
  const { sucursalId, fecha, q = '' } = req.query;

  const [rows] = await pool.query(
    `SELECT m.persona_id AS motoristaId, CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            s.nombre AS sucursalBase, m.tipo_motorista AS tipoMotorista,
            (SELECT s2.nombre
               FROM asignacion a2
               JOIN asistencia_marca ing2
                 ON ing2.asignacion_id = a2.asignacion_id
                AND ing2.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
                AND DATE(ing2.fecha_hora) = ?
               LEFT JOIN asistencia_marca sal2
                 ON sal2.asignacion_id = a2.asignacion_id
                AND sal2.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
                AND DATE(sal2.fecha_hora) = ?
               JOIN sucursal s2 ON s2.sucursal_id = a2.sucursal_id
              WHERE a2.motorista_id = m.persona_id AND sal2.marca_id IS NULL
              LIMIT 1) AS cadConIngresoAbierto
     FROM motorista m
     JOIN persona p ON p.persona_id = m.persona_id
     JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
     WHERE p.sucursal_base_id <> ? AND m.estado = 'A' AND p.estado = 'A'
       AND CONCAT(p.nombres,' ',p.apellidos) LIKE CONCAT('%', ?, '%')
     ORDER BY p.nombres
     LIMIT 20`,
    [fecha, fecha, sucursalId, q]
  );

  res.json(rows.map((r) => ({ ...r, disponible: !r.cadConIngresoAbierto })));
}));

// POST /api/asignaciones/lote  { sucursalId, fechaInicio, fechaFin, tipo, motoristaIds: [] }
// Asigna y, de una vez, marca el ingreso de asistencia de cada motorista
// recién asignado (así el supervisor no tiene que repetir el paso en
// la pantalla de Asistencia).
router.post('/lote',
  requireRole('Supervisor', 'Gerente'),
  requireAccesoSucursal((req) => req.body.sucursalId),
  asyncHandler(async (req, res) => {
    const { sucursalId, fechaInicio, fechaFin, tipo, motoristaIds } = req.body;
    if (!Array.isArray(motoristaIds) || motoristaIds.length === 0) {
      return res.status(400).json({ error: 'Selecciona al menos un motorista.' });
    }
    if (!(await existePlanificacion(sucursalId, fechaInicio))) {
      return res.status(409).json({ error: 'Primero registra la planificación de este CAD para esta fecha en Planificación.' });
    }
    // Cada motorista se asigna con su propia llamada a la SP, y no en
    // una sola con todos los IDs juntos: si uno ya tiene una asignación
    // titular activa ese día (típico de una condición de carrera — otro
    // supervisor lo asignó, o le dieron "Descanso" momentos antes), el
    // trigger de la base de datos rechaza esa fila con un error —  antes
    // eso hacía fallar la llamada completa y NINGÚN motorista del lote
    // quedaba asignado, aunque el resto estuviera perfectamente bien.
    const fallidos = [];
    for (const motoristaId of motoristaIds) {
      try {
        await callProcedure('sp_asignar_motoristas_lote', [
          String(motoristaId), sucursalId, fechaInicio, fechaFin, tipo, req.user.usuarioId
        ]);
      } catch (err) {
        if (err.sqlState !== '45000') throw err;
        fallidos.push({ motoristaId, motivo: err.sqlMessage || 'No se pudo asignar.' });
      }
    }

    const [creadas] = await pool.query(
      `SELECT asignacion_id FROM asignacion
       WHERE sucursal_id = ? AND fecha_inicio = ? AND fecha_fin = ? AND tipo_asignacion = ?
         AND estado = 'A' AND motorista_id IN (?)`,
      [sucursalId, fechaInicio, fechaFin, tipo, motoristaIds]
    );

    // Cada asignación se marca por separado: si una ya tenía ingreso
    // marcado ese día (reintento de un doble clic, o una asignación que
    // ya existía de antes), esa sola falla con duplicado y se salta, en
    // vez de que un solo motorista tire todo el lote — sin esto, un
    // error a mitad del ciclo dejaba a medias las asignaciones/ingresos
    // ya hechos en la misma llamada, y el usuario solo veía un error
    // genérico sin saber qué sí se guardó.
    let conIngreso = 0;
    for (const { asignacion_id } of creadas) {
      try {
        await callProcedure('sp_marcar_ingreso', [asignacion_id, req.user.usuarioId]);
        conIngreso += 1;
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
      }
    }

    res.status(201).json({ ok: true, asignados: creadas.length, conIngreso, fallidos });
  })
);

// GET /api/asignaciones?sucursalId=  (activas hoy, con estado de ingreso)
router.get('/', requireAccesoSucursal((req) => req.query.sucursalId), asyncHandler(async (req, res) => {
  const { sucursalId } = req.query;
  const [rows] = await pool.query(
    `SELECT a.asignacion_id AS asignacionId, p.codigo_interno AS codigo,
            CONCAT(p.nombres,' ',p.apellidos) AS nombre,
            a.tipo_asignacion AS tipoAsignacion,
            EXISTS (
              SELECT 1 FROM asistencia_marca am
              WHERE am.asignacion_id = a.asignacion_id
                AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
                AND DATE(am.fecha_hora) = CURDATE()
            ) AS marcoIngreso,
            (SELECT TIME_FORMAT(am.fecha_hora, '%H:%i') FROM asistencia_marca am
              WHERE am.asignacion_id = a.asignacion_id
                AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
                AND DATE(am.fecha_hora) = CURDATE() LIMIT 1) AS horaIngreso,
            EXISTS (
              SELECT 1 FROM asistencia_marca am
              WHERE am.asignacion_id = a.asignacion_id
                AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'SALIDA')
                AND DATE(am.fecha_hora) = CURDATE()
            ) AS cerroTurno
     FROM asignacion a
     JOIN motorista m ON m.persona_id = a.motorista_id
     JOIN persona p ON p.persona_id = m.persona_id
     WHERE a.sucursal_id = ? AND a.estado = 'A' AND CURDATE() BETWEEN a.fecha_inicio AND a.fecha_fin
     ORDER BY p.nombres`,
    [sucursalId]
  );
  res.json(rows.map((r) => ({ ...r, marcoIngreso: !!r.marcoIngreso, cerroTurno: !!r.cerroTurno })));
}));

// POST /api/asignaciones/descanso  { sucursalId, fecha, motoristaIds: [] }
// Día de descanso PAGADO para motoristas Fijos: a diferencia de un
// Turno (que solo trabaja fin de semana y cobra por día trabajado), un
// Fijo trabaja todos los días salvo un día libre a la semana que no
// tiene un día fijo (a veces lunes, a veces jueves...) — pero ese día
// igual se le paga completo. En vez de mandarlo a marcar ingreso/salida
// y cerrar turno con 0 repartos (que ya no se permite, ver el mínimo
// de 1 repartos en cierre-turno.routes.js), este endpoint hace todo el
// ciclo de una sola vez: asigna, marca ingreso/salida con un horario
// nominal de 8 horas (no son horas reales trabajadas, son solo para
// que "horas trabajadas" del informe semanal no quede en 0), cierra el
// turno con 0 repartos y una observación explícita, y autoriza — así
// ese día cuenta como pagado en el Informe semanal exactamente igual
// que un día normal, sin que nadie tenga que pasar por Cierre de turno.
//
// Solo aplica a motoristas Fijos: un Turno no tiene este concepto de
// "día libre pagado entre semana", así que se rechaza si alguno de los
// seleccionados no es Fijo.
router.post('/descanso',
  requireRole('Supervisor', 'Gerente'),
  requireAccesoSucursal((req) => req.body.sucursalId),
  asyncHandler(async (req, res) => {
    const { sucursalId, fecha, motoristaIds } = req.body;
    if (!Array.isArray(motoristaIds) || motoristaIds.length === 0) {
      return res.status(400).json({ error: 'Selecciona al menos un motorista.' });
    }

    const [tipos] = await pool.query(
      `SELECT persona_id AS motoristaId, tipo_motorista AS tipoMotorista
       FROM motorista WHERE persona_id IN (?)`,
      [motoristaIds]
    );
    const algunNoFijo = tipos.some((t) => t.tipoMotorista !== 'FIJO');
    if (algunNoFijo || tipos.length !== motoristaIds.length) {
      return res.status(400).json({ error: 'El descanso pagado solo aplica a motoristas Fijos. Quita de la selección a los de Turno.' });
    }

    const [[tarifaFijo]] = await pool.query(
      `SELECT tarifa_id AS id FROM tarifa
       WHERE tipo = 'FIJO' AND estado = 'A' AND descripcion NOT LIKE '%ASUETO%'
       ORDER BY tarifa_id LIMIT 1`
    );
    if (!tarifaFijo) {
      return res.status(409).json({ error: 'No hay una tarifa activa de tipo Fijo configurada en Catálogos > Tarifas.' });
    }

    await callProcedure('sp_asignar_motoristas_lote', [
      motoristaIds.join(','), sucursalId, fecha, fecha, 'TITULAR', req.user.usuarioId
    ]);

    const [creadas] = await pool.query(
      `SELECT asignacion_id FROM asignacion
       WHERE sucursal_id = ? AND fecha_inicio = ? AND fecha_fin = ? AND tipo_asignacion = 'TITULAR'
         AND estado = 'A' AND motorista_id IN (?)`,
      [sucursalId, fecha, fecha, motoristaIds]
    );

    // Cada asignación se procesa por separado: si ya tenía su ingreso de
    // descanso marcado (reintento de un doble clic sobre la misma
    // selección), esa sola se salta en vez de tirar toda la petición —
    // mismo criterio que ya se aplicó en POST /lote.
    const repartoIds = [];
    for (const { asignacion_id } of creadas) {
      try {
        await pool.query(
          `INSERT INTO asistencia_marca (asignacion_id, tipo_marca_id, fecha_hora, usuario_registro_id)
           VALUES (?, (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO'), ?, ?)`,
          [asignacion_id, `${fecha} 08:00:00`, req.user.usuarioId]
        );
        const [repartoRow] = await callProcedure('sp_cerrar_turno', [
          asignacion_id, 0, tarifaFijo.id, null, 0, 'Día de Descanso',
          req.user.usuarioId, `${fecha} 16:00:00`
        ]);
        repartoIds.push(repartoRow.repartoId);
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
      }
    }

    if (repartoIds.length === 0) {
      return res.status(409).json({ error: 'Ninguno de los motoristas seleccionados estaba disponible para asignar hoy.' });
    }

    const { autorizados, correosEnviados } = await autorizarYNotificar(repartoIds, req.user.usuarioId);
    res.status(201).json({ ok: true, descansados: repartoIds.length, autorizados, correosEnviados });
  })
);

// POST /api/asignaciones/:id/anular
router.post('/:id/anular', requireRole('Supervisor', 'Gerente'), asyncHandler(async (req, res) => {
  const { asignacionId } = await exigirAsignacion(req, req.params.id);
  await callProcedure('sp_anular_asignacion', [asignacionId]);
  res.json({ ok: true });
}));

export default router;
