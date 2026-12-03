# Bitácora para Dos — prototipo local

Primer corte real de la app: cuentas con login, datos separados por hogar
(cada cuenta nueva arranca vacía y aislada de las demás) y el mismo diseño
que ya viste en la maqueta, pero ahora armado dinámicamente desde una base
de datos en vez de estar escrito a mano en el HTML.

## Cómo correrlo en tu máquina

Necesitás tener [Node.js](https://nodejs.org) 22 o más nuevo instalado
(usa `node:sqlite`, que es experimental y solo existe desde esa versión).

```bash
cd bitacora-app
npm install
npm start
```

Abrís `http://localhost:3000` en el navegador. La primera vez que arranca,
el servidor carga una cuenta de prueba para que no tengas que cargar nada
a mano:

- `lu@demo.local` / `nico@demo.local` — contraseña `demo1234`, los dos
  conviven en el mismo hogar de ejemplo ("Lu & Nico"), con cuentas,
  movimientos, tarjetas, reuniones y recordatorios ya cargados.

También podés tocar "Crear cuenta" y probar el alta de un hogar nuevo
de cero — vas a ver que arranca completamente vacío y separado del de Lu
y Nico (eso es lo que habría que verificar antes de confiar en el
aislamiento entre clientes).

## Qué probar

- Entrar con `lu@demo.local` y con `nico@demo.local` por separado — ambos
  ven el mismo hogar, pero cada movimiento queda etiquetado con quién lo
  cargó (el chip de color).
- Crear una cuenta nueva y confirmar que no ve nada de "Lu & Nico".
- Tocar un recordatorio para marcarlo hecho/pendiente.
- Intentar entrar con una contraseña incorrecta (tiene que rechazarla).
- Mirar el archivo `bitacora.db` que se crea en esta carpeta — es la base
  entera en un solo archivo SQLite, se puede abrir con cualquier visor
  (por ejemplo la extensión "SQLite Viewer" de VS Code, o `sqlite3
  bitacora.db` si lo tenés instalado) para revisar los datos tabla por
  tabla.

Para reiniciar de cero: `rm bitacora.db` y volvés a `npm start` — se
regenera con la cuenta de prueba.

## Cómo está armado

```
bitacora-app/
  server.js      — rutas: login/registro/sesión + API del panel
  db.js          — esquema de la base y el seed de prueba
  public/
    index.html   — pantalla de entrar / crear cuenta
    app.html     — el panel, se arma con JS a partir de lo que
                   devuelve /api/dashboard
    style.css    — los mismos tokens de color y tipografía de la
                   maqueta "Bitácora para Dos"
```

La sesión es una cookie de servidor (`express-session`), y cada hogar
(`households`) tiene sus propias cuentas, movimientos, tarjetas,
reuniones y recordatorios — nada se mezcla entre hogares porque cada
consulta a la base siempre filtra por el `household_id` del usuario que
pidió los datos.

## Lo que falta para que esto sea el producto real

Este prototipo prueba que la idea funciona de punta a punta (login real,
datos separados por cliente, el mismo diseño ahora vivo), pero para
subirlo a producción con clientes pagando faltan cosas que a propósito
dejé afuera de este primer corte:

- **Base de datos de verdad en producción.** SQLite vive en un solo
  archivo en este servidor — perfecto para probar local, pero en Render
  se reemplaza por Postgres (el único archivo que cambia es `db.js`; las
  rutas de `server.js` quedan iguales).
- **Sesiones persistentes.** Ahora las sesiones viven en la memoria del
  proceso — si el servidor se reinicia, todos quedan desconectados. En
  producción hace falta guardarlas en la base (por ejemplo con
  `connect-pg-simple`).
- **Cookies seguras.** Falta activar `cookie: { secure: true }`, que
  solo funciona bajo HTTPS (Render lo da gratis).
- **Invitar a la pareja de verdad.** El código de invitación ya existe
  en la base (`invite_code`) y hay un endpoint (`/api/join`) para
  usarlo, pero todavía no hay una pantalla para cargarlo — hoy solo se
  puede probar con `curl` o la consola del navegador.
- **Recuperar contraseña, verificar el email, limitar intentos de
  login.** Nada de esto existe todavía.
- **Política de privacidad y términos de uso.** Importante antes de que
  entren clientes reales, como ya hablamos.

Nada de esto cambia el diseño ni la estructura de datos — son capas que
se agregan arriba de lo que ya está funcionando acá.
