import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { pool } from '../config/db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { personaConsultable, exigirPersonaEditable, exigirSucursal, puedeVerDatosSensibles, ocultarSensibles } from '../services/alcance.service.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { TIPOS_DOCUMENTO_PERSONAL } from '../config/documentosPersonal.js';
import { esExtensionHeic, elegirExtensionPorNombre, convertirHeicSiCorresponde } from '../utils/imagenHeic.js';

const router = Router();

// ¿Ya se corrió scripts/agregar-motivo-baja-personal.js? Mientras no, la
// lista carga igual (sin fecha ni motivo de baja) en vez de fallar.
let hayColumnasBaja = null;
async function columnasBajaListas() {
  if (hayColumnasBaja) return true;
  const [[{ n }]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'persona' AND COLUMN_NAME IN ('motivo_baja', 'fecha_baja', 'baja_usuario_id')`
  );
  hayColumnasBaja = Number(n) === 3;
  return hayColumnasBaja;
}
const SIN_SCRIPT_BAJA = 'Falta actualizar la base de datos para guardar el motivo de baja (scripts/agregar-motivo-baja-personal.js).';

router.use(authenticate);

export const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads', 'personal');
export const DOCUMENTOS_DIR = path.join(UPLOADS_DIR, 'documentos');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DOCUMENTOS_DIR, { recursive: true });

const EXTENSIONES_FOTO = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'image/heic': '.heic', 'image/heif': '.heif'
};
const EXTENSIONES_DOCUMENTO = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'image/heic': '.heic', 'image/heif': '.heif'
};
const TIPOS_DOCUMENTO = TIPOS_DOCUMENTO_PERSONAL.map((d) => d.tipo);

const uploadFoto = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      const ext = EXTENSIONES_FOTO[file.mimetype] || elegirExtensionPorNombre(file.originalname) || '.jpg';
      cb(null, `${req.params.id}-${Date.now()}${ext}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!EXTENSIONES_FOTO[file.mimetype] && !esExtensionHeic(file.originalname)) {
      return cb(new Error('Formato de imagen no soportado. Usa JPG, PNG, WEBP o una foto HEIC de iPhone.'));
    }
    cb(null, true);
  }
});

const uploadDocumento = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, DOCUMENTOS_DIR),
    filename: (req, file, cb) => {
      const ext = EXTENSIONES_DOCUMENTO[file.mimetype] || elegirExtensionPorNombre(file.originalname) || '.pdf';
      cb(null, `${req.params.id}-${req.params.tipo}-${Date.now()}${ext}`);
    }
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!EXTENSIONES_DOCUMENTO[file.mimetype] && !esExtensionHeic(file.originalname)) {
      return cb(new Error('Formato no soportado. Usa JPG, PNG, PDF o una foto HEIC de iPhone.'));
    }
    cb(null, true);
  }
});

function registrarDescarga(req, recurso, personaId, extra = {}) {
  logger.audit(`descarga ${recurso}`, {
    personaId: Number(personaId),
    usuarioId: req.user?.usuarioId,
    usuario: req.user?.usuario,
    ip: req.ip,
    ...extra
  });
}

// Sirve un archivo del expediente con un 404 claro si ya no está en disco
// (antes sendFile sin callback terminaba en un 500 genérico).
function enviarArchivo(res, ruta) {
  if (!fs.existsSync(ruta)) {
    return res.status(404).json({ error: 'El archivo está registrado pero ya no está disponible en el servidor.' });
  }
  res.sendFile(ruta, (err) => {
    if (err && !res.headersSent) {
      logger.error('No se pudo enviar archivo de personal: ' + err.message, { ruta, stack: err.stack });
      res.status(500).json({ error: 'No se pudo leer el archivo en el servidor.' });
    }
  });
}

// Para las subidas: valida id y CAD ANTES de que multer escriba el archivo
// en disco (el nombre del archivo se arma con req.params.id).
async function exigirPersonaEditableMw(req, res, next) {
  try {
    const persona = await exigirPersonaEditable(req, req.params.id);
    req.params.id = String(persona.personaId);
    next();
  } catch (err) {
    next(err);
  }
}

