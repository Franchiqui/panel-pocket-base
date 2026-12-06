/**
 * Contenedor Electron mínimo: abre una ventana con el index.html que hay
 * junto a este archivo. Sin menú, sin devtools y con el Node desligado de la
 * página (sandbox), para que el HTML se comporte igual que en el navegador.
 *
 * Este archivo lo copia convertir.mjs a cada app; puedes retocarlo si quieres
 * cambiar tamaño de ventana, restricciones, etc. — afecta a las apps que se
 * generen después.
 */
const { app, BrowserWindow, dialog, ipcMain, screen, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/* ── PocketBase local ─────────────────────────────────────────────────────
   La app lleva SU base de datos PocketBase embutida: al arrancar, se lanza
   `pocketbase.exe serve` escuchando en 127.0.0.1:9580 (el puerto que consume
   el panel; los datos viven en %APPDATA%/Panel Pocket Base/pb_data porque la
   carpeta de instalación puede ser de solo lectura). La ventana espera a que
   responda /api/health para que el panel la encuentre ya levantada. */
const PB_PUERTO = 9580;
let pbProc = null;

function rutaPocketBase() {
  // Instalada: resources\pocketbase\pocketbase.exe (extraResources);
  // desarrollo: la carpeta pocketbase_0.40.5 junto a main.cjs.
  return app.isPackaged
    ? path.join(process.resourcesPath, 'pocketbase', 'pocketbase.exe')
    : path.join(__dirname, 'pocketbase_0.40.5', 'pocketbase.exe');
}

/** ¿Alguien ya responde en ese puerto (base viva de otra sesión)? */
function hayBaseArriba(puerto) {
  return new Promise((resuelve) => {
    const req = http.get({ host: '127.0.0.1', port: puerto, path: '/api/health', timeout: 1200 }, (res) => {
      res.resume();
      resuelve(true);
    });
    req.on('error', () => resuelve(false));
    req.on('timeout', () => {
      req.destroy();
      resuelve(false);
    });
  });
}

async function arrancarPocketBase() {
  const exe = rutaPocketBase();
  if (!fs.existsSync(exe)) {
    console.warn('[pocketbase] no está embutida; el panel quedará sin base');
    return;
  }
  // ¿Ya hay una base en 9580 (otra instancia/reinicio previo)? Se reutiliza.
  if (await hayBaseArriba(PB_PUERTO)) return;
  const dataDir = path.join(app.getPath('userData'), 'pb_data');
  fs.mkdirSync(dataDir, { recursive: true });
  const log = fs.openSync(path.join(dataDir, 'pocketbase.log'), 'a');
  pbProc = spawn(exe, ['serve', `--http=127.0.0.1:${PB_PUERTO}`, `--dir=${dataDir}`], {
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  pbProc.on('exit', (code) => {
    pbProc = null;
    console.log(`[pocketbase] salió (código ${code})`);
  });
  // Espera hasta 30 s a que atienda /api/health.
  for (let i = 0; i < 60; i++) {
    if (await hayBaseArriba(PB_PUERTO)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.warn('[pocketbase] no respondió a tiempo; se abre la ventana igualmente');
}

/* ── Abrir un backup de PocketBase ────────────────────────────────────────
   El panel puede montar un backup (.zip de /api/backups, o el data.db suelto)
   y navegar por su contenido como si fuera la base viva. Se hace sin tocar ni
   la base real ni el archivo elegido:
     1. se descomprime en una carpeta temporal (una copia desechable),
     2. se le añade un superusuario propio con `pocketbase superuser upsert`,
     3. se arranca `pocketbase serve` sobre esa copia en un puerto libre,
     4. la página pasa a trabajar contra ese puerto (en solo lectura).
   Al cerrar el backup se para ese servidor y se borra la copia. */

const BACKUP_EMAIL = 'explorador@panel.local';

// Administrador de las bases locales: con estas credenciales entra el panel y
// con ellas se puede entrar también en la interfaz de PocketBase de esa base.
const BASE_EMAIL = 'francisco@gmail.com';
const BASE_PASSWORD = '1234512345';
const CREDENCIALES_BASE = { email: BASE_EMAIL, password: BASE_PASSWORD };

// El ZIP se descomprime en memoria: 1,5 GB de tope evita quedarse sin RAM.
const BACKUP_MAX_ZIP = 1500 * 1024 * 1024;

let backup = null; // { dirSesion, dataDir, puerto, proceso, nombre, url, log }
let backupTrabajando = false; // una apertura/cierre a la vez

function carpetaRaizBackups() {
  const base = path.join(app.getPath('userData'), 'backups_abiertos');
  fs.mkdirSync(base, { recursive: true });
  return base;
}

/** Borra las copias de sesiones anteriores (si la app se cerró sin cerrarlas). */
function limpiarBackupsViejos() {
  const DIEZ_MINUTOS = 10 * 60 * 1000;
  try {
    const base = carpetaRaizBackups();
    for (const nombre of fs.readdirSync(base)) {
      // Solo lo que ya no puede estar en uso por otra instancia de la app.
      const sello = /(?:backup|subida)-(\d{10,})/.exec(nombre);
      if (sello && Date.now() - Number(sello[1]) < DIEZ_MINUTOS) continue;
      try {
        fs.rmSync(path.join(base, nombre), { recursive: true, force: true });
      } catch {
        /* en uso por un PocketBase huérfano: se deja para la próxima */
      }
    }
  } catch {
    /* sin carpeta o sin permisos: no es crítico */
  }
}

/**
 * Descomprime `zipPath` dentro de `destino`. Implementado a mano (sin
 * dependencias) porque PocketBase usa ZIP estándar: STORE (0) y DEFLATE (8).
 * Se asegura de no escribir nunca fuera de `destino`.
 */
function extraerZip(zipPath, destino) {
  const tamano = fs.statSync(zipPath).size;
  if (tamano > BACKUP_MAX_ZIP) {
    throw new Error('El backup es demasiado grande (más de 1,5 GB) para abrirlo aquí.');
  }
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) throw new Error('El archivo no es un ZIP válido (backup de PocketBase).');

  // 1. Localizar el "fin del directorio central" (EOCD) desde el final.
  const FIRMA_EOCD = 0x06054b50;
  let eocd = -1;
  const minimo = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minimo; i--) {
    if (buf.readUInt32LE(i) === FIRMA_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('El archivo no es un ZIP válido (backup de PocketBase).');

  let totalEntradas = buf.readUInt16LE(eocd + 10);
  let tamanoDirectorio = buf.readUInt32LE(eocd + 12);
  let inicioDirectorio = buf.readUInt32LE(eocd + 16);

  // ZIP64: los backups grandes usan 0xFFFFFFFF y los valores reales viven en
  // un registro previo al EOCD.
  if (inicioDirectorio === 0xffffffff || tamanoDirectorio === 0xffffffff || totalEntradas === 0xffff) {
    const localizador = eocd - 20;
    if (localizador >= 0 && buf.readUInt32LE(localizador) === 0x07064b50) {
      const offsetZip64 = Number(buf.readBigUInt64LE(localizador + 8));
      if (offsetZip64 >= 0 && offsetZip64 + 56 <= buf.length && buf.readUInt32LE(offsetZip64) === 0x06064b50) {
        totalEntradas = Number(buf.readBigUInt64LE(offsetZip64 + 32));
        tamanoDirectorio = Number(buf.readBigUInt64LE(offsetZip64 + 40));
        inicioDirectorio = Number(buf.readBigUInt64LE(offsetZip64 + 48));
      }
    }
  }

  if (inicioDirectorio < 0 || inicioDirectorio >= buf.length) {
    throw new Error('El índice del ZIP está dañado: el backup no se puede abrir.');
  }

  // 2. Recorrer el directorio central y extraer cada archivo.
  let p = inicioDirectorio;
  let extraidos = 0;
  for (let n = 0; n < totalEntradas; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;

    const metodo = buf.readUInt16LE(p + 10);
    let comprimido = buf.readUInt32LE(p + 20);
    let original = buf.readUInt32LE(p + 24);
    const largoNombre = buf.readUInt16LE(p + 28);
    const largoExtra = buf.readUInt16LE(p + 30);
    const largoComentario = buf.readUInt16LE(p + 32);
    let offsetLocal = buf.readUInt32LE(p + 42);
    const nombreCrudo = buf.toString('utf8', p + 46, p + 46 + largoNombre);

    // Extra ZIP64 con los tamaños/offset que no caben en 32 bits.
    if (comprimido === 0xffffffff || original === 0xffffffff || offsetLocal === 0xffffffff) {
      let e = p + 46 + largoNombre;
      const finExtra = e + largoExtra;
      while (e + 4 <= finExtra) {
        const id = buf.readUInt16LE(e);
        const largo = buf.readUInt16LE(e + 2);
        if (id === 0x0001 && e + 4 + largo <= finExtra) {
          let q = e + 4;
          if (original === 0xffffffff && q + 8 <= finExtra) { original = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (comprimido === 0xffffffff && q + 8 <= finExtra) { comprimido = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (offsetLocal === 0xffffffff && q + 8 <= finExtra) { offsetLocal = Number(buf.readBigUInt64LE(q)); q += 8; }
          break;
        }
        e += 4 + largo;
      }
    }

    p += 46 + largoNombre + largoExtra + largoComentario;

    const nombre = nombreCrudo.replace(/\\/g, '/');
    if (!nombre || nombre.endsWith('/')) continue; // entrada de carpeta
    if (nombre.startsWith('__MACOSX/')) continue; // basura de macOS

    // Nunca se escribe fuera del destino elegido.
    const partes = nombre.split('/').filter((x) => x && x !== '.');
    if (partes.length === 0) continue;
    if (partes.some((x) => x === '..' || x.includes(':'))) continue;

    if (offsetLocal + 30 > buf.length || buf.readUInt32LE(offsetLocal) !== 0x04034b50) continue;
    const nombreLocal = buf.readUInt16LE(offsetLocal + 26);
    const extraLocal = buf.readUInt16LE(offsetLocal + 28);
    const inicioDatos = offsetLocal + 30 + nombreLocal + extraLocal;
    if (inicioDatos + comprimido > buf.length) continue;
    const datos = buf.subarray(inicioDatos, inicioDatos + comprimido);

    let contenido;
    if (metodo === 0) {
      contenido = datos;
    } else if (metodo === 8) {
      try {
        contenido = zlib.inflateRawSync(datos);
      } catch {
        continue; // entrada corrupta: se omite y el resto puede seguir
      }
    } else {
      continue; // método no soportado (no ocurre en backups de PocketBase)
    }

    const archivoDestino = path.join(destino, ...partes);
    fs.mkdirSync(path.dirname(archivoDestino), { recursive: true });
    fs.writeFileSync(archivoDestino, contenido);
    extraidos++;
  }

  if (extraidos === 0) throw new Error('El ZIP está vacío o no se pudo leer.');
}

/**
 * Descomprime un backup en `destino`. Se intenta primero con el `tar` de
 * Windows (bsdtar, disponible desde Windows 10 y compatible con ZIP): lee el
 * archivo en streaming y no carga el backup entero en memoria. Si no está o
 * falla, se usa el descompresor propio de más arriba.
 */
async function descomprimir(zipPath, destino) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(tar)) {
    try {
      const resultado = await ejecutar(tar, ['-xf', zipPath, '-C', destino]);
      if (resultado.codigo === 0) return;
    } catch {
      /* sin tar utilizable: se descomprime a mano */
    }
  }
  extraerZip(zipPath, destino);
}

/** Busca la carpeta que contiene data.db dentro de lo descomprimido. */
function localizarDataDir(raiz) {
  const visitar = (dir, profundidad) => {
    let hijos;
    try {
      hijos = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    if (hijos.some((h) => h.isFile() && h.name === 'data.db')) return dir;
    if (profundidad <= 0) return null;

    // Primero la carpeta llamada pb_data (lo habitual), luego el resto.
    for (const h of hijos) {
      if (!h.isDirectory() || h.name !== 'pb_data') continue;
      const encontrado = visitar(path.join(dir, h.name), profundidad - 1);
      if (encontrado) return encontrado;
    }
    for (const h of hijos) {
      if (!h.isDirectory() || h.name === 'pb_data' || h.name === '__MACOSX') continue;
      const encontrado = visitar(path.join(dir, h.name), profundidad - 1);
      if (encontrado) return encontrado;
    }
    return null;
  };
  return visitar(raiz, 3);
}

/**
 * Copia una carpeta de datos a partir de su data.db: el propio data.db (con su
 * WAL, si lo hay), auxiliary.db y storage/ (archivos subidos). Así un data.db
 * suelto se ve igual que la base de la que salió.
 */
function copiarDataDir(origenDataDb, destino) {
  const carpeta = path.dirname(origenDataDb);
  fs.mkdirSync(destino, { recursive: true });
  const copiar = (nombre) => {
    const desde = path.join(carpeta, nombre);
    try {
      if (!fs.existsSync(desde)) return;
      const info = fs.statSync(desde);
      const hacia = path.join(destino, nombre);
      if (info.isDirectory()) fs.cpSync(desde, hacia, { recursive: true });
      else fs.copyFileSync(desde, hacia);
    } catch {
      /* archivo bloqueado o ilegible: se sigue con el resto */
    }
  };
  ['data.db', 'data.db-wal', 'data.db-shm', 'auxiliary.db', 'auxiliary.db-wal', 'auxiliary.db-shm', 'storage'].forEach(copiar);
  if (!fs.existsSync(path.join(destino, 'data.db'))) {
    throw new Error('No se pudo leer data.db (¿está en uso por PocketBase?).');
  }
}

function ejecutar(exe, args) {
  return new Promise((resolver, rechazar) => {
    const hijo = spawn(exe, args, { windowsHide: true });
    let salida = '';
    let errores = '';
    hijo.stdout?.on('data', (d) => { salida += d.toString(); });
    hijo.stderr?.on('data', (d) => { errores += d.toString(); });
    hijo.on('error', rechazar);
    hijo.on('exit', (codigo) => resolver({ codigo, salida, errores }));
  });
}

/**
 * Añade (o actualiza) en la copia un superusuario propio, para poder abrir el
 * panel con credenciales conocidas. No toca los superusuarios que ya hubiera.
 * Sin `credenciales` se usa una cuenta interna con contraseña aleatoria (para
 * las copias temporales de solo lectura); las bases locales usan las fijas.
 */
async function crearSuperusuario(dataDir, credenciales) {
  const exe = rutaPocketBase();
  if (!fs.existsSync(exe)) throw new Error('No encuentro pocketbase.exe junto a la app.');
  const email = (credenciales && credenciales.email) || BACKUP_EMAIL;
  const password = (credenciales && credenciales.password) || crypto.randomBytes(12).toString('base64url');
  const resultado = await ejecutar(exe, ['superuser', 'upsert', `--dir=${dataDir}`, email, password]);
  if (resultado.codigo !== 0) {
    const detalle = (resultado.errores || resultado.salida || '').trim();
    throw new Error(`No se pudo preparar la copia del backup.${detalle ? `\n\nPocketBase dijo:\n${detalle.slice(-1500)}` : ''}`);
  }
  return { email, password };
}

/** Un puerto libre en 127.0.0.1 (lo pide el sistema y se comprueba al abrirlo). */
function puertoLibre() {
  return new Promise((resolver, rechazar) => {
    const servidor = net.createServer();
    servidor.once('error', rechazar);
    servidor.listen(0, '127.0.0.1', () => {
      const { port } = servidor.address();
      servidor.close(() => resolver(port));
    });
  });
}

function leerColaLog(ruta, maximo = 3000) {
  try {
    const texto = fs.readFileSync(ruta, 'utf8').trim();
    return texto.length > maximo ? texto.slice(-maximo) : texto;
  } catch {
    return '';
  }
}

/** ¿En ese puerto hay un PocketBase (y no otro servicio cualquiera)? */
function respondePocketBase(puerto) {
  return new Promise((resolver) => {
    const req = http.get({ host: '127.0.0.1', port: puerto, path: '/api/health', timeout: 1500 }, (res) => {
      let cuerpo = '';
      res.on('data', (trozo) => { cuerpo += trozo.toString(); });
      res.on('end', () => {
        try {
          resolver(Number(JSON.parse(cuerpo).code) === 200);
        } catch {
          resolver(false);
        }
      });
    });
    req.on('error', () => resolver(false));
    req.on('timeout', () => {
      req.destroy();
      resolver(false);
    });
  });
}

/** Arranca PocketBase sobre la copia y espera a que atienda /api/health. */
async function arrancarServidorDatos(dataDir, logPath) {
  const exe = rutaPocketBase();
  const puerto = await puertoLibre();
  const log = fs.openSync(logPath, 'a');
  const proceso = spawn(exe, ['serve', `--http=127.0.0.1:${puerto}`, `--dir=${dataDir}`], {
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  fs.closeSync(log); // el hijo ya tiene su propia copia del descriptor

  let salio = false;
  proceso.on('exit', () => { salio = true; });
  proceso.on('error', () => { salio = true; });

  // Las migraciones de un backup antiguo pueden tardar: hasta 60 s.
  const limite = Date.now() + 60000;
  while (Date.now() < limite) {
    if (await respondePocketBase(puerto)) return { puerto, proceso };
    if (salio) break;
    await new Promise((r) => setTimeout(r, 400));
  }

  try { proceso.kill(); } catch { /* ya estaba parado */ }
  const cola = leerColaLog(logPath);
  throw new Error(
    `No se pudo arrancar la copia del backup (¿el backup es de otra versión de PocketBase?).${cola ? `\n\nPocketBase dijo:\n${cola}` : ''}`,
  );
}

/** Ejecuta `tarea` cuando no haya otra apertura/cierre en curso. */
async function conBloqueo(tarea) {
  while (backupTrabajando) await new Promise((r) => setTimeout(r, 120));
  backupTrabajando = true;
  try {
    return await tarea();
  } finally {
    backupTrabajando = false;
  }
}

/** Para un PocketBase lanzado por la app y espera a que suelte los archivos. */
async function detenerProceso(proceso) {
  if (!proceso || proceso.exitCode !== null) return;
  await new Promise((resolver) => {
    const tope = setTimeout(resolver, 5000);
    proceso.once('exit', () => { clearTimeout(tope); resolver(); });
    try {
      proceso.kill();
    } catch {
      clearTimeout(tope);
      resolver();
    }
  });
}

/**
 * Prepara en `datosDir` una carpeta de datos de PocketBase a partir del backup
 * elegido (.zip del propio PocketBase, .zip con pb_data dentro, o data.db) y
 * devuelve la carpeta que contiene data.db.
 */
async function prepararDatos(origen, nombre, datosDir) {
  const nombreArchivo = path.basename(nombre || origen || 'backup');
  const esDataDb = nombreArchivo.toLowerCase() === 'data.db' || path.extname(nombreArchivo).toLowerCase() === '.db';
  fs.mkdirSync(datosDir, { recursive: true });

  if (esDataDb) {
    copiarDataDir(origen, datosDir);
    return datosDir;
  }

  await descomprimir(origen, datosDir);
  const encontrado = localizarDataDir(datosDir);
  if (!encontrado) {
    throw new Error('El archivo no parece un backup de PocketBase: dentro no hay ningún data.db.');
  }
  return encontrado;
}

async function abrirBackup(origen, nombre) {
  return conBloqueo(async () => {
    // Las bases locales que estén arrancadas se quedan como están: el backup
    // ocupa su propio servidor temporal y no molesta.
    if (backup) await cerrarBackupInterno();

    const sesionDir = path.join(carpetaRaizBackups(), `backup-${Date.now()}`);
    const datosDir = path.join(sesionDir, 'datos');
    fs.mkdirSync(datosDir, { recursive: true });

    try {
      const nombreArchivo = path.basename(nombre || origen || 'backup');
      const dataDir = await prepararDatos(origen, nombreArchivo, datosDir);

      const credenciales = await crearSuperusuario(dataDir);
      const logPath = path.join(sesionDir, 'pocketbase.log');
      const { puerto, proceso } = await arrancarServidorDatos(dataDir, logPath);

      backup = {
        dirSesion: sesionDir,
        dataDir,
        puerto,
        proceso,
        nombre: nombreArchivo,
        url: `http://127.0.0.1:${puerto}`,
        log: logPath,
        ...credenciales,
      };

      return {
        ok: true,
        url: backup.url,
        email: credenciales.email,
        password: credenciales.password,
        nombre: backup.nombre,
        puerto,
      };
    } catch (e) {
      try { fs.rmSync(sesionDir, { recursive: true, force: true }); } catch { /* limpieza al arrancar */ }
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

async function cerrarBackupInterno() {
  const abierto = backup;
  backup = null;
  if (!abierto) return { ok: true, abierto: false };

  await detenerProceso(abierto.proceso);

  // Windows tarda un instante en soltar data.db: se reintenta el borrado.
  for (let intento = 0; intento < 5; intento++) {
    try {
      fs.rmSync(abierto.dirSesion, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return { ok: true, abierto: false };
}

function cerrarBackup() {
  return conBloqueo(() => cerrarBackupInterno());
}

/* ── Bases locales creadas a partir de un backup ──────────────────────────
   Además de mirar un backup sin tocarlo, el panel puede convertirlo en una
   base de datos local propia: la copia ya no es desechable, se queda en
   %APPDATA%\Panel Pocket Base\bases\<id>\datos y el panel trabaja contra ella
   como con cualquier base (leer y escribir). Cada base se arranca con su
   PocketBase cuando se abre y se guarda en bases.json para poder reabrirla. */

// Bases locales que pueden estar arrancadas a la vez: el panel usa una (la
// activa), pero para pasar datos de una a otra hacen falta dos a la vez.
// id -> { id, nombre, dataDir, puerto, proceso, url, email, password }
const basesEnMarcha = new Map();
let idBaseActiva = null;

function baseActiva() {
  return idBaseActiva ? basesEnMarcha.get(idBaseActiva) || null : null;
}

/** Datos que necesita la página para conectarse a una base arrancada. */
function infoBase(enMarcha) {
  return {
    ok: true,
    id: enMarcha.id,
    nombre: enMarcha.nombre,
    url: enMarcha.url,
    ruta: enMarcha.dataDir,
    email: enMarcha.email,
    password: enMarcha.password,
  };
}

function carpetaBases() {
  const base = path.join(app.getPath('userData'), 'bases');
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function rutaManifiestoBases() {
  return path.join(carpetaBases(), 'bases.json');
}

/** Lista de bases locales registradas: [{ id, nombre, origen, creado, dataDir, ... }] */
function leerBases() {
  try {
    const datos = JSON.parse(fs.readFileSync(rutaManifiestoBases(), 'utf8'));
    const lista = datos && Array.isArray(datos.bases) ? datos.bases : [];
    return lista.filter((b) => b && b.id && b.dataDir);
  } catch {
    return [];
  }
}

function guardarBases(lista) {
  const ruta = rutaManifiestoBases();
  const temporal = `${ruta}.tmp`;
  fs.writeFileSync(temporal, JSON.stringify({ version: 1, bases: lista }, null, 2), 'utf8');
  fs.renameSync(temporal, ruta);
}

/** Nombre libre para una base nueva («X», «X (2)», …). */
function nombreLibre(propuesto) {
  const limpiar = (texto) =>
    String(texto || '')
      .replace(/\.(zip|db)$/i, '')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
  const base = limpiar(propuesto) || 'Base local';
  const usados = new Set(leerBases().map((b) => String(b.nombre).toLowerCase()));
  if (!usados.has(base.toLowerCase())) return base;
  for (let i = 2; i < 500; i++) {
    const candidato = `${base} (${i})`;
    if (!usados.has(candidato.toLowerCase())) return candidato;
  }
  return `${base} ${Date.now()}`;
}

function nuevoIdBase() {
  return `b${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

async function cerrarBaseActivaInterno() {
  const activa = baseActiva();
  idBaseActiva = null;
  if (!activa) return { ok: true, abierta: false };
  basesEnMarcha.delete(activa.id);
  await detenerProceso(activa.proceso);
  return { ok: true, abierta: false };
}

/** Para una base concreta (la use o no el panel) y la saca de la lista. */
async function pararBase(id) {
  const enMarcha = basesEnMarcha.get(id);
  if (!enMarcha) return;
  basesEnMarcha.delete(id);
  if (idBaseActiva === id) idBaseActiva = null;
  await detenerProceso(enMarcha.proceso);
}

/**
 * Arranca la base `entrada` del manifiesto si no lo estaba ya y devuelve sus
 * datos de conexión. No cambia cuál es la base activa del panel.
 */
async function arrancarBase(entrada) {
  const yaEnMarcha = basesEnMarcha.get(entrada.id);
  if (yaEnMarcha) return infoBase(yaEnMarcha);

  if (!fs.existsSync(path.join(entrada.dataDir, 'data.db'))) {
    throw new Error('Los archivos de esa base local ya no están en el disco.');
  }

  // Se rehace el superusuario propio por si cambió la contraseña o el manifiesto
  const credenciales = await crearSuperusuario(entrada.dataDir, CREDENCIALES_BASE);
  const logPath = path.join(path.dirname(entrada.dataDir), 'pocketbase.log');
  const { puerto, proceso } = await arrancarServidorDatos(entrada.dataDir, logPath);

  const enMarcha = {
    ...entrada,
    ...credenciales,
    puerto,
    proceso,
    log: logPath,
    url: `http://127.0.0.1:${puerto}`,
  };
  basesEnMarcha.set(entrada.id, enMarcha);

  const lista = leerBases();
  const indice = lista.findIndex((b) => b.id === entrada.id);
  if (indice >= 0) {
    lista[indice] = { ...lista[indice], email: credenciales.email, password: credenciales.password };
    guardarBases(lista);
  }

  return infoBase(enMarcha);
}

/** Crea una base local persistente a partir del backup `origen`. */
async function crearBaseLocal(origen, nombre) {
  return conBloqueo(async () => {
    if (backup) await cerrarBackupInterno();

    const id = nuevoIdBase();
    const dirBase = path.join(carpetaBases(), id);
    const datosDir = path.join(dirBase, 'datos');
    const nombreBase = nombreLibre(nombre || path.basename(origen || 'backup'));

    try {
      const dataDir = await prepararDatos(origen, nombre || path.basename(origen || 'backup'), datosDir);
      const entrada = {
        id,
        nombre: nombreBase,
        origen: origen || '',
        creado: new Date().toISOString(),
        dataDir,
        email: BASE_EMAIL,
        password: BASE_PASSWORD,
      };
      guardarBases([...leerBases().filter((b) => b.id !== id), entrada]);

      const info = await arrancarBase(entrada); // crea el superusuario y la arranca
      idBaseActiva = id;
      return info;
    } catch (e) {
      try { fs.rmSync(dirBase, { recursive: true, force: true }); } catch { /* queda para borrar a mano */ }
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

async function abrirBaseLocal(id) {
  return conBloqueo(async () => {
    const entrada = leerBases().find((b) => b.id === id);
    if (!entrada) return { ok: false, noExiste: true, error: 'Esa base local ya no existe.' };

    if (backup) await cerrarBackupInterno();

    try {
      const info = await arrancarBase(entrada);
      idBaseActiva = id;
      return info;
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

async function eliminarBaseLocal(id) {
  return conBloqueo(async () => {
    const lista = leerBases();
    const entrada = lista.find((b) => b.id === id);
    if (!entrada) return { ok: true, eliminada: false };

    await pararBase(id);
    guardarBases(lista.filter((b) => b.id !== id));

    for (let intento = 0; intento < 5; intento++) {
      try {
        fs.rmSync(path.join(carpetaBases(), id), { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    return { ok: true, eliminada: true };
  });
}

/* ── IPC del backup: lo consume preload.cjs ─────────────────────────────── */

ipcMain.handle('backup:elegir', async (evento) => {
  const ventana = BrowserWindow.fromWebContents(evento.sender) || BrowserWindow.getFocusedWindow();
  const opciones = {
    title: 'Abrir un backup de PocketBase',
    buttonLabel: 'Abrir backup',
    properties: ['openFile'],
    filters: [
      { name: 'Backup de PocketBase', extensions: ['zip', 'db'] },
      { name: 'Todos los archivos', extensions: ['*'] },
    ],
  };
  const { canceled, filePaths } = ventana
    ? await dialog.showOpenDialog(ventana, opciones)
    : await dialog.showOpenDialog(opciones);
  if (canceled || !filePaths || filePaths.length === 0) return { cancelado: true };
  return { ruta: filePaths[0], nombre: path.basename(filePaths[0]) };
});

ipcMain.handle('backup:abrir-archivo', async (_evento, ruta) => {
  if (!ruta || typeof ruta !== 'string') return { ok: false, error: 'No se indicó ningún archivo.' };
  if (!fs.existsSync(ruta)) return { ok: false, error: `No encuentro el archivo:\n${ruta}` };
  return abrirBackup(ruta, path.basename(ruta));
});

ipcMain.handle('backup:abrir-datos', async (_evento, datos, nombre) => {
  let temporal = '';
  try {
    if (!datos) return { ok: false, error: 'El archivo llegó vacío.' };
    const bytes = ArrayBuffer.isView(datos)
      ? Buffer.from(datos.buffer, datos.byteOffset, datos.byteLength)
      : Buffer.from(datos);
    const limpio = String(nombre || 'backup.zip').replace(/[^\w.\-]+/g, '_');
    temporal = path.join(carpetaRaizBackups(), `subida-${Date.now()}-${limpio}`);
    fs.writeFileSync(temporal, bytes);
    return await abrirBackup(temporal, nombre || 'backup.zip');
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (temporal) {
      try { fs.rmSync(temporal, { force: true }); } catch { /* se borra al arrancar */ }
    }
  }
});

ipcMain.handle('backup:cerrar', () => cerrarBackup());

ipcMain.handle('backup:estado', () =>
  backup
    ? { abierto: true, url: backup.url, nombre: backup.nombre, puerto: backup.puerto }
    : { abierto: false },
);

/* ── IPC de las bases locales ───────────────────────────────────────────── */

ipcMain.handle('base:crear', async (_evento, ruta, nombre) => {
  if (!ruta || typeof ruta !== 'string') return { ok: false, error: 'No se indicó ningún archivo.' };
  if (!fs.existsSync(ruta)) return { ok: false, error: `No encuentro el archivo:\n${ruta}` };
  return crearBaseLocal(ruta, nombre || path.basename(ruta));
});

ipcMain.handle('base:crear-desde-datos', async (_evento, datos, nombre) => {
  let temporal = '';
  try {
    if (!datos) return { ok: false, error: 'El archivo llegó vacío.' };
    const bytes = ArrayBuffer.isView(datos)
      ? Buffer.from(datos.buffer, datos.byteOffset, datos.byteLength)
      : Buffer.from(datos);
    const limpio = String(nombre || 'backup.zip').replace(/[^\w.\-]+/g, '_');
    temporal = path.join(carpetaRaizBackups(), `base-${Date.now()}-${limpio}`);
    fs.writeFileSync(temporal, bytes);
    return await crearBaseLocal(temporal, nombre || 'backup.zip');
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (temporal) {
      try { fs.rmSync(temporal, { force: true }); } catch { /* se borra al arrancar */ }
    }
  }
});

ipcMain.handle('base:abrir', (_evento, id) => abrirBaseLocal(id));

ipcMain.handle('base:cerrar', () => conBloqueo(() => cerrarBaseActivaInterno()));

ipcMain.handle('base:listar', () =>
  leerBases().map((b) => ({
    id: b.id,
    nombre: b.nombre,
    creado: b.creado || '',
    origen: b.origen || '',
    ruta: b.dataDir,
    email: b.email || '',
    activa: idBaseActiva === b.id,
  })),
);

ipcMain.handle('base:eliminar', (_evento, id) => eliminarBaseLocal(id));

// Arranca una base (si no lo estaba) y devuelve cómo conectarse a ella, sin
// cambiar la base activa del panel: así se puede pasar de una a otra.
ipcMain.handle('base:conectar', (_evento, id) =>
  conBloqueo(async () => {
    const entrada = leerBases().find((b) => b.id === id);
    if (!entrada) return { ok: false, noExiste: true, error: 'Esa base local ya no existe.' };
    try {
      return await arrancarBase(entrada);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }),
);

ipcMain.handle('base:estado', () => {
  const activa = baseActiva();
  return activa
    ? {
        abierta: true,
        id: activa.id,
        nombre: activa.nombre,
        url: activa.url,
        ruta: activa.dataDir,
      }
    : { abierta: false };
});

// Abre en el Explorador la carpeta donde vive la base (data.db + storage)
ipcMain.handle('base:abrir-carpeta', async (_evento, id) => {
  const entrada = id ? leerBases().find((b) => b.id === id) : null;
  const activa = baseActiva();
  const ruta = activa && (!id || activa.id === id)
    ? activa.dataDir
    : (entrada ? entrada.dataDir : '');
  if (!ruta) return { ok: false, error: 'No hay ninguna base abierta.' };
  if (!fs.existsSync(ruta)) return { ok: false, error: 'Esa carpeta ya no existe en el disco.' };
  const error = await shell.openPath(ruta);
  return error ? { ok: false, error } : { ok: true, ruta };
});

/* ── Guardar en el disco el backup recién creado ──────────────────────────
   El panel pide a PocketBase que cree el backup (POST /api/backups) y el ZIP
   aparece en la carpeta "backups" de la base abierta. Aquí se busca ese
   archivo y se copia al destino que elija el usuario: sin cargarlo en memoria
   y con TODO el contenido (data.db + carpeta storage con los archivos). */

/** Carpetas de datos que puede estar viendo el panel (de la más concreta a la general). */
function carpetasDeDatosConocidas() {
  const dirs = new Set();
  for (const enMarcha of basesEnMarcha.values()) dirs.add(enMarcha.dataDir);
  if (backup && backup.dataDir) dirs.add(backup.dataDir);
  dirs.add(path.join(app.getPath('userData'), 'pb_data'));
  return [...dirs];
}

/** El .zip más reciente de las carpetas "backups" de esas bases. */
function ultimoBackupEnDisco() {
  let mejor = null;
  for (const dir of carpetasDeDatosConocidas()) {
    const carpeta = path.join(dir, 'backups');
    let entradas;
    try {
      entradas = fs.readdirSync(carpeta, { withFileTypes: true });
    } catch {
      continue; // esa base no tiene carpeta de backups
    }
    for (const entrada of entradas) {
      if (!entrada.isFile() || !/\.zip$/i.test(entrada.name)) continue;
      const ruta = path.join(carpeta, entrada.name);
      try {
        const info = fs.statSync(ruta);
        if (!mejor || info.mtimeMs > mejor.mtimeMs) {
          mejor = { ruta, nombre: entrada.name, mtimeMs: info.mtimeMs, tamano: info.size };
        }
      } catch {
        /* el archivo acaba de desaparecer */
      }
    }
  }
  return mejor;
}

// Lee un archivo JSON de esquema elegido por el usuario (para importar colecciones)
ipcMain.handle('esquemas:elegir-archivo', async (evento) => {
  const ventana = BrowserWindow.fromWebContents(evento.sender) || BrowserWindow.getFocusedWindow();
  const opciones = {
    title: 'Cargar un esquema de colecciones',
    buttonLabel: 'Cargar',
    properties: ['openFile'],
    filters: [
      { name: 'Esquema JSON', extensions: ['json', 'txt'] },
      { name: 'Todos los archivos', extensions: ['*'] },
    ],
  };
  const { canceled, filePaths } = ventana
    ? await dialog.showOpenDialog(ventana, opciones)
    : await dialog.showOpenDialog(opciones);
  if (canceled || !filePaths || filePaths.length === 0) return { cancelado: true };

  try {
    const info = fs.statSync(filePaths[0]);
    if (info.size > 5 * 1024 * 1024) return { ok: false, error: 'El archivo es demasiado grande (máximo 5 MB).' };
    return {
      ok: true,
      nombre: path.basename(filePaths[0]),
      contenido: fs.readFileSync(filePaths[0], 'utf8'),
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

ipcMain.handle('ajustes:guardar-backup', async (evento, urlPanel) => {
  // Solo se copia del disco si el panel está apuntando a una base servida por
  // esta app (la normal, una base local o el backup abierto). Con un servidor
  // remoto el archivo no está aquí y la página lo descarga por la API.
  const url = String(urlPanel || '').replace(/\/+$/, '');
  const conocida =
    url !== '' &&
    (url === `http://127.0.0.1:${PB_PUERTO}` ||
      [...basesEnMarcha.values()].some((b) => b.url === url) ||
      (backup && url === backup.url));
  if (!conocida) return { ok: false, noEncontrado: true };

  const ultimo = ultimoBackupEnDisco();
  // Solo interesa el que se acaba de crear (si es más viejo, se usa «Descargar»)
  if (!ultimo || Date.now() - ultimo.mtimeMs > 5 * 60 * 1000) {
    return { ok: false, noEncontrado: true };
  }

  const ventana = BrowserWindow.fromWebContents(evento.sender) || BrowserWindow.getFocusedWindow();
  const opciones = {
    title: 'Guardar el backup de la base abierta',
    defaultPath: path.join(app.getPath('downloads'), ultimo.nombre),
    filters: [{ name: 'Backup de PocketBase', extensions: ['zip'] }],
  };
  const { canceled, filePath } = ventana
    ? await dialog.showSaveDialog(ventana, opciones)
    : await dialog.showSaveDialog(opciones);
  if (canceled || !filePath) return { cancelado: true };

  try {
    fs.copyFileSync(ultimo.ruta, filePath);
    return { ok: true, ruta: filePath, tamano: ultimo.tamano, nombre: ultimo.nombre };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

app.on('before-quit', () => {
  pbProc?.kill();
  try {
    backup?.proceso?.kill();
    for (const enMarcha of basesEnMarcha.values()) enMarcha.proceso.kill();
  } catch {
    /* ya estaba parado */
  }
});
/* ─────────────────────────────────────────────────────────────────────── */

/**
 * Config opcional de la ventana, escrita por convertir.mjs junto a este
 * archivo (--medida anchoxalto): { auto: false, width: N, height: N }.
 * Sin archivo (o sin claves): tamaño de serie y ajuste automático al contenido.
 */
let cfgVentana = {};
try {
  cfgVentana = JSON.parse(fs.readFileSync(path.join(__dirname, 'ventana.json'), 'utf8')) ?? {};
} catch {
  /* no hay ventana.json: ajuste automático */
  cfgVentana = {};
}

// true = la ventana se ajusta sola al tamaño de la interfaz de la página
//(calculadora tamaño calculator, juego tamaño juego). `ventana.json` con
// auto:false fija las medidas de los campos del modal de la app principal.
const AJUSTE_AUTOMATICO = cfgVentana.auto !== false;

const MIN_ANCHO = 320;
const MIN_ALTO = 200;
// Techo del ajuste automático («medida estándar»): sin él, una página con
// contenido ancho pedía la pantalla entera — y peor, al achicarla a mano la
// medición la volvía a crecer. El auto-ajuste nunca pasa de aquí; para tamaños
// mayores está el campo de medidas del modal (--medida / ventana.json).
const MAX_AUTO_ANCHO = 1100;
const MAX_AUTO_ALTO = 700;
//Diferencia mínima (px) para considerarla un cambio real: evita oscilar por
//métricas que bailan 1-2 px entre lecturas.
const UMBRAL = 6;

// Último tamaño que aplicó el ajuste automático y si el usuario cambió la
// ventana a mano (en cuyo caso el auto-ajuste deja de pelearse).
let ultimoTamanoAplicado = null;
let usuarioAjustoVentana = false;

function crearVentana() {
  const win = new BrowserWindow({
    width: Number.isFinite(cfgVentana.width) ? cfgVentana.width : 1000,
    height: Number.isFinite(cfgVentana.height) ? cfgVentana.height : 700,
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(path.join(__dirname, 'index.html'));

  // Si algún perfil guardó la URL de la base en el puerto viejo (8090), se
  // reescribe a 9580 y la página vuelve a leerla (solo ocurre una vez).
  win.webContents.once('dom-ready', () => {
    win.webContents
      .executeJavaScript("(() => { try { const u = localStorage.getItem('pb_url'); if (u && /:8090/.test(u)) { localStorage.setItem('pb_url', u.replace(/:8090$/, ':9580')); return true; } } catch (e) {} return false; })()")
      .then((cambio) => {
        if (cambio === true) win.reload();
      })
      .catch(() => {});
  });

  // Descargas de la página (botones de tipo Exportar…): sin esto, Electron
  // guardaba en silencio en la carpeta de Descargas (o cancelaba) y el usuario
  // no veía nada. Con esto se abre un diálogo «Guardar como» con el nombre
  // sugerido de la página y el filtro adecuado (png / ico / genérico).
  win.webContents.session.on('will-download', (_evento, item) => {
    const nombre = item.getFilename();
    const filtros = /\.zip$/i.test(nombre)
      ? [{ name: 'Backup de PocketBase', extensions: ['zip'] }]
      : /\.ico$/i.test(nombre)
        ? [{ name: 'Icono', extensions: ['ico'] }]
        : /\.json$/i.test(nombre)
          ? [{ name: 'JSON', extensions: ['json'] }]
          : [{ name: 'Imagen', extensions: ['png'] }];
    dialog
      .showSaveDialog(win, { title: 'Guardar archivo', defaultPath: nombre, filters: filtros })
      .then(({ canceled, filePath }) => {
        if (canceled || !filePath) {
          item.cancel();
          return;
        }
        item.setSavePath(filePath);
      });
  });

  // Los enlaces externos (target=_blank, window.open) se abren con el
  // navegador del sistema, no como otra ventana de la app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (AJUSTE_AUTOMATICO) {
    // El usuario redimensionando a mano (algo distinto de lo que acabamos de
    // aplicar nosotros) manda: se desactiva el auto-ajuste por esta sesión.
    win.on('resize', () => {
      if (!usuarioAjustoVentana && ultimoTamanoAplicado) {
        const [w, h] = win.getContentSize();
        if (Math.abs(w - ultimoTamanoAplicado[0]) > UMBRAL || Math.abs(h - ultimoTamanoAplicado[1]) > UMBRAL) {
          usuarioAjustoVentana = true;
        }
      }
    });
    activarAjuste(win);
  }
}

/**
 * Ajuste automático sin preload: se inyecta un script de medición al terminar
 * la carga; la página no puede tocar Node y el script solo emite por `console`
 * un mensaje con marco especial, que la ventana recoge aquí.
 */
function activarAjuste(win) {
  const MARCO = '__ajustar:';
  const SCRIPT = `(function () {
  if (window.__ajusteInstalado) return;
  window.__ajusteInstalado = true;
  var pendiente = null;
  function medir() {
    // Tamaño de la interfaz = rectángulo que cubren los hijos visibles del
    // body (el bloque central de la app), no el viewport entero: así una
    // calculadora pequeña da una ventana pequeña aunque el body sea 100%.
    var w = 0, h = 0, hay = false;
    var hijos = document.body ? document.body.children : [];
    for (var i = 0; i < hijos.length; i++) {
      var r = hijos[i].getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      hay = true;
      w = Math.max(w, r.right);
      h = Math.max(h, r.bottom);
    }
    if (!hay) {
      // Página sin bloques medibles: métricas del documento.
      return {
        w: document.documentElement.scrollWidth || 0,
        h: document.documentElement.scrollHeight || 0,
      };
    }
    // +8 por los márgenes por defecto del body y otro +8 de aire.
    return { w: Math.ceil(w + 16), h: Math.ceil(h + 16) };
  }
  function enviar() {
    try { console.log('${MARCO}' + JSON.stringify(medir())); } catch (e) {}
  }
  function programar() {
    if (pendiente) return;
    pendiente = setTimeout(function () { pendiente = null; enviar(); }, 250);
  }
  window.addEventListener('load', programar);
  window.addEventListener('resize', programar);
  window.addEventListener('DOMContentLoaded', programar);
  // Red de seguridad: cambios que ni resize ni DOM delatan (fuentes, canvas…).
  setInterval(programar, 1500);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(programar).observe(document.documentElement);
  }
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(programar).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  }
})();`;

  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript(SCRIPT).catch(() => {});
  });

  win.webContents.on('console-message', (_e, _nivel, mensaje) => {
    if (!mensaje.startsWith(MARCO)) return;
    try {
      const m = JSON.parse(mensaje.slice(MARCO.length));
      ajustarVentana(win, m.w, m.h);
    } catch {
      /* mensaje no parseable: ignorar */
    }
  });
}

function ajustarVentana(win, w, h) {
  const anchoPagina = Number(w);
  const altoPagina = Number(h);
  if (!Number.isFinite(anchoPagina) || !Number.isFinite(altoPagina)) return;
  if (anchoPagina <= 0 || altoPagina <= 0) return;

  const workArea = screen.getPrimaryDisplay().workArea;

  // El usuario ya mandó en el tamaño: no volver a forzar nada.
  if (usuarioAjustoVentana) return;

  const ancho = Math.min(Math.max(Math.ceil(anchoPagina), MIN_ANCHO), Math.min(workArea.width, MAX_AUTO_ANCHO));
  const alto = Math.min(Math.max(Math.ceil(altoPagina), MIN_ALTO), Math.min(workArea.height, MAX_AUTO_ALTO));

  // Sin cambios reales: no tocar (evita el bucle medir→redimensionar→medir).
  const [cw, ch] = win.getContentSize();
  if (Math.abs(cw - ancho) <= UMBRAL && Math.abs(ch - alto) <= UMBRAL) return;

  win.setContentSize(ancho, alto);
  ultimoTamanoAplicado = [ancho, alto];

  // Centrar dentro del área de trabajo (nunca fuera de la pantalla).
  const b = win.getBounds();
  const x = Math.round(workArea.x + (workArea.width - b.width) / 2);
  const y = Math.round(workArea.y + (workArea.height - b.height) / 2);
  win.setBounds({ x: Math.max(workArea.x, x), y: Math.max(workArea.y, y), width: b.width, height: b.height });
}

app.whenReady().then(async () => {
  // Copias de backups de sesiones anteriores: se descartan antes de empezar.
  limpiarBackupsViejos();
  // La base primero: el panel la busca nada más cargar.
  await arrancarPocketBase();
  crearVentana();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) crearVentana();
  });
});

app.on('window-all-closed', () => app.quit());