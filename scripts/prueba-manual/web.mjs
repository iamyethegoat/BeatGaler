// Prueba manual del propietario: Web (Vite dev, modo web) con el proxy /beatgaler-api hacia el Cloud de la prueba.
// envDir apunta a un directorio vacío del estado desechable: Vite no lee ningún .env* del checkout.
import { createServer } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const config = JSON.parse(process.env.PRUEBA_MANUAL || 'null');
if (!config?.ports?.web || !config.envDir) {
  console.error('[prueba-manual] NEGADO: falta la configuración del orquestador.');
  process.exit(2);
}

const server = await createServer({
  root, mode: 'web', envDir: config.envDir, clearScreen: false, logLevel: 'warn',
  // Busca las dependencias en todo src (también lo que se carga bajo demanda y los Workers): si no, Vite las descubre a mitad
  // de uso y recarga la página, que aquí es cortar el sonido o una subida.
  optimizeDeps: { entries: ['index.html', 'share.html', 'src/**/*.{ts,tsx}'] },
  server: { host: '127.0.0.1', port: config.ports.web, strictPort: true, open: false },
});
await server.listen();
process.send?.({ type: 'listening', port: config.ports.web });
const close = () => server.close().finally(() => process.exit(0));
process.on('message', message => { if (message === 'shutdown') close(); });
process.once('disconnect', close);