function validarTipoDocumento(req, res, next) {
  const tipo = String(req.params.tipo || '').toUpperCase();
  if (!TIPOS_DOCUMENTO.includes(tipo)) {
    return res.status(400).json({ error: `Tipo de documento inválido. Usa: ${TIPOS_DOCUMENTO.join(', ')}.` });
  }
  req.params.tipo = tipo;
  next();
}

// GET /api/personal?sinUsuario=true
// sinUsuario=true es exclusivo del selector "crear usuario": además de
// no tener cuenta todavía, solo tiene sentido ofrecer ahí personal con
// puesto Administrador, Gerente, Supervisor o Motorista (son los puestos
// que hoy necesitan iniciar sesión en el sistema — el Motorista solo para
// subir su boleta).
//
// Alcance por rol: Admin y Gerente ven todo el personal. Supervisor,
// Digitador y Motorista solo ven el personal de las sucursales (CAD)
// a las que tienen acceso (req.user.sucursalIds) — no el directorio
// completo de la empresa.
router.get('/', asyncHandler(async (req, res) => {
  const soloSinUsuario = req.query.sinUsuario === 'true';
  const veTodo = req.user.roles.includes('Admin') || req.user.roles.includes('Gerente');

  // Eliminado (E) nunca se devuelve por este endpoint, pase lo que pase
  // (son los que antes eran Inactivo y se limpiaron — no tienen ninguna
  // pantalla que los muestre). Inactivo (I) sí se puede seguir
  // consultando con ?estado=I — es lo que alimenta "Mostrar dados de
  // baja", para poder verlos y reactivarlos. Cualquier otro valor (o
  // ninguno) trae los Activos, como siempre.
  const condiciones = [req.query.estado === 'I' ? `p.estado = 'I'` : `p.estado = 'A'`];
  const params = [];
  if (soloSinUsuario) {
    condiciones.push(`u.usuario_id IS NULL AND cp.nombre IN ('Administrador', 'Gerente', 'Supervisor', 'Motorista')`);
  }
  if (!veTodo) {
    const sucursalIds = req.user.sucursalIds || [];
    condiciones.push(`p.sucursal_base_id IN (?)`);
    params.push(sucursalIds.length ? sucursalIds : [0]);
  }
  const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

  const [rows] = await pool.query(
    `SELECT p.persona_id AS id, p.codigo_interno AS codigo,
            p.nombres AS nombrePila, p.apellidos AS apellidoPila,
            CONCAT(p.nombres,' ',p.apellidos) AS nombres,
            p.dpi, p.estado,
            cp.nombre AS puesto,
            s.sucursal_id AS sucursalId, s.codigo_cad AS codigoCad, s.nombre AS sucursalNombre, s.empresa_id AS empresaId,
            m.persona_id IS NOT NULL AS tambienMotorista,
            m.tipo_motorista AS tipoMotorista, m.placa, m.licencia, m.estado AS estadoMotorista,
            p.contacto_emergencia_nombre AS contactoEmergenciaNombre,
            p.contacto_emergencia_telefono AS contactoEmergenciaTelefono,
            p.contacto_emergencia_relacion AS contactoEmergenciaRelacion,
            p.numero_cuenta AS numeroCuenta, p.banco, p.tipo_cuenta AS tipoCuenta,
            p.igss, p.estado_civil AS estadoCivil, p.nombre_conyuge AS nombreConyuge,
            p.nombre_padre AS nombrePadre, p.nombre_madre AS nombreMadre,
            p.telefono, p.correo,
            p.fecha_inicio_labores AS fechaInicioLabores, p.fecha_fin_labores AS fechaFinLabores,
            p.seguro_vida AS seguroVida,
            ${(await columnasBajaListas()) ? 'p.motivo_baja AS motivoBaja, p.fecha_baja AS fechaBaja,' : 'NULL AS motivoBaja, NULL AS fechaBaja,'}
            p.foto_url IS NOT NULL AS tieneFoto
     FROM persona p
     JOIN catalogo_puesto cp ON cp.puesto_id = p.puesto_id
     LEFT JOIN sucursal s ON s.sucursal_id = p.sucursal_base_id
     LEFT JOIN motorista m ON m.persona_id = p.persona_id
     ${soloSinUsuario ? `LEFT JOIN usuario u ON u.persona_id = p.persona_id` : ''}
     ${where}
     ORDER BY p.nombres`,
    params
  );

  const documentosPorPersona = new Map();
  if (rows.length) {
    const [docs] = await pool.query(
      `SELECT persona_id AS personaId, tipo FROM persona_documento WHERE persona_id IN (?)`,
      [rows.map((p) => p.id)]
    );
    for (const d of docs) {
      if (!documentosPorPersona.has(d.personaId)) documentosPorPersona.set(d.personaId, []);
      documentosPorPersona.get(d.personaId).push(d.tipo);
    }
  }

  const verSensibles = puedeVerDatosSensibles(req);
  res.json(rows.map((p) => {
    const fila = { ...p, documentosSubidos: documentosPorPersona.get(p.id) || [] };
    return verSensibles ? fila : ocultarSensibles(fila);
  }));
}));

