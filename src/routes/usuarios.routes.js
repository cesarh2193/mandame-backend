import { Router } from 'express';
import { pool } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { olvidarSesion } from '../services/sesion.service.js';
import { SIN_CLAVE, validarClaveNueva, hashTemporal, enviarLinkClave } from '../services/clave.service.js';

const router = Router();
router.use(authenticate, requireRole('Admin'));

// GET /api/usuarios
router.get('/', asyncHandler(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT u.usuario_id AS id, u.usuario, u.email AS correo, CONCAT(p.nombres,' ',p.apellidos) AS nombre, u.estado,
            u.recibir_notificaciones_cierre = 'S' AS recibirNotificacionesCierre,
            CASE WHEN u.password_hash = 'REQUIERE_RESTABLECER' THEN 'SIN_CLAVE'
                 WHEN u.password_hash LIKE 'TEMP:%' THEN 'TEMPORAL'
                 ELSE 'ACTIVA' END AS estadoClave
     FROM usuario u JOIN persona p ON p.persona_id = u.persona_id
     ORDER BY p.nombres`
  );

  // roles y sucursales por usuario, en consultas simples (evita duplicar filas con un JOIN 1:N)
  const [rolesRows] = await pool.query(
    `SELECT ur.usuario_id, r.nombre AS rol FROM usuario_rol ur JOIN rol r ON r.rol_id = ur.rol_id`
  );
  const rolesPorUsuario = new Map();
  for (const rr of rolesRows) {
    if (!rolesPorUsuario.has(rr.usuario_id)) rolesPorUsuario.set(rr.usuario_id, []);
    rolesPorUsuario.get(rr.usuario_id).push(rr.rol);
  }

  const [sucursalesRows] = await pool.query(
    `SELECT us.usuario_id, s.sucursal_id AS id, s.nombre FROM usuario_sucursal us JOIN sucursal s ON s.sucursal_id = us.sucursal_id`
  );
  const sucursalesPorUsuario = new Map();
  for (const sr of sucursalesRows) {
    if (!sucursalesPorUsuario.has(sr.usuario_id)) sucursalesPorUsuario.set(sr.usuario_id, []);
    sucursalesPorUsuario.get(sr.usuario_id).push({ id: sr.id, nombre: sr.nombre });
  }

  res.json(rows.map((u) => ({
    ...u,
    recibirNotificacionesCierre: !!u.recibirNotificacionesCierre,
    roles: rolesPorUsuario.get(u.id) || [],
    sucursales: sucursalesPorUsuario.get(u.id) || []
  })));
}));

// POST /api/usuarios  { personaId, usuario, correo?, password?, roles: [] }
// Dos formas de dar acceso:
// - Con correo y sin contraseña: se le manda un link para que elija la suya.
// - Con contraseña temporal (tenga o no correo): entra con esa y el
//   sistema le obliga a cambiarla en el primer ingreso.
router.post('/', asyncHandler(async (req, res) => {
  const { personaId, usuario, password, roles = [], sucursalIds = [], recibirNotificacionesCierre = false } = req.body;
  const correo = String(req.body.correo || '').trim() || null;
  if (!personaId || !usuario) {
    return res.status(400).json({ error: 'La persona y el usuario son requeridos.' });
  }
  if (!correo && !password) {
    return res.status(400).json({ error: 'Pon un correo para enviarle la invitación, o una contraseña temporal.' });
  }
  if (password) {
    const error = validarClaveNueva(password);
    if (error) return res.status(400).json({ error });
  }

  const hash = password ? await hashTemporal(password) : SIN_CLAVE;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [result] = await conn.query(
      `INSERT INTO usuario (persona_id, usuario, password_hash, email, recibir_notificaciones_cierre) VALUES (?, ?, ?, ?, ?)`,
      [personaId, usuario, hash, correo, recibirNotificacionesCierre ? 'S' : 'N']
    );
    const usuarioId = result.insertId;

    for (const nombreRol of roles) {
      await conn.query(
        `INSERT INTO usuario_rol (usuario_id, rol_id)
         SELECT ?, rol_id FROM rol WHERE nombre = ?`,
        [usuarioId, nombreRol]
      );
    }

    for (const sucursalId of sucursalIds) {
      await conn.query(`INSERT INTO usuario_sucursal (usuario_id, sucursal_id) VALUES (?, ?)`, [usuarioId, sucursalId]);
    }

    await conn.commit();
    // Sin contraseña temporal: mandar la invitación. Si el correo no se
    // pudo enviar, la respuesta trae el link para compartirlo a mano.
    const invitacion = password ? null : await enviarLinkClave(usuarioId);
    res.status(201).json({ id: usuarioId, invitacion });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// PUT /api/usuarios/:id  { correo, roles: [], nuevaPassword?, estado? }
router.put('/:id', asyncHandler(async (req, res) => {
  const { correo, roles, nuevaPassword, estado, sucursalIds, recibirNotificacionesCierre } = req.body;
  const usuarioId = req.params.id;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    if (correo || estado) {
      await conn.query(
        `UPDATE usuario SET email = COALESCE(?, email), estado = COALESCE(?, estado) WHERE usuario_id = ?`,
        [correo, estado, usuarioId]
      );
    }

    if (typeof recibirNotificacionesCierre === 'boolean') {
      await conn.query(
        `UPDATE usuario SET recibir_notificaciones_cierre = ? WHERE usuario_id = ?`,
        [recibirNotificacionesCierre ? 'S' : 'N', usuarioId]
      );
    }

    if (nuevaPassword) {
      const error = validarClaveNueva(nuevaPassword);
      if (error) {
        await conn.rollback();
        return res.status(400).json({ error });
      }
      // La que pone un Administrador siempre es temporal: la persona la
      // cambia en su próximo ingreso (el Admin no se queda sabiéndola).
      const hash = await hashTemporal(nuevaPassword);
      await conn.query(`UPDATE usuario SET password_hash = ? WHERE usuario_id = ?`, [hash, usuarioId]);
    }

    if (Array.isArray(roles)) {
      await conn.query(`DELETE FROM usuario_rol WHERE usuario_id = ?`, [usuarioId]);
      for (const nombreRol of roles) {
        await conn.query(
          `INSERT INTO usuario_rol (usuario_id, rol_id) SELECT ?, rol_id FROM rol WHERE nombre = ?`,
          [usuarioId, nombreRol]
        );
      }
    }

    if (Array.isArray(sucursalIds)) {
      await conn.query(`DELETE FROM usuario_sucursal WHERE usuario_id = ?`, [usuarioId]);
      for (const sucursalId of sucursalIds) {
        await conn.query(`INSERT INTO usuario_sucursal (usuario_id, sucursal_id) VALUES (?, ?)`, [usuarioId, sucursalId]);
      }
    }

    await conn.commit();
    // Roles/CAD/estado nuevos aplican en el próximo request de esa persona.
    olvidarSesion(usuarioId);
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));


// POST /api/usuarios/:id/invitacion — reenvía el link por correo: de
// activación si la cuenta no tiene contraseña, o de restablecer si ya
// tiene. Si no se pudo mandar, devuelve el link para compartirlo a mano.
router.post('/:id/invitacion', asyncHandler(async (req, res) => {
  const resultado = await enviarLinkClave(Number(req.params.id));
  if (resultado.motivo === 'La cuenta no existe.') return res.status(404).json({ error: resultado.motivo });
  res.json(resultado);
}));

// POST /api/usuarios/invitar-pendientes — manda la invitación a todas las
// cuentas activas que todavía no tienen contraseña (ej. las migradas).
router.post('/invitar-pendientes', asyncHandler(async (req, res) => {
  const [pendientes] = await pool.query(
    `SELECT usuario_id AS id, usuario FROM usuario
     WHERE password_hash = ? AND estado NOT IN ('I', 'BLOQUEADO')`,
    [SIN_CLAVE]
  );
  const resultados = [];
  for (const p of pendientes) {
    const r = await enviarLinkClave(p.id, { devolverLinkSiFalla: false });
    resultados.push({ id: p.id, usuario: p.usuario, enviado: r.enviado, motivo: r.motivo });
  }
  res.json({
    total: resultados.length,
    enviados: resultados.filter((r) => r.enviado).length,
    noEnviados: resultados.filter((r) => !r.enviado)
  });
}));

export default router;
