import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../config/db.js';
import { authenticate, requireRole, tieneAccesoSucursal, esAdministrador, esMotoristaPuro } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { obtenerMotoristasBoleta } from './informes.routes.js';
import { guardarBoletaMotorista } from '../services/boleta.service.js';
import { UPLOADS_BOLETAS_DIR, uploadBoleta, validarDatosSubidaBoleta } from '../config/uploadsBoleta.js';
import { convertirHeicSiCorresponde } from '../utils/imagenHeic.js';
import { logger } from '../utils/logger.js';

export { UPLOADS_BOLETAS_DIR };

const router = Router();
router.use(authenticate);

// GET /api/boleta-imagen?fecha=&sucursalId=
// Mismo listado de motoristas que "Boletas cierre" (asistencia + cierre
// de turno autorizado ese día), con el estado de la boleta agregado.
router.get('/', asyncHandler(async (req, res) => {
  const { fecha, sucursalId } = req.query;
  if (!fecha || !sucursalId) {
    return res.status(400).json({ error: 'La fecha y el CAD son requeridos.' });
  }
  if (!tieneAccesoSucursal(req, sucursalId)) {
    return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
  }

  const motoristas = await obtenerMotoristasBoleta(req, fecha, sucursalId);

  const [boletas] = await pool.query(
    'SELECT motorista_id AS motoristaId, comentario FROM boleta_motorista WHERE fecha = ? AND sucursal_id = ?',
    [fecha, Number(sucursalId)]
  );
  const cargadas = new Map(boletas.map((b) => [b.motoristaId, b]));

  let resultado = motoristas.map((m) => ({
    ...m,
    estado: cargadas.has(m.motoristaId) ? 'CARGADA' : 'PENDIENTE',
    comentario: cargadas.get(m.motoristaId)?.comentario || ''
  }));

  if (esMotoristaPuro(req)) {
    resultado = resultado.filter((m) => Number(m.motoristaId) === Number(req.user.motoristaId));
  }

  res.json(resultado);
}));

// POST /api/boleta-imagen/:motoristaId?fecha=&sucursalId=  (form-data: imagen)
// Guarda el archivo en el servidor y, si Drive está configurado, lo
// sube también dentro de <raíz>/<fecha>/<CAD>/. Si ya existe una
// boleta de ese motorista para esa fecha, NO se borra: se renombra
// (local y en Drive) marcándola como reemplazada, y la nueva queda
// como la boleta activa — así queda bitácora de que hubo un
// reemplazo, sin perder la que subieron antes.
//
// Seguridad: solo se puede subir/reemplazar la boleta del día de
// hoy — nunca la de una fecha pasada (o futura) — salvo que quien
// sube sea Administrador o Supervisor, que sí pueden corregir boletas
// de otros días. Esto evita que Digitador, Gerente o Motorista alteren
// el registro de un día ya cerrado. La validación se hace acá, no
// solo en el frontend, porque el frontend es fácil de saltarse
// llamando la API directo.
router.post(
  '/:motoristaId',
  requireRole('Supervisor', 'Digitador', 'Gerente', 'Motorista'),
  validarDatosSubidaBoleta,
  uploadBoleta.single('imagen'),
  convertirHeicSiCorresponde(),
  asyncHandler(async (req, res) => {
    const motoristaId = Number(req.params.motoristaId);
    const { fecha, sucursalId } = req.query;

    if (!fecha || !sucursalId) {
      return res.status(400).json({ error: 'La fecha y el CAD son requeridos.' });
    }
    if (!tieneAccesoSucursal(req, sucursalId)) {
      return res.status(403).json({ error: 'No tienes acceso a esta sucursal.' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Debes adjuntar una imagen.' });
    }

    if (esMotoristaPuro(req) && motoristaId !== Number(req.user.motoristaId)) {
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: 'Solo puedes subir tu propia boleta.' });
    }

    const puedeCorregirFechaPasada = esAdministrador(req) || (req.user?.roles ?? []).includes('Supervisor');
    if (!puedeCorregirFechaPasada) {
      const [[{ hoy }]] = await pool.query('SELECT CURDATE() AS hoy');
      if (fecha !== hoy) {
        // multer ya guardó el archivo en disco antes de llegar acá —
        // si se rechaza la subida, no lo dejamos huérfano.
        fs.unlink(req.file.path, () => {});
        return res.status(403).json({ error: 'Solo se puede subir o reemplazar la boleta del día de hoy.' });
      }
    }

    const { subidaDrive } = await guardarBoletaMotorista({
      motoristaId, sucursalId, fecha, archivo: req.file, usuarioId: req.user.usuarioId,
      comentario: req.body?.comentario
    });

    res.json({ ok: true, subidaDrive });
  })
);

// GET /api/boleta-imagen/:motoristaId/archivo?fecha=
// Sirve la copia local de la boleta (requiere sesión, igual que el
// resto de la API) para poder mostrarla desde el navegador.
router.get('/:motoristaId/archivo', asyncHandler(async (req, res) => {
  const { fecha } = req.query;
  if (!fecha) {
    return res.status(400).json({ error: 'La fecha es requerida.' });
  }
  if (esMotoristaPuro(req) && Number(req.params.motoristaId) !== Number(req.user.motoristaId)) {
    return res.status(403).json({ error: 'Solo puedes ver tu propia boleta.' });
  }

  const [[boleta]] = await pool.query(
    'SELECT archivo_local, sucursal_id FROM boleta_motorista WHERE motorista_id = ? AND fecha = ?',
    [Number(req.params.motoristaId), fecha]
  );
  if (!boleta) {
    return res.status(404).json({ error: 'No hay boleta cargada para esa fecha.' });
  }
  // El motorista puro ya quedó limitado a la suya arriba; el resto solo
  // ve boletas de los CAD a los que tiene acceso (igual que el listado).
  if (!esMotoristaPuro(req) && !tieneAccesoSucursal(req, boleta.sucursal_id)) {
    return res.status(403).json({ error: 'No tienes acceso a las boletas de este CAD.' });
  }
  logger.audit('descarga boleta', {
    motoristaId: Number(req.params.motoristaId), fechaBoleta: fecha, sucursalId: boleta.sucursal_id,
    usuarioId: req.user?.usuarioId, usuario: req.user?.usuario, ip: req.ip
  });

  const rutaArchivo = path.join(UPLOADS_BOLETAS_DIR, boleta.archivo_local);
  if (!fs.existsSync(rutaArchivo)) {
    logger.error('Boleta con registro en base pero sin archivo en el servidor', {
      motoristaId: req.params.motoristaId, fecha, archivoLocal: boleta.archivo_local
    });
    return res.status(404).json({ error: 'La boleta está registrada pero el archivo ya no está disponible en el servidor.' });
  }

  // Sin callback, un error de sendFile (permisos, archivo corrupto, etc.)
  // puede cortar la conexión en seco en vez de responder con un error
  // claro — el navegador solo ve "Network Error" y no sirve para
  // diagnosticar. Con callback queda un mensaje real en el log.
  res.sendFile(rutaArchivo, (err) => {
    if (err && !res.headersSent) {
      logger.error('No se pudo enviar el archivo de la boleta: ' + err.message, {
        motoristaId: req.params.motoristaId, fecha, archivoLocal: boleta.archivo_local, stack: err.stack
      });
      res.status(500).json({ error: 'No se pudo leer el archivo de la boleta en el servidor.' });
    }
  });
}));

export default router;
