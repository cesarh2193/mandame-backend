import 'dotenv/config';

function required(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (value === undefined) {
    throw new Error(`Falta la variable de entorno ${name}. Revisa tu archivo .env (usa .env.example como plantilla).`);
  }
  return value;
}

export const env = {
  port: Number(process.env.PORT || 3000),
  // Si el backend corre detrás de Nginx en el mismo servidor, 'loopback'
  // hace que req.ip sea la IP real del usuario (para los límites de
  // intentos) sin que cualquiera pueda falsificarla desde afuera.
  trustProxy: (() => {
    const valor = process.env.TRUST_PROXY ?? 'loopback';
    if (/^\d+$/.test(valor)) return Number(valor);
    if (valor === 'true') return true;
    if (valor === 'false') return false;
    return valor;
  })(),
  // Dirección donde escucha el backend. Sin HOST escucha en todas las
  // interfaces (como siempre). HOST=localhost o 127.0.0.1 = solo esta
  // máquina: lo recomendado en desarrollo y detrás de Nginx.
  host: process.env.HOST || undefined,
  db: {
    host: required('DB_HOST', 'localhost'),
    port: Number(process.env.DB_PORT || 3306),
    database: required('DB_NAME'),
    user: required('DB_USER'),
    password: process.env.DB_PASSWORD || ''
  },
  frontendUrl: required('FRONTEND_URL', 'http://localhost:5173'),
  jwt: {
    secret: required('JWT_SECRET'),
    expiresIn: process.env.JWT_EXPIRES_IN || '12h'
  },
  smtp: {
    host: process.env.SMTP_HOST || null,
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || null,
    password: process.env.SMTP_PASSWORD || null,
    from: process.env.SMTP_FROM || 'Mandame <no-responder@mandame.com>'
  },
  googleDrive: {
    // Opcionales: si faltan, la subida a Drive simplemente se omite
    // (con un aviso en el log) y el guardado local sigue funcionando.
    // OAuth2 con refresh token — no cuenta de servicio: las cuentas de
    // servicio sin Workspace no tienen cuota de almacenamiento propia
    // y no pueden subir archivos ("Service Accounts do not have
    // storage quota").
    folderId: process.env.GOOGLE_DRIVE_FOLDER_ID || null,
    oauthClientId: process.env.GOOGLE_OAUTH_CLIENT_ID || null,
    oauthClientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || null,
    oauthRefreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN || null
  }
};