// POST /api/personal
router.post('/', requireRole('Admin', 'Supervisor'), asyncHandler(async (req, res) => {
  const {
    nombres, apellidos, dpi, puesto, sucursalId,
    tambienMotorista, tipoMotorista, placa, licencia,
    contactoEmergenciaNombre, contactoEmergenciaTelefono, contactoEmergenciaRelacion,
    numeroCuenta, banco, tipoCuenta, igss, estadoCivil, nombreConyuge,
    nombrePadre, nombreMadre, telefono, correo,
    fechaInicioLabores, fechaFinLabores, seguroVida
  } = req.body;

  if (!nombres || !apellidos || !dpi || !puesto || !sucursalId) {
    return res.status(400).json({ error: 'nombres, apellidos, dpi, puesto y sucursalId son requeridos.' });
  }
  exigirSucursal(req, sucursalId);
  if (String(dpi).replace(/\D/g, '').length !== 13) {
    return res.status(400).json({ error: 'El DPI debe tener 13 dígitos.' });
  }
  if (tambienMotorista && licencia) {
    // Un registro Eliminado (estado 'E') no cuenta como conflicto real:
    // ya no existe para el sistema, así que su licencia queda libre
    // para quien se vuelva a dar de alta. Solo bloquea si la licencia
    // pertenece a alguien Activo o Inactivo de verdad.
    const [[existente]] = await pool.query(
      `SELECT m.persona_id FROM motorista m JOIN persona p ON p.persona_id = m.persona_id
       WHERE m.licencia = ? AND p.estado <> 'E'`,
      [licencia]
    );
    if (existente) {
      return res.status(409).json({ error: 'Ya existe un motorista registrado con esa licencia.' });
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // El código ya no lo escribe quien crea el registro — es un
    // correlativo automático que nunca se repite (ver
    // scripts/migrar-codigo-y-estado-personal.js). El UPDATE de la
    // siguiente línea, dentro de esta misma transacción, ya actúa como
    // bloqueo natural: si dos personas se crean al mismo tiempo, la
    // segunda espera a que la primera termine antes de tomar el
    // siguiente número.
    await conn.query(`UPDATE codigo_personal_contador SET ultimo_codigo = ultimo_codigo + 1 WHERE id = 1`);
    const [[{ ultimo_codigo: nuevoCodigo }]] = await conn.query(
      `SELECT ultimo_codigo FROM codigo_personal_contador WHERE id = 1`
    );

    const [result] = await conn.query(
      `INSERT INTO persona (
         codigo_interno, nombres, apellidos, dpi, puesto_id, sucursal_base_id, fecha_ingreso,
         contacto_emergencia_nombre, contacto_emergencia_telefono, contacto_emergencia_relacion,
         numero_cuenta, banco, tipo_cuenta, igss, estado_civil, nombre_conyuge,
         nombre_padre, nombre_madre, telefono, correo,
         fecha_inicio_labores, fecha_fin_labores, seguro_vida
       )
       VALUES (?, ?, ?, ?, (SELECT puesto_id FROM catalogo_puesto WHERE nombre = ?), ?, CURDATE(),
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nuevoCodigo, nombres, apellidos, dpi, puesto, sucursalId,
        contactoEmergenciaNombre || null, contactoEmergenciaTelefono || null, contactoEmergenciaRelacion || null,
        numeroCuenta || null, banco || null, tipoCuenta || null, igss || null, estadoCivil || null, nombreConyuge || null,
        nombrePadre || null, nombreMadre || null, telefono || null, correo || null,
        fechaInicioLabores || null, fechaFinLabores || null, seguroVida ? 1 : 0
      ]
    );
    const personaId = result.insertId;

    if (tambienMotorista) {
      await conn.query(
        `INSERT INTO motorista (persona_id, licencia, placa, tipo_motorista) VALUES (?, ?, ?, ?)`,
        [personaId, licencia || null, placa || null, tipoMotorista || 'FIJO']
      );
    }

    await conn.commit();
    res.status(201).json({ id: personaId });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// PUT /api/personal/:id
router.put('/:id', requireRole('Admin', 'Supervisor'), asyncHandler(async (req, res) => {
  const {
    nombres, apellidos, dpi, puesto, sucursalId, estado,
    tambienMotorista, tipoMotorista, placa, licencia, motoristaHabilitado,
    contactoEmergenciaNombre, contactoEmergenciaTelefono, contactoEmergenciaRelacion,
    numeroCuenta, banco, tipoCuenta, igss, estadoCivil, nombreConyuge,
    nombrePadre, nombreMadre, telefono, correo,
    fechaInicioLabores, fechaFinLabores, seguroVida, motivoBaja
  } = req.body;
  // Solo personal de sus CAD, y no se puede mover a alguien a un CAD ajeno.
  const { personaId } = await exigirPersonaEditable(req, req.params.id);
  if (sucursalId) exigirSucursal(req, sucursalId);

  // La baja solo se hace con "Dar de baja", que pide el motivo y guarda la
  // fecha. Desde aquí solo se puede reactivar (I -> A), y queda en la bitácora.
  const conBaja = await columnasBajaListas();
  const [[actual]] = await pool.query(
    `SELECT estado${conBaja ? ', motivo_baja AS motivoBaja, fecha_baja AS fechaBaja' : ''} FROM persona WHERE persona_id = ?`,
    [personaId]
  );
  if (estado === 'I' && actual.estado === 'A') {
    return res.status(400).json({ error: 'Para dar de baja use el botón "Dar de baja", que pide el motivo.' });
  }
  const reactivando = estado === 'A' && actual.estado === 'I';
  if (reactivando && !conBaja) {
    return res.status(503).json({ error: SIN_SCRIPT_BAJA });
  }
  // Corregir el motivo de alguien que sigue de baja (queda en la bitácora).
  const nuevoMotivo = motivoBaja ? String(motivoBaja).toUpperCase() : null;
  const cambiaMotivo = conBaja && actual.estado === 'I' && estado !== 'A' && nuevoMotivo && nuevoMotivo !== actual.motivoBaja;
  if (cambiaMotivo && !MOTIVOS_BAJA[nuevoMotivo]) {
    return res.status(400).json({ error: 'Motivo de baja inválido: renuncia, despido o abandono de trabajo.' });
  }

  if (dpi && String(dpi).replace(/\D/g, '').length !== 13) {
    return res.status(400).json({ error: 'El DPI debe tener 13 dígitos.' });
  }
  if (tambienMotorista === true && licencia) {
    // Mismo criterio que al crear: un Eliminado no cuenta como conflicto.
    const [[existente]] = await pool.query(
      `SELECT m.persona_id FROM motorista m JOIN persona p ON p.persona_id = m.persona_id
       WHERE m.licencia = ? AND m.persona_id != ? AND p.estado <> 'E'`,
      [licencia, personaId]
    );
    if (existente) {
      return res.status(409).json({ error: 'Ya existe un motorista registrado con esa licencia.' });
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query(
      `UPDATE persona SET
         nombres = COALESCE(?, nombres),
         apellidos = COALESCE(?, apellidos),
         dpi = COALESCE(?, dpi),
         puesto_id = COALESCE((SELECT puesto_id FROM catalogo_puesto WHERE nombre = ?), puesto_id),
         sucursal_base_id = COALESCE(?, sucursal_base_id),
         estado = COALESCE(?, estado),
         contacto_emergencia_nombre = ?,
         contacto_emergencia_telefono = ?,
         contacto_emergencia_relacion = ?,
         numero_cuenta = ?,
         banco = ?,
         tipo_cuenta = ?,
         igss = ?,
         estado_civil = ?,
         nombre_conyuge = ?,
         nombre_padre = ?,
         nombre_madre = ?,
         telefono = ?,
         correo = ?,
         fecha_inicio_labores = ?,
         fecha_fin_labores = ?,
         seguro_vida = ?
       WHERE persona_id = ?`,
      [
        nombres, apellidos, dpi, puesto, sucursalId, estado,
        contactoEmergenciaNombre || null, contactoEmergenciaTelefono || null, contactoEmergenciaRelacion || null,
        numeroCuenta || null, banco || null, tipoCuenta || null, igss || null, estadoCivil || null, nombreConyuge || null,
        nombrePadre || null, nombreMadre || null, telefono || null, correo || null,
        fechaInicioLabores || null, fechaFinLabores || null, seguroVida ? 1 : 0,
        personaId
      ]
    );

    if (cambiaMotivo) {
      // Sigue siendo la misma baja: se corrige el motivo en su registro de la
      // bitácora (con quién y cuándo lo corrigió), sin agregar renglones.
      await conn.query('UPDATE persona SET motivo_baja = ? WHERE persona_id = ?', [nuevoMotivo, personaId]);
      await conn.query(
        `UPDATE auditoria
            SET valores_despues = JSON_SET(COALESCE(valores_despues, JSON_OBJECT()),
                  '$.motivo_baja', ?, '$.motivo_corregido_por', ?, '$.motivo_corregido_en', DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s'))
          WHERE auditoria_id = (
            SELECT id FROM (
              SELECT auditoria_id AS id FROM auditoria
               WHERE tabla = 'persona' AND registro_id = ?
                 AND JSON_UNQUOTE(JSON_EXTRACT(valores_despues, '$.estado')) = 'I'
               ORDER BY fecha DESC, auditoria_id DESC LIMIT 1
            ) ultima_baja
          )`,
        [nuevoMotivo, req.user.usuarioId, personaId]
      );
    }

    if (reactivando) {
      await conn.query(
        'UPDATE persona SET motivo_baja = NULL, fecha_baja = NULL, baja_usuario_id = NULL WHERE persona_id = ?',
        [personaId]
      );
      await conn.query(
        `INSERT INTO auditoria (tabla, registro_id, accion, usuario_id, valores_antes, valores_despues)
         VALUES ('persona', ?, 'UPDATE', ?, ?, ?)`,
        [personaId, req.user.usuarioId,
          JSON.stringify({ estado: 'I', motivo_baja: actual.motivoBaja, fecha_baja: actual.fechaBaja }),
          JSON.stringify({ estado: 'A' })]
      );
    }

    if (tambienMotorista === true) {
      // motoristaHabilitado controla motorista.estado (A/I) — un campo
      // aparte de persona.estado que decide si aparece como candidato en
      // Asignaciones. Antes no se podía ver ni tocar desde acá, así que
      // algunos quedaban inactivos ahí sin que nadie lo notara.
      const estadoMotorista = motoristaHabilitado === false ? 'I' : 'A';
      await conn.query(
        `INSERT INTO motorista (persona_id, licencia, placa, tipo_motorista, estado)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE licencia = VALUES(licencia), placa = VALUES(placa), tipo_motorista = VALUES(tipo_motorista), estado = VALUES(estado)`,
        [personaId, licencia || null, placa || null, tipoMotorista || 'FIJO', estadoMotorista]
      );
    } else if (tambienMotorista === false) {
      await conn.query(`DELETE FROM motorista WHERE persona_id = ?`, [personaId]);
    }

    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// POST /api/personal/:id/dar-de-baja  { motivo: RENUNCIA | DESPIDO | ABANDONO }
// Guarda el motivo, la fecha y hora y quién la hizo, y lo anota en la
// bitácora (auditoria). Si no tenía fecha de fin de labores, se pone hoy.
// No se permite si la persona (como motorista) tiene una asignación
// activa hoy Y ya marcó ingreso hoy, es decir, si está en pleno turno.
export const MOTIVOS_BAJA = { RENUNCIA: 'Renuncia', DESPIDO: 'Despido', ABANDONO: 'Abandono de trabajo' };

router.post('/:id/dar-de-baja', requireRole('Admin', 'Supervisor'), asyncHandler(async (req, res) => {
  const { personaId } = await exigirPersonaEditable(req, req.params.id);
  if (!(await columnasBajaListas())) {
    return res.status(503).json({ error: SIN_SCRIPT_BAJA });
  }
  const motivo = String(req.body?.motivo || '').toUpperCase();
  if (!MOTIVOS_BAJA[motivo]) {
    return res.status(400).json({ error: 'Seleccione el motivo de la baja: renuncia, despido o abandono de trabajo.' });
  }

  const [[{ enTurnoHoy }]] = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM asignacion a
       JOIN asistencia_marca am
         ON am.asignacion_id = a.asignacion_id
        AND am.tipo_marca_id = (SELECT tipo_marca_id FROM catalogo_tipo_marca WHERE nombre = 'INGRESO')
        AND DATE(am.fecha_hora) = CURDATE()
       WHERE a.motorista_id = ? AND a.estado = 'A' AND CURDATE() BETWEEN a.fecha_inicio AND a.fecha_fin
     ) AS enTurnoHoy`,
    [personaId]
  );

  if (enTurnoHoy) {
    return res.status(409).json({ error: 'No se puede dar de baja: tiene asignación y asistencia registradas hoy.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      `UPDATE persona
          SET estado = 'I', motivo_baja = ?, fecha_baja = NOW(), baja_usuario_id = ?,
              fecha_fin_labores = COALESCE(fecha_fin_labores, CURDATE())
        WHERE persona_id = ? AND estado = 'A'`,
      [motivo, req.user.usuarioId, personaId]
    );
    if (!r.affectedRows) {
      await conn.rollback();
      return res.status(409).json({ error: 'Esta persona ya estaba dada de baja.' });
    }
    const [[{ ahora }]] = await conn.query('SELECT fecha_baja AS ahora FROM persona WHERE persona_id = ?', [personaId]);
    await conn.query(
      `INSERT INTO auditoria (tabla, registro_id, accion, usuario_id, valores_antes, valores_despues)
       VALUES ('persona', ?, 'UPDATE', ?, ?, ?)`,
      [personaId, req.user.usuarioId, JSON.stringify({ estado: 'A' }),
        JSON.stringify({ estado: 'I', motivo_baja: motivo, fecha_baja: ahora })]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  logger.audit('baja de personal', { personaId, motivo, usuarioId: req.user.usuarioId, usuario: req.user.usuario, ip: req.ip });
  res.json({ ok: true });
}));

// POST /api/personal/:id/reactivar — vuelve a Activo a alguien dado de baja.
// Borra la fecha y el motivo actuales; el historial queda en la bitácora.
router.post('/:id/reactivar', requireRole('Admin', 'Supervisor'), asyncHandler(async (req, res) => {
  const { personaId } = await exigirPersonaEditable(req, req.params.id);
  if (!(await columnasBajaListas())) {
    return res.status(503).json({ error: SIN_SCRIPT_BAJA });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[actual]] = await conn.query(
      'SELECT estado, motivo_baja AS motivoBaja, fecha_baja AS fechaBaja FROM persona WHERE persona_id = ? FOR UPDATE',
      [personaId]
    );
    if (actual.estado !== 'I') {
      await conn.rollback();
      return res.status(409).json({ error: 'Esta persona ya está activa.' });
    }
    await conn.query(
      `UPDATE persona SET estado = 'A', motivo_baja = NULL, fecha_baja = NULL, baja_usuario_id = NULL WHERE persona_id = ?`,
      [personaId]
    );
    await conn.query(
      `INSERT INTO auditoria (tabla, registro_id, accion, usuario_id, valores_antes, valores_despues)
       VALUES ('persona', ?, 'UPDATE', ?, ?, ?)`,
      [personaId, req.user.usuarioId,
        JSON.stringify({ estado: 'I', motivo_baja: actual.motivoBaja, fecha_baja: actual.fechaBaja }),
        JSON.stringify({ estado: 'A' })]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  logger.audit('reactivación de personal', { personaId, usuarioId: req.user.usuarioId, usuario: req.user.usuario, ip: req.ip });
  res.json({ ok: true });
}));

// GET /api/personal/:id/bitacora — bajas y reactivaciones de la persona.
router.get('/:id/bitacora', asyncHandler(async (req, res) => {
  const { persona, permitido } = await personaConsultable(req, req.params.id);
  if (!persona) return res.status(404).json({ error: 'Personal no encontrado.' });
  if (!permitido) return res.status(403).json({ error: 'No tienes acceso a esta persona.' });

  const [[estadoActual]] = await pool.query(
    `SELECT estado${(await columnasBajaListas()) ? ', motivo_baja AS motivoBaja' : ''} FROM persona WHERE persona_id = ?`,
    [persona.personaId]
  );
  const [rows] = await pool.query(
    `SELECT a.fecha, a.valores_antes AS antes, a.valores_despues AS despues,
            u.usuario, CONCAT(pu.nombres, ' ', pu.apellidos) AS nombreUsuario
       FROM auditoria a
       LEFT JOIN usuario u ON u.usuario_id = a.usuario_id
       LEFT JOIN persona pu ON pu.persona_id = u.persona_id
      WHERE a.tabla = 'persona' AND a.registro_id = ?
      ORDER BY a.fecha DESC, a.auditoria_id DESC`,
    [persona.personaId]
  );
  // Solo bajas y reactivaciones. Los renglones "cambio de motivo" de la versión
  // anterior no se muestran: la baja vigente muestra el motivo actual.
  const eventos = [];
  let esLaBajaVigente = estadoActual?.estado === 'I';
  for (const r of rows) {
    const despues = typeof r.despues === 'string' ? JSON.parse(r.despues) : (r.despues || {});
    if (despues.cambio === 'motivo de baja') continue;
    const esBaja = despues.estado === 'I';
    let motivo = null;
    if (esBaja) {
      const codigo = esLaBajaVigente && estadoActual.motivoBaja ? estadoActual.motivoBaja : despues.motivo_baja;
      motivo = MOTIVOS_BAJA[codigo] || 'Sin registrar';
      esLaBajaVigente = false; // las bajas más antiguas conservan su propio motivo
    } else {
      esLaBajaVigente = false;
    }
    eventos.push({
      fecha: r.fecha,
      accion: esBaja ? 'Baja' : 'Reactivación',
      motivo,
      nota: despues.origen || null,
      usuario: r.nombreUsuario || r.usuario || (despues.origen ? 'Carga inicial' : '—')
    });
  }
  res.json(eventos);
}));

// POST /api/personal/:id/foto — sube/reemplaza la foto de la persona.
router.post('/:id/foto', requireRole('Admin', 'Supervisor'), exigirPersonaEditableMw, uploadFoto.single('foto'), convertirHeicSiCorresponde(), asyncHandler(async (req, res) => {
  const personaId = req.params.id;
  if (!req.file) {
    return res.status(400).json({ error: 'No se recibió ningún archivo.' });
  }

  const [[persona]] = await pool.query('SELECT foto_url AS fotoUrl FROM persona WHERE persona_id = ?', [personaId]);
  if (!persona) {
    fs.unlink(req.file.path, () => {});
    return res.status(404).json({ error: 'Personal no encontrado.' });
  }

  if (persona.fotoUrl) {
    fs.unlink(path.join(UPLOADS_DIR, persona.fotoUrl), () => {});
  }

  await pool.query('UPDATE persona SET foto_url = ? WHERE persona_id = ?', [req.file.filename, personaId]);
  res.json({ ok: true });
}));

// GET /api/personal/:id/foto — sirve el archivo de foto de la persona (requiere sesión, igual que el resto de la API).
router.get('/:id/foto', asyncHandler(async (req, res) => {
  const { persona, permitido } = await personaConsultable(req, req.params.id, 'foto_url AS fotoUrl');
  if (persona && !permitido) {
    return res.status(403).json({ error: 'No tienes permiso para ver la foto de esta persona.' });
  }
  if (!persona?.fotoUrl) {
    return res.status(404).json({ error: 'Esta persona no tiene foto registrada.' });
  }
  registrarDescarga(req, 'foto', persona.personaId);
  enviarArchivo(res, path.join(UPLOADS_DIR, persona.fotoUrl));
}));

// POST /api/personal/:id/documentos/:tipo — sube/reemplaza un documento (DPI, RECIBO_LUZ, LICENCIA).
router.post('/:id/documentos/:tipo', requireRole('Admin', 'Supervisor'), validarTipoDocumento, exigirPersonaEditableMw, uploadDocumento.single('documento'), convertirHeicSiCorresponde(), asyncHandler(async (req, res) => {
  const personaId = req.params.id;
  const tipo = req.params.tipo;
  if (!req.file) {
    return res.status(400).json({ error: 'No se recibió ningún archivo.' });
  }

  const [[existente]] = await pool.query(
    'SELECT archivo_nombre AS archivoNombre FROM persona_documento WHERE persona_id = ? AND tipo = ?',
    [personaId, tipo]
  );
  if (existente) {
    fs.unlink(path.join(DOCUMENTOS_DIR, existente.archivoNombre), () => {});
  }

  await pool.query(
    `INSERT INTO persona_documento (persona_id, tipo, archivo_nombre)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE archivo_nombre = VALUES(archivo_nombre), fecha_subida = CURRENT_TIMESTAMP`,
    [personaId, tipo, req.file.filename]
  );
  res.json({ ok: true });
}));

// GET /api/personal/:id/documentos/:tipo — sirve el archivo del documento (requiere sesión).
router.get('/:id/documentos/:tipo', validarTipoDocumento, asyncHandler(async (req, res) => {
  const tipo = req.params.tipo;
  const { persona, permitido } = await personaConsultable(req, req.params.id);
  if (!persona) {
    return res.status(404).json({ error: 'Personal no encontrado.' });
  }
  if (!permitido) {
    return res.status(403).json({ error: 'No tienes permiso para ver los documentos de esta persona.' });
  }

  const [[documento]] = await pool.query(
    'SELECT archivo_nombre AS archivoNombre FROM persona_documento WHERE persona_id = ? AND tipo = ?',
    [persona.personaId, tipo]
  );
  if (!documento) {
    return res.status(404).json({ error: 'Este documento no ha sido subido.' });
  }
  registrarDescarga(req, 'documento', persona.personaId, { tipo });
  enviarArchivo(res, path.join(DOCUMENTOS_DIR, documento.archivoNombre));
}));

export default router;
