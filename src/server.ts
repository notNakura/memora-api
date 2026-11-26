import { createApp } from './app.js';
import { deleteStaleUnverifiedAccounts } from './auth/cleanup.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

createApp(config, pool).listen(config.port, () => {
  console.log(`Memora API on http://localhost:${config.port}`);
});

// Once a day: remove step-1 accounts never verified within 7 days (preloaded roster accounts are kept).
const cleanUp = () =>
  deleteStaleUnverifiedAccounts(pool, new Date())
    .then((count) => count > 0 && console.log(`Deleted ${count} unverified accounts older than 7 days.`))
    .catch((err) => console.error('Unverified account cleanup failed:', err));
void cleanUp();
setInterval(cleanUp, 24 * 60 * 60 * 1000).unref();
