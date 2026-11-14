// Límite de intentos en memoria (sin base de datos ni dependencias).
// Sirve para frenar fuerza bruta en el login y abuso de rutas públicas.
// Al reiniciar el backend los contadores vuelven a cero, lo cual está
// bien: la idea es frenar ráfagas, no llevar un historial.

export function crearLimitador({ ventanaMs, max }) {
  const golpes = new Map();

  const limpieza = setInterval(() => {
    const ahora = Date.now();
    for (const [clave, valor] of golpes) {
      if (valor.reinicia <= ahora) golpes.delete(clave);
    }
  }, ventanaMs);
  limpieza.unref();

  return {
    /** Segundos que faltan para poder reintentar (0 = no está bloqueado). */
    segundosBloqueado(clave) {
      const valor = golpes.get(clave);
      if (!valor || valor.reinicia <= Date.now() || valor.cuenta < max) return 0;
      return Math.ceil((valor.reinicia - Date.now()) / 1000);
    },
    /** Suma un intento y devuelve cuántos lleva en la ventana actual. */
    registrar(clave) {
      const ahora = Date.now();
      let valor = golpes.get(clave);
      if (!valor || valor.reinicia <= ahora) {
        valor = { cuenta: 0, reinicia: ahora + ventanaMs };
        golpes.set(clave, valor);
      }
      valor.cuenta += 1;
      return valor.cuenta;
    },
    limpiar(clave) {
      golpes.delete(clave);
    },
    max
  };
}

/** Middleware: cuenta cada request por IP y responde 429 al pasarse. */
export function limitarPorIp({ ventanaMs, max, mensaje }) {
  const limitador = crearLimitador({ ventanaMs, max });
  return (req, res, next) => {
    if (limitador.registrar(req.ip) > max) {
      return res.status(429).json({ error: mensaje || 'Demasiadas solicitudes. Intenta de nuevo en unos minutos.' });
    }
    next();
  };
}

export function textoEspera(segundos) {
  const minutos = Math.ceil(segundos / 60);
  return minutos <= 1 ? 'un minuto' : `${minutos} minutos`;
}
