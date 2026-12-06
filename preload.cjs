/**
 * Puente entre la página y el proceso principal para abrir backups.
 *
 * La página corre aislada (contextIsolation, sin Node), así que aquí se expone
 * solo lo imprescindible para elegir un backup de PocketBase y montarlo en un
 * PocketBase temporal. Todo el trabajo pesado (descomprimir, arrancar el
 * servidor, cerrarlo) vive en main.cjs; desde la página solo se ven promesas.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('panelBackup', {
  disponible: true,

  // Abre el diálogo nativo de archivos y devuelve { cancelado } o { ruta }
  elegir: () => ipcRenderer.invoke('backup:elegir'),

  // Monta un backup a partir de su ruta en disco (lo normal: .zip o data.db)
  abrirArchivo: (ruta) => ipcRenderer.invoke('backup:abrir-archivo', ruta),

  // Monta un backup cuyos bytes ya tenemos en la página (arrastrar y soltar
  // cuando el archivo no tiene ruta real en disco)
  abrirDatos: (datos, nombre) => ipcRenderer.invoke('backup:abrir-datos', datos, nombre),

  // Ruta real en disco de un File soltado en la ventana ('' si no la hay):
  // así no hay que copiar el archivo por IPC si ya está en disco
  rutaDeArchivo: (archivo) => {
    try {
      return webUtils.getPathForFile(archivo) || '';
    } catch (e) {
      return '';
    }
  },

  // Para el PocketBase temporal y borra la copia desechable
  cerrar: () => ipcRenderer.invoke('backup:cerrar'),

  // ¿Sigue montado el backup de esta sesión? (tras reiniciar la app, no)
  estado: () => ipcRenderer.invoke('backup:estado'),
});

// Bases de datos locales creadas a partir de un backup: persistentes y editables
contextBridge.exposeInMainWorld('panelBases', {
  disponible: true,

  // Crea una base local desde una ruta de disco
  crear: (ruta, nombre) => ipcRenderer.invoke('base:crear', ruta, nombre),

  // Crea una base local desde bytes en memoria (arrastrar y soltar sin ruta)
  crearDesdeDatos: (datos, nombre) => ipcRenderer.invoke('base:crear-desde-datos', datos, nombre),

  // Arranca (o reutiliza) una base ya creada
  abrir: (id) => ipcRenderer.invoke('base:abrir', id),

  // Arranca una base y devuelve cómo conectarse, sin cambiar la activa del panel
  conectar: (id) => ipcRenderer.invoke('base:conectar', id),

  // Para el servidor de la base activa (los archivos se conservan)
  cerrar: () => ipcRenderer.invoke('base:cerrar'),

  // [{ id, nombre, creado, origen, activa }]
  listar: () => ipcRenderer.invoke('base:listar'),

  // Borra la base y sus archivos del disco
  eliminar: (id) => ipcRenderer.invoke('base:eliminar', id),

  // Abre en el Explorador la carpeta de la base (data.db + storage)
  abrirCarpeta: (id) => ipcRenderer.invoke('base:abrir-carpeta', id),

  // ¿Qué base está arrancada ahora?
  estado: () => ipcRenderer.invoke('base:estado'),
});

// Guardar en el disco un backup recién creado (copia el ZIP completo)
contextBridge.exposeInMainWorld('panelCopias', {
  disponible: true,
  guardarUltimoBackup: (urlPanel) => ipcRenderer.invoke('ajustes:guardar-backup', urlPanel),
});

// Importar colecciones: cargar el JSON de un archivo elegido por el usuario
contextBridge.exposeInMainWorld('panelEsquemas', {
  disponible: true,
  elegirArchivo: () => ipcRenderer.invoke('esquemas:elegir-archivo'),
});
