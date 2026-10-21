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
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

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

app.on('before-quit', () => {
  pbProc?.kill();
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
    const filtros = /\.ico$/i.test(nombre)
      ? [{ name: 'Icono', extensions: ['ico'] }]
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
  // La base primero: el panel la busca nada más cargar.
  await arrancarPocketBase();
  crearVentana();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) crearVentana();
  });
});

app.on('window-all-closed', () => app.quit());